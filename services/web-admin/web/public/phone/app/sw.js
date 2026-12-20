// No caching of pairing links, SIP credentials, call history or media.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  if (event.request.mode !== "navigate" || !event.request.url.startsWith(self.registration.scope)) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><meta name=viewport content="width=device-width, initial-scale=1"><title>ZenConnect</title><main style="font:17px system-ui;padding:3rem 1.5rem;color:#142747"><h1>Phone offline</h1><p>Reconnect to the internet to make and receive calls.</p><a href="/phone/app/">Reconnect</a></main>',
    {headers:{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"}})));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type:"window",includeUncontrolled:true});
    const active = windows.find(w => w.url.startsWith(self.registration.scope));
    if (active) return active.focus();
    return self.clients.openWindow(self.registration.scope);
  })());
});
