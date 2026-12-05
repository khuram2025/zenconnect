/**
 * Start at sign-in. Windows and macOS use the OS login items; Linux uses an XDG autostart entry.
 * The app starts hidden in the tray when launched this way.
 */
import { app } from "electron";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "./log";

export const HIDDEN_ARG = "--hidden";

function linuxEntry(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart", "zenconnect.desktop");
}

export function setOpenAtLogin(on: boolean) {
  if (!app.isPackaged && !process.env.ZC_TEST) return; // dev runs would register the bare Electron binary
  try {
    if (process.platform === "linux") {
      const f = linuxEntry();
      if (on) {
        mkdirSync(join(f, ".."), { recursive: true });
        const exec = process.env.APPIMAGE ?? process.execPath;
        writeFileSync(f, `[Desktop Entry]\nType=Application\nName=ZenConnect\nExec="${exec}" ${HIDDEN_ARG}\nX-GNOME-Autostart-enabled=true\nTerminal=false\n`);
      } else if (existsSync(f)) rmSync(f);
      return;
    }
    app.setLoginItemSettings({ openAtLogin: on, args: [HIDDEN_ARG] });
  } catch (e) {
    log("warn", "could not change start at login", e);
  }
}

export function launchedAtLogin(): boolean {
  if (process.argv.includes(HIDDEN_ARG)) return true;
  if (process.platform === "darwin") {
    try {
      return app.getLoginItemSettings().wasOpenedAtLogin === true;
    } catch {
      return false;
    }
  }
  return false;
}
