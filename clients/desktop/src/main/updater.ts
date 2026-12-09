/**
 * Automatic updates (electron-updater, "generic" feed). The feed is the desktop release on
 * GitHub by default; an administrator can point it at an internal web server (policy
 * updateUrl) or turn it off (""). Updates download in the background and install when the
 * app quits, or right away when the user picks "Restart to update" with no call in progress.
 */
import { app } from "electron";
import { autoUpdater } from "electron-updater";
import { log } from "./log";

export type UpdateStatus =
  | { state: "disabled"; reason: string }
  | { state: "idle" }
  | { state: "checking" }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  | { state: "current" }
  | { state: "error"; message: string };

let status: UpdateStatus = { state: "idle" };
let timer: ReturnType<typeof setInterval> | null = null;
let listeners: Array<(s: UpdateStatus) => void> = [];

const set = (s: UpdateStatus) => {
  status = s;
  for (const l of listeners) l(s);
};

export const updateStatus = () => status;
export const onUpdateStatus = (fn: (s: UpdateStatus) => void) => {
  listeners.push(fn);
  return () => (listeners = listeners.filter((l) => l !== fn));
};

export function startUpdater(feedUrl: string) {
  if (timer) clearInterval(timer);
  timer = null;
  if (!feedUrl) return set({ state: "disabled", reason: "Updates are turned off" });
  if (!app.isPackaged) return set({ state: "disabled", reason: "Updates run in installed builds only" });
  if (process.platform === "linux" && !process.env.APPIMAGE) {
    return set({ state: "disabled", reason: "Install updates with your package manager (.deb) or use the AppImage" });
  }
  autoUpdater.logger = { info: (m: unknown) => log("info", `updater: ${m}`), warn: (m: unknown) => log("warn", `updater: ${m}`), error: (m: unknown) => log("error", `updater: ${m}`), debug: () => {} } as never;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.setFeedURL({ provider: "generic", url: feedUrl.replace(/\/+$/, "") });
  autoUpdater.removeAllListeners();
  autoUpdater.on("checking-for-update", () => set({ state: "checking" }));
  autoUpdater.on("update-not-available", () => set({ state: "current" }));
  autoUpdater.on("download-progress", (p: { percent: number }) => set({ state: "downloading", version: (status as { version?: string }).version ?? "", percent: Math.round(p.percent) }));
  autoUpdater.on("update-available", (i: { version: string }) => set({ state: "downloading", version: i.version, percent: 0 }));
  autoUpdater.on("update-downloaded", (i: { version: string }) => set({ state: "ready", version: i.version }));
  autoUpdater.on("error", (e: Error) => set({ state: "error", message: e.message.split("\n")[0]!.slice(0, 200) }));
  setTimeout(() => void checkNow(), 20_000);
  timer = setInterval(() => void checkNow(), 4 * 60 * 60 * 1000);
}

export async function checkNow() {
  if (status.state === "disabled") return;
  try {
    await autoUpdater.checkForUpdates();
  } catch (e) {
    set({ state: "error", message: e instanceof Error ? e.message.split("\n")[0]!.slice(0, 200) : String(e) });
  }
}

export function restartToUpdate() {
  if (status.state === "ready") autoUpdater.quitAndInstall(false, true);
}
