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
self.addEventListener("push", event => {
  event.waitUntil((async()=>{
    const data=event.data?.json();
    const icon=self.registration.scope+"192.png";
    if(data?.kind==="test") return self.registration.showNotification("ZenConnect Phone",{
      body:"Background call alerts are working on this device.",icon,tag:"zc-test"});
    if(data?.kind!=="call" || !Number.isFinite(data.until)) return;
    const tag="zc-incoming";
    const current=await status().catch(()=>undefined);
    const expired=Date.now()>=data.until || (current!==undefined && current?.until!==data.until);
    const pages=await self.clients.matchAll({type:"window"});
    const visible=pages.some(p=>p.visibilityState==="visible");
    const existing=await self.registration.getNotifications({tag});
    await self.registration.showNotification(expired?"Recent call":titles[data.source]||"Incoming call",{
      body:expired?"Open ZenConnect to see recent calls.":"Tap to open ZenConnect and answer.",
      icon,tag,data:{until:data.until},silent:expired||visible||existing.length>0,
      ...(!expired&&!visible&&!existing.length?{vibrate:[400,200,400,200,600]}:{})
    });
    pages.forEach(p=>p.postMessage("phone-offer"));
    if(expired) return;
    // Close an outstanding alert when a different phone picks up. The OS can
    // suspend a worker early, so the app always verifies the offer again.
    for(let n=0;n<12;n++){
      await wait(2200);
      const alerts=(await self.registration.getNotifications({tag})).filter(a=>a.data?.until===data.until);
      if(!alerts.length) return;
      const live=await status().catch(()=>undefined);
      if(Date.now()>=data.until || (live!==undefined && live?.until!==data.until)){
        alerts.forEach(a=>a.close());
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
