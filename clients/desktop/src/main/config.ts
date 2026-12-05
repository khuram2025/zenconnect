/**
 * Settings: the user's choices (settings.json in the app's data folder) under an optional
 * administrator policy file that wins and can lock fields, for rolling the app out to a call
 * center floor without visiting each PC:
 *   Windows  %ProgramData%\ZenConnect\desktop.json
 *   macOS    /Library/Application Support/ZenConnect/desktop.json
 *   Linux    /etc/zenconnect/desktop.json
 * Policy keys: server, caFile or caPem, updateUrl, hotkeys, openAtLogin, lockServer.
 *
 * No Electron imports, so it is unit-tested.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeServerUrl } from "./server-url";
import { splitPems, normalizeFingerprint } from "./trust";

export const HOTKEY_ACTIONS = ["answer", "hangup", "mute", "hold", "dialClipboard", "showWindow"] as const;
export type HotkeyAction = (typeof HOTKEY_ACTIONS)[number];
export type Hotkeys = Record<HotkeyAction, string>;

export const DEFAULT_HOTKEYS: Hotkeys = {
  answer: "CommandOrControl+Alt+A",
  hangup: "CommandOrControl+Alt+H",
  mute: "CommandOrControl+Alt+M",
  hold: "CommandOrControl+Alt+P",
  dialClipboard: "CommandOrControl+Alt+D",
  showWindow: "CommandOrControl+Alt+Z",
};

export const HOTKEY_LABELS: Record<HotkeyAction, string> = {
  answer: "Answer a ringing call",
  hangup: "Hang up or decline",
  mute: "Mute or unmute",
  hold: "Hold or resume",
  dialClipboard: "Call the number on the clipboard",
  showWindow: "Show or hide ZenConnect",
};

/** Updates come from the desktop release feed on GitHub unless the policy or user points elsewhere. */
export const DEFAULT_UPDATE_URL = "https://github.com/khuram2025/zenconnect/releases/download/desktop-latest";

export interface Settings {
  serverUrl: string | null;
  caPems: string[];
  pinnedSha256: string[];
  hotkeys: Hotkeys;
  openAtLogin: boolean;
  startHidden: boolean;
  closeToTray: boolean;
  registerLinks: boolean;
  showWindowOnAnswer: boolean;
  /** Empty string turns automatic updates off. */
  updateUrl: string;
  /** Shown once: "ZenConnect is still running in the tray". */
  trayHintShown: boolean;
}

export const DEFAULTS: Settings = {
  serverUrl: null,
  caPems: [],
  pinnedSha256: [],
  hotkeys: { ...DEFAULT_HOTKEYS },
  openAtLogin: true,
  startHidden: false,
  closeToTray: true,
  registerLinks: true,
  showWindowOnAnswer: true,
  updateUrl: DEFAULT_UPDATE_URL,
  trayHintShown: false,
};

export interface Policy {
  server?: string;
  caPem?: string;
  caFile?: string;
  updateUrl?: string;
  hotkeys?: Partial<Hotkeys>;
  openAtLogin?: boolean;
  /** Users can't change the server address. */
  lockServer?: boolean;
}

export function policyPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (env.ZENCONNECT_POLICY) return env.ZENCONNECT_POLICY;
  if (platform === "win32") return join(env.ProgramData ?? "C:\\ProgramData", "ZenConnect", "desktop.json");
  if (platform === "darwin") return "/Library/Application Support/ZenConnect/desktop.json";
  return "/etc/zenconnect/desktop.json";
}

/** Reads the policy file; a missing file is no policy, a broken one is reported, not fatal. */
export function readPolicy(path: string, read = (p: string) => readFileSync(p, "utf8")): { policy: Policy; error: string | null } {
  let text: string;
  try {
    text = read(path);
  } catch {
    return { policy: {}, error: null };
  }
  try {
    const p = JSON.parse(text) as Policy;
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("not an object");
    if (p.caFile && !p.caPem) p.caPem = read(p.caFile);
    return { policy: p, error: null };
  } catch (e) {
    return { policy: {}, error: `Ignoring ${path}: ${e instanceof Error ? e.message : e}` };
  }
}

const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);

