// Run after npm run build with TEST_PG_ADMIN_URL pointing to a disposable loopback cluster.
import { chromium, type Page } from "playwright";
import { bootstrapAdmin, client, freshDatabase, makeApp } from "../server/test/helpers.js";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { PNG } from "pngjs";
import decode from "jsqr";
import assert from "node:assert/strict";

assert(["localhost","127.0.0.1"].includes(new URL(process.env.TEST_PG_ADMIN_URL!).hostname));
const db=await freshDatabase();
const h=await makeApp(db,{webRoot:resolve("dist/web"),deployment:"appliance"});
const browser=await chromium.launch({channel:process.env.TEST_CHROME_CHANNEL||"chrome",headless:true});
const headers={"X-Requested-With":"zenconnect"};
const phoneHeaders={...headers,"X-Zen-Phone":"1"};
let step="initialize";

async function scan(page:Page){
  const image=page.getByRole("img",{name:"One-time PWA pairing QR code"});
  await image.waitFor();
  await page.waitForTimeout(320);
  const png=PNG.sync.read(await image.screenshot());
  const text=decode(new Uint8ClampedArray(png.data),png.width,png.height)?.data;
  assert(text && text.includes("/phone/app/#pair="));
  return text;
}

try{
  const origin=await h.app.listen({host:"127.0.0.1",port:0});
  const superuser=client(h.app);
  const credentials=await bootstrapAdmin(h.db);
  await superuser.login(credentials.email,credentials.password);
  const {id:tid}=(await superuser.post("/platform/tenants",{name:"Example",slug:"example",sip_domain:"pbx.example.test"})).body;
  const password=randomBytes(24).toString("base64url")+"Aa2!";
  const base="/tenants/"+tid;
  async function user(ext:string,role:string){
    const line=await superuser.post(base+"/extensions",{extension:ext,display_name:"Phone "+ext});
    assert.equal(line.status,201);
    const result=await superuser.post(base+"/users",{display_name:"Phone "+ext,email:ext+"@example.test",
      sip_subscriber_id:line.body.id,password,roles:[role]});
    assert.equal(result.status,201);
    return result.body.id;
  }
  await user("1101","tenant_admin");
  const uid=await user("1102","agent");
  const admin=await browser.newPage({baseURL:origin,viewport:{width:1360,height:900}});
  admin.setDefaultTimeout(8500);
  const phone=await browser.newPage({baseURL:origin,viewport:{width:390,height:844}});
  phone.setDefaultTimeout(8500);
  step="admin login";
  const login=await admin.request.post("/api/v1/auth/login",{headers,data:{email:"1101@example.test",password}});
  assert.equal(login.status(),200);
  step="unpaired browser";
  await phone.goto("/phone/app/");
  await phone.getByRole("button",{name:"Show my QR code",exact:true}).click();
  await phone.getByRole("link",{name:"Open web console"}).waitFor();
  assert.equal(await phone.getByRole("img",{name:"One-time PWA pairing QR code"}).count(),0);
  await phone.keyboard.press("Escape");
  step="desktop code on PWA welcome screen";
  await admin.goto("/phone/app/");
  await admin.getByRole("button",{name:"Show my QR code",exact:true}).click();
  await scan(admin);
  await admin.getByRole("dialog").getByText(/Extension 1101/).first().waitFor();
  await admin.getByRole("button",{name:"Hide & cancel QR"}).click();
  console.log("Computer QR requires console sign-in and displays the correct line");
  step="camera blocked";
  await phone.evaluate(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException("Blocked","NotAllowedError");};
  });
  await phone.getByRole("button",{name:"Scan QR code",exact:true}).click();
  await phone.getByText(/Camera access is blocked/).waitFor();
  assert(!await phone.locator("video").isVisible());
  step="black camera frames";
  await phone.evaluate(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{
      const c=document.createElement("canvas");
      c.width=c.height=384;
      const ctx=c.getContext("2d")!;
      ctx.fillStyle="black";ctx.fillRect(0,0,c.width,c.height);
      const stream=c.captureStream(5);
      setTimeout(()=>ctx.fillRect(0,0,c.width,c.height),250);
      return stream;
    };
  });
  await phone.getByRole("button",{name:"Retry camera"}).click();
  await phone.getByText(/camera image is dark|stopped sending video/).waitFor();
  assert(!await phone.locator("video").isVisible());
  assert(await phone.getByRole("button",{name:"Switch camera"}).isEnabled());
  console.log("Denied access and black frames show recovery actions without a black preview");
  step="header QR";
  await admin.goto("/users/"+uid,{waitUntil:"domcontentloaded"});
  await admin.getByRole("button",{name:"PWA QR",exact:true}).click();
  step="scan header QR";
  const cancelled=await scan(admin);
  const response=admin.waitForResponse(r=>r.url().endsWith("/phone-app/cancel"));
  await admin.getByRole("button",{name:"Hide & cancel QR"}).click();
  assert.equal((await response).status(),204);
  const use=(url:string)=>phone.request.post("/api/v1/phone-app/connect",{headers:phoneHeaders,data:{code:url.split("#pair=")[1]}});
  assert.equal((await use(cancelled)).status(),401);
  console.log("Header QR decoded and cancelled");
  step="mobile tab";
  await admin.goto("/users/"+uid+"?tab=mobile",{waitUntil:"domcontentloaded"});
  await admin.getByRole("button",{name:"Show PWA QR",exact:true}).click();
  const link=await scan(admin);
  assert(link.startsWith(origin+"/phone/app/#pair=") && link!==cancelled);
  step="target phone connection";
  const image=await admin.getByRole("img",{name:"One-time PWA pairing QR code"}).screenshot();
  await phone.getByLabel("QR image file").setInputFiles({name:"pair.png",mimeType:"image/png",buffer:image});
  console.log("QR image supplied locally after camera failure");
  await phone.getByRole("button",{name:"Connect phone"}).click();
  await phone.locator(".zp-top").waitFor();
  const session=await phone.request.get("/api/v1/phone-app/session",{headers:phoneHeaders});
  assert.equal((await session.json()).extension,"1102");
  assert.equal((await use(link)).status(),401);
  assert.equal((await phone.request.get("/api/v1"+base+"/users",{headers:phoneHeaders})).status(),401);
  await admin.getByRole("img",{name:"One-time PWA pairing QR code"}).waitFor({state:"hidden"});
  await admin.getByRole("dialog").getByRole("button",{name:"Close",exact:true}).last().click();
  await admin.getByTestId("mobile-devices").getByText(/Web app/i).first().waitFor();
  console.log("Mobile tab QR connected the target line, reuse and admin access rejected, device listed");
  step="compact viewport";
  await admin.setViewportSize({width:390,height:844});
  await admin.getByRole("button",{name:"PWA QR",exact:true}).click();
  await scan(admin);
  assert(await admin.getByRole("dialog").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  console.log("Compact screen QR decoded without horizontal overflow");
}catch(e){
  console.error("Failed at",step,(e as Error).name);
  process.exitCode=1;
}finally{
  await browser.close();
  await h.close();
  await db.drop();
}
