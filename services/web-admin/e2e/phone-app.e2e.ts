// Run on two reserved, idle extensions only. Pass {origin,tenant,lines:[{extension,password},...]} on stdin.
import { chromium, type Page, type BrowserContext } from "playwright";
import { readFileSync } from "node:fs";
import { PNG } from "pngjs";
import decode from "jsqr";
import assert from "node:assert/strict";

const input=JSON.parse(readFileSync(0,"utf8").trim());
const {origin,tenant,lines}=input;
assert(new URL(origin).protocol==="https:" && new URL(origin).origin===origin);
assert(lines.length===2 && lines[0].extension!==lines[1].extension && lines.every((line:{extension:string})=>/^\d{4}$/.test(line.extension)));
const headers={"X-Requested-With":"zenconnect",Origin:origin};
const background=process.env.TEST_BACKGROUND==="1";
const options={channel:process.env.TEST_CHROME_CHANNEL || "chromium",headless:true,
  args:["--use-fake-device-for-media-stream",...(process.env.TEST_VIDEO?["--use-file-for-fake-video-capture="+process.env.TEST_VIDEO]:[]),"--use-fake-ui-for-media-stream","--disable-background-timer-throttling"]};
const launch=()=>chromium.launch(options);
// Keep the two synthetic cameras independent, as they would be on separate phones.
const browsers = await Promise.all([launch(),launch()]);
const contexts:{ctx:BrowserContext;app:boolean}[]=[];
let step="";
const log=(s:string)=>{step=s;console.log(s);};
async function make(app:boolean){
  const settings={baseURL:origin,permissions:["camera","microphone","notifications"],
    viewport:app?{width:390,height:844}:{width:1360,height:900},isMobile:app,hasTouch:app,deviceScaleFactor:app?2:1};
  // Push subscriptions need a regular, ephemeral Chrome profile rather than incognito.
  const ctx=app && background && contexts.length===3 ?
    await chromium.launchPersistentContext("",{...options,...settings,ignoreDefaultArgs:["--disable-background-networking"]}):
    await browsers[Math.floor(contexts.length/2)]!.newContext(settings);
  contexts.push({ctx,app});
  await ctx.addInitScript(()=>{
    const original=window.RTCPeerConnection;
    for(const [obj,methods] of [[navigator.mediaDevices,["getUserMedia"]],[original.prototype,["setRemoteDescription","setLocalDescription","createAnswer"]]] as const){
      for(const m of methods){
        const fn=(obj as any)[m];
        (obj as any)[m]=async function(...args:any[]){
          try{return await fn.apply(this,args);}
          catch(e){console.log("rtc-failure",m,(e as Error).name);throw e;}
        };
      }
    }
    (window as any).calls=[];
    window.RTCPeerConnection=class extends original {
      constructor(config?:RTCConfiguration){super(config); (window as any).calls.push(this);}
    };
    const osc=AudioContext.prototype.createOscillator;
    (window as any).rings=0;
    AudioContext.prototype.createOscillator=function(){if(this.state==="running")(window as any).rings++;return osc.call(this);};
  });
  const page=await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on("console",m=>{if(/^rtc-failure [A-Za-z]+ [A-Za-z]+$/.test(m.text()))console.log(m.text())});
  page.on("response",r=>{
    if(r.status()>=400 && !r.url().includes("/phone-app/session")){
      const code=new URL(r.url()).pathname.split("/").pop()?.replace(/\d/g,"");
      console.log("HTTP",r.status(),code?.slice(-30));
    }
  });
  page.on("pageerror",e=>console.log("Browser error",e.name));
  return page;
}
const ready=async(p:Page)=>p.locator(".zp-top [role=status]").filter({hasText:/ready/i}).waitFor();
async function pair(i:number){
  log("Desktop login "+i);
  const desktop=await make(false);
  const login=await desktop.request.post("/api/v1/auth/login",{data:{tenant,...lines[i]},headers});
  assert.equal(login.status(),200);
  const computer=i===0;
  await desktop.goto(computer?"/phone/app/":"/phone?tab=details",{waitUntil:"domcontentloaded"});
  log(computer?"Generate desktop QR from the web app":"Generate QR from Phone details");
  const panel=computer?desktop.getByRole("dialog"):desktop.getByTestId("phone-qr");
  await desktop.getByRole("button",{name:"Show my QR code",exact:true}).click();
  const qr=panel.getByRole("img",{name:computer?"One-time PWA pairing QR code":"One-time phone pairing QR code"});
  await qr.waitFor();
  if(computer) await desktop.waitForTimeout(350);
  const shot=await qr.screenshot();
  const image=PNG.sync.read(shot);
  const value=decode(new Uint8ClampedArray(image.data),image.width,image.height)?.data;
  assert(value?.startsWith(origin+"/phone/app/#pair="));
  log("Scanned QR "+i);
  const mobile=await make(true);
  if (i===0) {
    await mobile.goto(value,{waitUntil:"domcontentloaded"});
  } else {
    // Present the actual rendered QR as a temporary camera stream, in memory only.
    await mobile.goto("/phone/app/",{waitUntil:"domcontentloaded"});
    await mobile.evaluate(async pixels=>{
      const canvas=document.createElement("canvas");
      canvas.width=canvas.height=512;
      const ctx=canvas.getContext("2d")!;
      const bitmap=await createImageBitmap(new Blob([new Uint8Array(pixels)],{type:"image/png"}));
      ctx.fillStyle="white";ctx.fillRect(0,0,512,512);ctx.drawImage(bitmap,100,100,312,312);
      const real=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=async ()=>{
        navigator.mediaDevices.getUserMedia=real;
        const stream=canvas.captureStream(5);
        setTimeout(()=>ctx.drawImage(bitmap,100,100,312,312),200);
        return stream;
      };
    },Array.from(shot));
    await mobile.getByRole("button",{name:"Scan QR code",exact:true}).click();
    log("In-app camera scan");
  }
  await mobile.getByRole("button",{name:"Connect phone"}).click();
  assert(!mobile.url().includes("#"));
  await ready(mobile);
  const secure=(await mobile.context().cookies()).find(c=>c.name==="zc_phone");
  assert(secure?.httpOnly && secure.secure && secure.sameSite==="Strict");
  log("Connected phone "+i);
  if(computer){
    await qr.waitFor({state:"hidden"});
    await desktop.goto("/phone?tab=details",{waitUntil:"domcontentloaded"});
  }
  if(i===0){await mobile.reload({waitUntil:"domcontentloaded"});await ready(mobile);}
  const meta=await mobile.evaluate(()=>({icon:document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href"),
    manifest:document.querySelector('link[rel="manifest"]')?.getAttribute("href")}));
  assert(meta.icon && meta.manifest);
  const manifest=await (await mobile.request.get(meta.manifest)).json();
  assert.equal(manifest.start_url,"/phone/app/");
  assert.equal(manifest.display,"standalone");
  for (const icon of manifest.icons) {
    const src=new URL(icon.src,origin+meta.manifest);
    const png=PNG.sync.read(await (await mobile.request.get(src.toString())).body());
    assert.equal(png.width+"x"+png.height,icon.sizes);
  }
  const scope=await mobile.evaluate(async()=> (await navigator.serviceWorker.ready).scope);
  assert(scope===origin+"/phone/app/");
  assert(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  log("Microphone check");
  await mobile.getByText("Enable microphone & test ring").click();
  await mobile.getByText("Enable microphone & test ring").waitFor({state:"hidden"});
  log("Directory check");
  await mobile.getByRole("button",{name:"People",exact:true}).click();
  await mobile.locator(".zp-row").first().waitFor();
  log("Recents check");
  await mobile.getByRole("button",{name:"Recents",exact:true}).click();
  await mobile.getByRole("heading",{name:"Recent calls"}).waitFor();
  log("Details check");
  await mobile.getByRole("button",{name:"Details",exact:true}).click();
  await mobile.getByText("Phone details",{exact:true}).waitFor();
  for (const name of ["Camera"]){
    log("Testing "+name);
    const row=mobile.locator("div.flex").filter({has:mobile.getByText(name.toLowerCase(),{exact:true})}).last();
    await row.getByRole("button").click();
    await mobile.getByText("Access verified. Test finished.",{exact:true}).waitFor();
  }
  return {desktop,mobile};
}

async function dial(p:Page,n:string,video=false){
  await p.getByRole("button",{name:"Keypad",exact:true}).click();
  await p.getByLabel("Number",{exact:true}).fill(n);
  await p.getByRole("button",{name:video?"Video call":"Call",exact:true}).click();
}
async function media(p:Page,video=false){
  const until=Date.now()+16000;
  while(Date.now()<until){
    const ok=await p.evaluate(async video=>{
    const pc=(window as any).calls.at(-1) as RTCPeerConnection;
    if(!pc || pc.connectionState!=="connected")return false;
    const stats=await pc.getStats();
    const all=Array.from(stats.values());
    return ["inbound-rtp","outbound-rtp"].every(kind=>
      (video?["audio","video"]:["audio"]).every(type=>all.some(x=>x.type===kind && x.kind===type &&
      (x.bytesReceived||x.bytesSent)>1200 && (type!=="audio" || kind!=="inbound-rtp" || x.totalAudioEnergy>0))));
    },video);
    if(ok) return;
    await new Promise(r=>setTimeout(r,400));
  }
  console.log("Media status",await p.evaluate(async()=>{
    const pc=(window as any).calls.at(-1) as RTCPeerConnection;
    if(!pc)return "no connection";
    const stats=await pc.getStats();
    return [pc.connectionState,...Array.from(stats.values()).filter(x=>["inbound-rtp","outbound-rtp"].includes(x.type))
      .map(x=>[x.type,x.kind,x.bytesReceived||x.bytesSent,x.totalAudioEnergy])];
  }));
  throw new Error("Expected two-way media did not arrive");
}

try{
  const a=await pair(0), b=await pair(1);
  if(background){
    log("Registering real Web Push subscription");
    const p=b.mobile;
    const ctx=p.context();
    await p.getByRole("button",{name:"Enable call alerts"}).click();
    try{await p.getByRole("button",{name:"Send test alert"}).waitFor({timeout:60000});}
    catch{
      console.log("Registration diagnostics",await p.evaluate(async()=>{
        const r=await navigator.serviceWorker.ready;
        return [Notification.permission,!!await r.pushManager.getSubscription(),document.body.textContent?.includes("Could not register")];
      }));
      throw Error("Subscription unavailable");
    }
    if(process.env.TEST_ALERT==="1"){
      await p.waitForTimeout(3200);
      log("Send test alert from AWS");
      assert(await p.evaluate(async()=>!(await (await navigator.serviceWorker.ready).getNotifications({tag:"zc-test"})).length));
      const response=p.waitForResponse(r=>r.url().endsWith("/phone-app/push/test"));
      await p.getByRole("button",{name:"Send test alert"}).click();
      assert.equal((await response).status(),200);
      await p.waitForFunction(async()=>!!(await (await navigator.serviceWorker.ready).getNotifications({tag:"zc-test"})).length);
      log("Test push received");
      assert(await p.evaluate(async()=>(await (await navigator.serviceWorker.ready).getNotifications({tag:"zc-test"}))[0]?.body.startsWith("Background call alerts")));
    }
    await b.desktop.getByText("Turn phone off",{exact:true}).click();
    const probe=await ctx.newPage();
    await probe.goto("/favicon.ico");
    await p.close();
    await a.mobile.waitForTimeout(5000);
    const status=async()=>probe.evaluate(async()=>{
      const r=await fetch("/api/v1/phone-app/push",{headers:{"X-Requested-With":"zenconnect","X-Zen-Phone":"1"}});
      if(!r.ok)throw Error("Status "+r.status);
      return r.json();
    });
    assert((await status()).enabled,"Subscription missing after close");
    log("Dial with no callee phone tabs");
    await dial(a.mobile,lines[1].extension);
    for(let i=0;i<14&&!(await status()).offer;i++)await a.mobile.waitForTimeout(350);
    assert(!!(await status()).offer,"No ringing offer");
    log("Live ringing offer seen");
    await a.mobile.waitForTimeout(3000);
    const worker=ctx.serviceWorkers().find(w=>w.url().includes("/phone/app/"));
    const notified=worker && await worker.evaluate(async()=>(await (self as any).registration.getNotifications({tag:"zc-incoming"}))[0]?.title==="Incoming call");
    console.log("Incoming notification with app closed",!!notified);
    const awake=await ctx.newPage();
    await awake.goto("/phone/app/",{waitUntil:"domcontentloaded"});
    await ready(awake);
    log("Answer from cold start");
    await awake.getByRole("button",{name:"Answer call"}).click({timeout:8000});
    await Promise.all([media(a.mobile),media(awake)]);
    log("Cold-start two-way audio verified");
    assert(!(await status()).offer);
    await a.mobile.getByTestId("phone-hangup").click();
    await awake.getByTestId("in-call").waitFor({state:"hidden"});
    assert(notified);
    await ready(awake);
    await awake.close();
    await a.mobile.waitForTimeout(3000);
    log("Cancel a second call with the receiving app closed");
    await dial(a.mobile,lines[1].extension);
    for(let i=0;i<12&&!(await status()).offer;i++)await a.mobile.waitForTimeout(350);
    assert(!!(await status()).offer);
    await a.mobile.waitForTimeout(2200);
    await a.mobile.getByTestId("phone-hangup").click();
    await a.mobile.waitForTimeout(3500);
    assert(!(await status()).offer);
    const again=await ctx.newPage();
    await again.goto("/phone/app/",{waitUntil:"domcontentloaded"});
    await ready(again);
    assert(!await again.getByRole("button",{name:"Answer call"}).isVisible());
    await again.getByRole("button",{name:"Details",exact:true}).click();
    await again.getByRole("button",{name:"Turn off",exact:true}).click();
    await again.getByRole("button",{name:"Enable call alerts"}).waitFor();
    assert(!(await status()).enabled);
    log("Cancel, stale offer protection and opt-out verified");
  }else{
    {
        const page=b.mobile;
        await page.getByRole("button",{name:"Details",exact:true}).click();
        const button=page.getByText("Sign out of this phone");
        log("Phone returns to Ready after a failed sign-out");
        let refused=false;
        await page.route("**/api/v1/phone-app/session",async r=>{
          if(!refused && r.request().method()==="DELETE"){
            refused=true;
            await r.fulfill({status:503,contentType:"application/json",body:JSON.stringify({error:"Test service unavailable"})});
          } else await r.continue();
        });
        page.once("dialog",d=>void d.accept());
        const reply=page.waitForResponse(r=>r.url().endsWith("/api/v1/phone-app/session") &&
          r.request().method()==="DELETE" && r.status()===503,{timeout:5000});
        await button.click({timeout:2000});
        await reply;
        assert(refused);
        await page.locator(".zp-top [role=status]").filter({hasText:/ready/i}).waitFor({timeout:6000});
        assert(await button.isEnabled());
        log("Failed sign-out recovered");
    }
    const before=await b.mobile.evaluate(()=>(window as any).rings);
    log("Calling two registered devices on the second extension");
    await dial(a.mobile,lines[1].extension);
    await b.mobile.getByTestId("popup-answer").waitFor();
    log("Mobile ringing, checking desktop");
    await b.desktop.getByTestId("popup-answer").waitFor();
    log("Checking ringtone audio");
    await b.mobile.waitForFunction(n=>(window as any).rings>n,before);
    log("Desktop and web phone ring on Details");
    await b.mobile.getByTestId("popup-answer").click();
    await b.desktop.getByTestId("popup-answer").waitFor({state:"hidden"});
    await b.mobile.getByTestId("call-video").waitFor({timeout:8000});
    await Promise.all([media(a.mobile),media(b.mobile)]);
    log("Two-way audio energy verified");
    await a.mobile.getByTestId("phone-hangup").click();
    await b.mobile.getByTestId("in-call").waitFor({state:"hidden"});
    await ready(a.mobile);await ready(b.mobile);
    log("Reverse video call");
    await new Promise(r=>setTimeout(r,1600));
    await dial(b.mobile,lines[0].extension,true);
    await a.mobile.getByTestId("in-call").getByRole("button",{name:"Video",exact:true}).click();
    log("Checking video answer");
    await a.mobile.getByTestId("call-video").waitFor({timeout:8000});
    await b.mobile.getByTestId("call-video").waitFor({timeout:8000});
    await Promise.all([media(a.mobile,true),media(b.mobile,true)]);
    log("Two-way video and audio verified");
    await a.mobile.getByTestId("phone-hangup").click();
    await b.mobile.getByTestId("in-call").waitFor({state:"hidden"});
    await ready(a.mobile);await ready(b.mobile);
    log("Hangup cleared on both phones");
    await dial(a.mobile,lines[1].extension);
    await Promise.all([b.desktop,b.mobile].map(p=>p.getByTestId("popup-answer").waitFor()));
    await a.mobile.getByTestId("phone-hangup").click();
    await Promise.all([b.desktop,b.mobile].map(p=>p.getByTestId("popup-answer").waitFor({state:"hidden"})));
    log("Cancel stops both ringers");
  }
}catch(e){
  console.error("Failed at",step,(e as Error).name,(e as Error).message.split("\n")[0]?.replace(/https?:\S+/g,"[url]").slice(0,120));
  process.exitCode=1;
}finally{
  for (const {ctx,app} of contexts.reverse()){
    for(const page of ctx.pages()){
      const hang=page.getByTestId("phone-hangup");
      if(await hang.isVisible().catch(()=>false))await hang.click({timeout:1500}).catch(()=>{});
      if (app && await page.locator(".zp-top").isVisible().catch(()=>false)) {
        await page.getByRole("button",{name:"Details",exact:true}).click({timeout:1500}).catch(()=>{});
        page.once("dialog",d=>void d.accept());
        await page.getByText("Sign out of this phone").click({timeout:1500}).catch(()=>{});
        await page.getByText("Your work phone").waitFor({timeout:3500}).catch(()=>{});
      } else if(!app) {
        await page.getByText("Turn phone off",{exact:true}).click({timeout:1800}).catch(()=>{});
      }
      await page.close().catch(()=>{});
    }
    if(app) await ctx.request.delete("/api/v1/phone-app/session",{headers:{...headers,"X-Zen-Phone":"1"}}).catch(()=>{});
    else await ctx.request.post("/api/v1/auth/logout",{data:{},headers}).catch(()=>{});
    await ctx.close();
  }
  await Promise.all(browsers.map(b=>b.close()));
}
