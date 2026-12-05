/**
 * One preload for every window.
 *  - On the configured server's console it exposes `window.zenHost`, the phone bridge the
 *    console looks for (services/web-admin/web/src/lib/host-bridge.ts).
 *  - On the app's own pages (setup, settings, ring, offline) it exposes `window.zenDesktop`.
 * Nothing is exposed anywhere else, so a page the console links to gets no access.
 */
import { contextBridge, ipcRenderer } from "electron";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? "";
const serverOrigin = arg("zc-origin");
const hostName = arg("zc-host");

type Handler = (cmd: unknown) => { ok: boolean; error?: string };

if (serverOrigin && location.origin === serverOrigin) {
  let handler: Handler | null = null;
  ipcRenderer.on("zc:phone-command", (_e, id: number, cmd: unknown) => {
    let result: { ok: boolean; error?: string };
    if (!handler) result = { ok: false, error: "The console's phone is not running on this page" };
    else {
      try {
        const r = handler(cmd);
        result = { ok: !!r?.ok, error: typeof r?.error === "string" ? r.error : undefined };
      } catch (e) {
        result = { ok: false, error: e instanceof Error ? e.message : "failed" };
      }
    }
    ipcRenderer.send("zc:phone-command-result", id, result);
  });
  contextBridge.exposeInMainWorld("zenHost", {
    host: hostName,
    phoneState(state: unknown) {
      ipcRenderer.send("zc:phone-state", state);
    },
    onCommand(fn: Handler) {
      handler = fn;
      return () => {
        if (handler === fn) handler = null;
      };
    },
  });
} else if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("zenDesktop", {
    invoke: (channel: string, ...args: unknown[]) => {
      if (!channel.startsWith("zc:ui:")) throw new Error("unknown channel");
      return ipcRenderer.invoke(channel, ...args);
    },
    onRing: (fn: (call: unknown) => void) => {
      ipcRenderer.on("zc:ring", (_e, call) => fn(call));
    },
  });
}
