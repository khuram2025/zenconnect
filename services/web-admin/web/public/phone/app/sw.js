// No caching of pairing links, SIP credentials, call history or media.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  if (event.request.mode !== "navigate" || !event.request.url.startsWith(self.registration.scope)) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><meta name=viewport content="width=device-width, initial-scale=1"><title>ZenConnect</title><main style="font:17px system-ui;padding:3rem 1.5rem;color:#142747"><h1>Phone offline</h1><p>Reconnect to the internet to make and receive calls.</p><a href="/phone/app/">Reconnect</a></main>',
    {headers:{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"}})));
});
const pushPath="/api/v1/phone-app/push";
const phoneHeaders={"X-Zen-Phone":"1","X-Requested-With":"zenconnect"};
const titles={queue:"Queue call",group:"Group call",campaign:"Campaign call",callback:"Callback"};
const wait=ms=>new Promise(done=>setTimeout(done,ms));
async function status(){
  const response=await fetch(pushPath,{headers:phoneHeaders,cache:"no-store",signal:AbortSignal.timeout(3000)});
  if(response.status===401) return null;
  if(!response.ok) throw new Error("unavailable");
  return (await response.json()).offer;
}
// One notice stands for the incoming call. The answer to an older push can come after that to a newer one: it must not
// replace the newer alert, nor take it away.
const tag="zc-incoming";
let pushes=0, decided=0, checking=null;
let ringing=null; // the alert shown last
let gone=0;       // the deadline of the call whose alert was taken away last
// Browsers take the permission away from an app that gets a push and shows nothing. So a push that changes nothing shows
// the alert that is there once more, without a sound.
async function sameAgain(icon){
  const before=ringing;
  const there=await self.registration.getNotifications({tag});
  const alert=[ringing!==before?ringing:null,...there]
    .find(a=>a && !a.data?.expired && a.data?.until>Date.now() && a.data.until!==gone);
  return self.registration.showNotification(alert?.title??"Recent call",{
    body:alert?.body??"Open ZenConnect to see recent calls.",icon,tag,
    data:alert?.data??{until:0,expired:true},silent:true});
}
self.addEventListener("push", event => {
  event.waitUntil((async()=>{
    const data=event.data?.json();
    const icon=self.registration.scope+"192.png";
    if(data?.kind==="test") return self.registration.showNotification("ZenConnect Phone",{
      body:"Background call alerts are working on this device.",icon,tag:"zc-test"});
    if(data?.kind!=="call" || !Number.isFinite(data.until)) return;
    const push=++pushes;
    const lookup=status().catch(()=>undefined);
    checking=lookup;
    const current=await lookup;
    if(checking===lookup) checking=null;
    // A late push without an answer from the server says nothing about the call that rings now.
    if(current===undefined && data.until<=Date.now()) return sameAgain(icon);
    // When two ask at the same time, the newest decides first. That takes no longer than its question to the server.
    while(checking) await checking;
    if(push<decided) return sameAgain(icon);
    decided=push;
    // Push messages can arrive out of order. Prefer the live offer, including
    // its call type, but keep the original fallback on a temporary outage.
    const offer=Number.isFinite(current?.until)?current:data;
    const until=offer.until;
    const pages=await self.clients.matchAll({type:"window"});
    const visible=pages.some(p=>p.visibilityState==="visible");
    const existing=await self.registration.getNotifications({tag});
    while(checking) await checking;
    if(push!==decided) return sameAgain(icon);
    const expired=current===null || Date.now()>=until;
    // A notice left by a previous call must not silence the next one. The
    // same tag replaces it, so request the platform's alert again on change.
    const duplicate=existing.some(a=>a.data?.until===until && a.data?.expired!==true);
    const quiet=expired||visible||duplicate;
    const title=expired?"Recent call":titles[offer.source]||"Incoming call";
    const body=expired?"Open ZenConnect to see recent calls.":"Tap to open ZenConnect and answer.";
    ringing={title,body,data:{until,expired}};
    await self.registration.showNotification(title,{
      body,icon,tag,data:ringing.data,silent:quiet,
      ...(!quiet?{renotify:true,vibrate:[400,200,400,200,600]}:{})
    });
    pages.forEach(p=>p.postMessage("phone-offer"));
    if(expired) return;
    // Close an outstanding alert when a different phone picks up. The OS can
    // suspend a worker early, so the app always verifies the offer again.
    // Offers can last 120 s plus 5 s of clock skew. Poll less often on
    // longer calls and wake at the deadline without another network request.
    for(let n=0;n<32;n++){
      const delay=Math.min(n<12?2200:5000,until-Date.now());
      if(delay>0) await wait(delay);
      const alerts=(await self.registration.getNotifications({tag})).filter(a=>a.data?.until===until && !a.data?.expired);
      if(!alerts.length || push!==decided) return;
      const live=Date.now()>=until?null:await status().catch(()=>undefined);
      if(push!==decided) return;
      if(Date.now()>=until || (live!==undefined && live?.until!==until)){
        gone=until;
        (await self.registration.getNotifications({tag})).filter(a=>a.data?.until===until).forEach(a=>a.close());
        pages.forEach(p=>p.postMessage("phone-offer"));
        return;
      }
    }
  })());
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type:"window",includeUncontrolled:true});
    const active = windows.find(w => w.url.startsWith(self.registration.scope));
    if (active) {active.postMessage("phone-offer"); return active.focus();}
    return self.clients.openWindow(self.registration.scope);
  })());
});