/** Settings as the app uses them: defaults, then the user's file, then the policy. */
export function effectiveSettings(user: Partial<Settings> | null | undefined, policy: Policy = {}): Settings {
  const u = (user && typeof user === "object" ? user : {}) as Partial<Settings>;
  const s: Settings = {
    serverUrl: typeof u.serverUrl === "string" ? safeServer(u.serverUrl) : null,
    caPems: Array.isArray(u.caPems) ? u.caPems.flatMap((p) => splitPems(String(p))) : [],
    pinnedSha256: Array.isArray(u.pinnedSha256) ? u.pinnedSha256.map((f) => normalizeFingerprint(String(f))).filter((f) => f.length === 64) : [],
    hotkeys: { ...DEFAULT_HOTKEYS },
    openAtLogin: bool(u.openAtLogin, DEFAULTS.openAtLogin),
    startHidden: bool(u.startHidden, DEFAULTS.startHidden),
    closeToTray: bool(u.closeToTray, DEFAULTS.closeToTray),
    registerLinks: bool(u.registerLinks, DEFAULTS.registerLinks),
    showWindowOnAnswer: bool(u.showWindowOnAnswer, DEFAULTS.showWindowOnAnswer),
    updateUrl: str(u.updateUrl, DEFAULTS.updateUrl),
    trayHintShown: bool(u.trayHintShown, false),
  };
  for (const a of HOTKEY_ACTIONS) if (typeof u.hotkeys?.[a] === "string") s.hotkeys[a] = u.hotkeys[a]!;

  if (policy.server) s.serverUrl = safeServer(policy.server) ?? s.serverUrl;
  if (policy.caPem) s.caPems = dedupe([...splitPems(policy.caPem), ...s.caPems]);
  if (typeof policy.updateUrl === "string") s.updateUrl = policy.updateUrl;
  if (typeof policy.openAtLogin === "boolean") s.openAtLogin = policy.openAtLogin;
  for (const a of HOTKEY_ACTIONS) if (typeof policy.hotkeys?.[a] === "string") s.hotkeys[a] = policy.hotkeys[a]!;
  return s;
}

/** Which settings the policy fixes, so the settings screen shows them read-only. */
export function lockedFields(policy: Policy): Set<keyof Settings | `hotkeys.${HotkeyAction}`> {
  const l = new Set<keyof Settings | `hotkeys.${HotkeyAction}`>();
  if (policy.server && policy.lockServer) l.add("serverUrl");
  if (typeof policy.updateUrl === "string") l.add("updateUrl");
  if (typeof policy.openAtLogin === "boolean") l.add("openAtLogin");
  for (const a of HOTKEY_ACTIONS) if (typeof policy.hotkeys?.[a] === "string") l.add(`hotkeys.${a}`);
  return l;
}

function safeServer(v: string): string | null {
  try {
    return normalizeServerUrl(v);
  } catch {
    return null;
  }
}

function dedupe(pems: string[]): string[] {
  return [...new Set(pems)];
}

/** Valid Electron accelerator? Empty means "no hotkey". Checked before registering. */
export function isValidAccelerator(acc: string): boolean {
  if (acc === "") return true;
  const parts = acc.split("+");
  if (parts.some((p) => !p)) return false;
  const mods = new Set(["Command", "Cmd", "Control", "Ctrl", "CommandOrControl", "CmdOrCtrl", "Alt", "Option", "AltGr", "Shift", "Super", "Meta"]);
  const key = parts[parts.length - 1]!;
  const keyOk = /^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4])|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc|num[0-9]|[)!@#$%^&*(:;<=>?_~{}|`'",./\\[\]-])$/i.test(key);
  const modsOk = parts.slice(0, -1).every((m) => mods.has(m));
  // A global hotkey without a modifier would steal a normal key from every app.
  return keyOk && modsOk && parts.length >= 2;
}

/** Two actions on one key would make one of them never fire. */
export function hotkeyConflicts(h: Hotkeys): string[] {
  const seen = new Map<string, HotkeyAction>();
  const out: string[] = [];
  for (const a of HOTKEY_ACTIONS) {
    const k = h[a].toLowerCase().replace(/cmdorctrl|commandorcontrol/g, "cmdorctrl");
    if (!k) continue;
    const prev = seen.get(k);
    if (prev) out.push(`${HOTKEY_LABELS[prev]} and ${HOTKEY_LABELS[a]} use the same keys`);
    else seen.set(k, a);
  }
  return out;
}
