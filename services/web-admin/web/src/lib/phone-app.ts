export const phonePath = "/phone/app/";
export const isPhoneApp = typeof location !== "undefined" && [phonePath, phonePath.slice(0,-1)].includes(location.pathname);
export const phoneWorker = () => navigator.serviceWorker.register(phonePath+"sw.js",{scope:phonePath,updateViaCache:"none"});

export function readPairCode(value: string) {
  try {
    const url = new URL(value);
    if (url.origin === location.origin && url.pathname === phonePath && /^#pair=[\w-]{43}$/.test(url.hash)) return url.hash.slice(6);
  } catch { /* Unrelated QR */ }
  return "";
}

export type InstallEvent=Event & { prompt:()=>Promise<void>;userChoice:Promise<{outcome:string}> };
export let installEvent: InstallEvent | null = null;
export const clearInstall=()=>{installEvent=null;};
export function preparePhone() {
  // Keep the install prompt while moving from the pairing screen to the keypad.
  window.addEventListener("beforeinstallprompt", e=>{ e.preventDefault(); installEvent=e as InstallEvent; });
  window.addEventListener("appinstalled",clearInstall);
  const code = readPairCode(location.href);
  // Clear the one-time fragment before loading any other component or following links.
  if (location.hash || location.pathname !== phonePath) history.replaceState(null, "",phonePath+location.search);
  document.title = "ZenConnect Phone";
  document.querySelector("meta[name=viewport]")?.setAttribute("content","width=device-width, initial-scale=1, viewport-fit=cover");
  for (const [rel,file] of [["manifest","manifest.webmanifest"],["apple-touch-icon","180.png"]] as const) {
    const el = document.createElement("link");
    el.rel = rel; el.href = phonePath+file; document.head.append(el);
  }
  for (const [name,content] of [["theme-color","#142747"],["apple-mobile-web-app-title","ZenConnect"],["mobile-web-app-capable","yes"]] as const) {
    const el=document.createElement("meta"); el.name=name; el.content=content; document.head.append(el);
  }
  if ("serviceWorker" in navigator) void phoneWorker().catch(()=>{});
  return code;
}
