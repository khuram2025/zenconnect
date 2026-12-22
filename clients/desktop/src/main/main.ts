/**
 * ZenConnect desktop app (Electron main process).
 *
 * The window shows the appliance's own web console (sign-in, agent desktop, inbox, wallboard,
 * browser phone), so the desktop always matches the server's version. Around it the app adds
 * what a browser tab can't do: a tray icon with the phone's status, a ring window and native
 * notification when a call comes in while the console is minimised, global hotkeys,
 * tel:/sip:/callto: links, start at sign-in, automatic updates, and trust for the appliance's
 * own certificate authority. The console's phone talks to this process through the small
 * bridge in services/web-admin/web/src/lib/host-bridge.ts (window.zenHost, set up by preload).
 */
import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  screen,
  session,
  shell,
  systemPreferences,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_HOTKEYS,
  HOTKEY_ACTIONS,
  HOTKEY_LABELS,
  effectiveSettings,
  hotkeyConflicts,
  isValidAccelerator,
  lockedFields,
  policyPath,
  readPolicy,
  type HotkeyAction,
  type Policy,
  type Settings,
} from "./config";
import { DIAL_SCHEMES, extractNumber, findDialArg, parseDialUri } from "./dial";
import { isServerOrigin, normalizeServerUrl, ServerAddressError, hostnameOf } from "./server-url";
import { describeCert, pickOfferedCa, sha256Hex, splitPems, verifyChain, normalizeFingerprint } from "./trust";
import { probeServer } from "./probe";
import { NO_PHONE, canRestartForUpdate, sanitizeState, trayView, wantsRingAlert, type HostCommand, type HostCommandResult, type HostPhoneState, type TrayView } from "./phone-state";
import { initLog, log } from "./log";
import { launchedAtLogin, setOpenAtLogin } from "./autostart";
import { mayAskForScreen, shareQuestion } from "./screen-share";
import { checkNow, onUpdateStatus, restartToUpdate, startUpdater, updateStatus } from "./updater";

const TEST = !!process.env.ZC_TEST;
if (process.env.ZC_USER_DATA) app.setPath("userData", process.env.ZC_USER_DATA);

app.setName("ZenConnect");
if (process.platform === "win32") app.setAppUserModelId("com.zenconnect.desktop");
// Ring and call audio must play while the window is hidden or minimised.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-background-timer-throttling");
if (process.env.ZC_FAKE_MEDIA) {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
}

const ROOT = join(__dirname, "..", "..");
const PRELOAD = join(__dirname, "..", "preload", "preload.js");
const PAGES = join(__dirname, "..", "renderer");
const ASSETS = join(ROOT, "assets");
const pageUrl = (name: string, q: Record<string, string> = {}) => {
  const u = pathToFileURL(join(PAGES, `${name}.html`));
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
};
const isOwnPage = (url: string) => url.startsWith(pathToFileURL(PAGES).toString());

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

let policy: Policy = {};
let policyError: string | null = null;
let userSettings: Partial<Settings> = {};
let settings: Settings = effectiveSettings({});
const settingsFile = () => join(app.getPath("userData"), "settings.json");

function loadSettings() {
  ({ policy, error: policyError } = readPolicy(policyPath(process.platform, process.env)));
  if (policyError) log("warn", policyError);
  try {
    userSettings = JSON.parse(readFileSync(settingsFile(), "utf8"));
  } catch {
    userSettings = {};
  }
  // Scripted installs: ZenConnect.exe --server=https://zen.acme.local:9443
  const arg = process.argv.find((a) => a.startsWith("--server="));
  if (arg && !userSettings.serverUrl) {
    try {
      userSettings.serverUrl = normalizeServerUrl(arg.slice("--server=".length));
    } catch {
      /* ignore a bad argument; setup asks */
    }
  }
  settings = effectiveSettings(userSettings, policy);
}

function saveSettings(patch: Partial<Settings>) {
  userSettings = { ...userSettings, ...patch };
  mkdirSync(app.getPath("userData"), { recursive: true });
  writeFileSync(settingsFile(), JSON.stringify(userSettings, null, 2));
  settings = effectiveSettings(userSettings, policy);
}

// ---------------------------------------------------------------------------------------------
// Certificate trust for the appliance's own CA
// ---------------------------------------------------------------------------------------------

function verifyProc(req: Electron.Request, cb: (code: number) => void) {
  if (process.env.ZC_DEBUG_TRUST) log("info", `verify ${req.hostname} ${req.verificationResult}`);
  if (req.verificationResult === "net::OK") return cb(-3);
  const pems: string[] = [];
  const seen = new Set<string>();
  let c: Electron.Certificate | undefined = req.certificate;
  while (c && c.data && !seen.has(c.fingerprint)) {
    seen.add(c.fingerprint);
    pems.push(c.data);
    c = c.issuerCert;
  }
  const v = verifyChain(pems, req.hostname, { caPems: settings.caPems, pinnedSha256: settings.pinnedSha256 });
  if (v.trusted) return cb(0);
  if (settings.caPems.length || settings.pinnedSha256.length) log("warn", `certificate for ${req.hostname} not trusted: ${v.reason}`);
  cb(-3);
}

function installTrust() {
  session.defaultSession.setCertificateVerifyProc(verifyProc);
}

/**
 * Chromium caches certificate results per session, including failures, so checks of a server
 * that is not trusted yet run in a throw-away session; the console's session only meets the
 * server once the user has approved its certificate.
 */
let probeSeq = 0;
function probeSession(): Electron.Session {
  const s = session.fromPartition(`zc-probe-${Date.now()}-${++probeSeq}`, { cache: false });
  s.setCertificateVerifyProc(verifyProc);
  return s;
}

// ---------------------------------------------------------------------------------------------
// Phone state from the console, and commands to it
// ---------------------------------------------------------------------------------------------

let phone: HostPhoneState = NO_PHONE;
let signedIn = false;
let cmdSeq = 0;
const pendingCmds = new Map<number, (r: HostCommandResult) => void>();

function phoneCommand(cmd: HostCommand): Promise<HostCommandResult> {
  const wc = mainWin?.webContents;
  if (!wc || wc.isDestroyed() || !isServerOrigin(wc.getURL(), settings.serverUrl)) return Promise.resolve({ ok: false, error: "The console is not open" });
  const id = ++cmdSeq;
  wc.send("zc:phone-command", id, cmd);
  return new Promise((resolve) => {
    pendingCmds.set(id, resolve);
    setTimeout(() => {
      if (pendingCmds.delete(id)) resolve({ ok: false, error: "The console did not answer" });
    }, 4000);
  });
}

function fromConsole(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return !!mainWin && e.sender === mainWin.webContents && isServerOrigin(e.senderFrame?.url ?? "", settings.serverUrl);
}

ipcMain.on("zc:phone-state", (e, raw) => {
  if (!fromConsole(e)) return;
  const s = sanitizeState(raw);
  if (s) onPhoneState(s);
});

ipcMain.on("zc:phone-command-result", (e, id: number, result: HostCommandResult) => {
  if (!fromConsole(e)) return;
  const done = pendingCmds.get(id);
  if (!done) return;
  pendingCmds.delete(id);
  done({ ok: !!result?.ok, error: typeof result?.error === "string" ? result.error : undefined });
});

function onPhoneState(s: HostPhoneState) {
  const prev = phone;
  phone = s;
  if (prev.call?.id !== s.call?.id || prev.call?.state !== s.call?.state) log("info", `phone: ${s.status} call=${s.call ? `${s.call.direction}/${s.call.state}` : "none"}`);
  updateTray();
  updateRingAlert();
  updateBadge();
  void tryPendingDial();
  if (!s.call && updateStatus().state === "ready") updateTray();
}

// ---------------------------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------------------------

let mainWin: BrowserWindow | null = null;
let setupWin: BrowserWindow | null = null;
let settingsWin: BrowserWindow | null = null;
let ringWin: BrowserWindow | null = null;
let quitting = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

const appIcon = () => nativeImage.createFromPath(join(ASSETS, process.platform === "win32" ? "icon-256.png" : "icon.png"));

const webPrefs = (extra: Electron.WebPreferences = {}): Electron.WebPreferences => ({
  preload: PRELOAD,
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
  spellcheck: true,
  additionalArguments: [`--zc-origin=${settings.serverUrl ?? ""}`, `--zc-host=desktop/${app.getVersion()}`],
  ...extra,
});

function consoleFocused(): boolean {
  return !!mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized() && mainWin.isFocused();
}

function showMain() {
  if (!settings.serverUrl) return openSetup();
  if (!mainWin || mainWin.isDestroyed()) createMain(false);
  if (mainWin!.isMinimized()) mainWin!.restore();
  mainWin!.show();
  mainWin!.focus();
}

function toggleMain() {
  if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized() && mainWin.isFocused()) mainWin.hide();
  else showMain();
}

function loadConsole() {
  if (!mainWin || !settings.serverUrl) return;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  void mainWin.loadURL(`${settings.serverUrl}/`);
}

function createMain(hidden: boolean) {
  const bounds = (userSettings as { bounds?: Electron.Rectangle }).bounds;
  mainWin = new BrowserWindow({
    width: bounds?.width ?? 1280,
    height: bounds?.height ?? 820,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 880,
    minHeight: 560,
    show: false,
    title: "ZenConnect",
    icon: appIcon(),
    autoHideMenuBar: true,
    backgroundColor: "#0f1420",
    webPreferences: webPrefs({ backgroundThrottling: false }),
  });
  const win = mainWin;
  win.once("ready-to-show", () => {
    if (!hidden) win.show();
  });
  win.on("close", (e) => {
    saveSettings({ bounds: win.getNormalBounds() } as Partial<Settings>);
    if (quitting || !settings.closeToTray) return;
    e.preventDefault();
    win.hide();
    if (!settings.trayHintShown) {
      notify("ZenConnect is still running", "Calls keep ringing here. Quit from the tray icon.");
      saveSettings({ trayHintShown: true });
    }
  });
  win.on("closed", () => {
    if (mainWin === win) mainWin = null;
    phone = NO_PHONE;
    updateTray();
    updateRingAlert();
  });
  for (const ev of ["focus", "blur", "show", "hide", "minimize", "restore"] as const) win.on(ev as "focus", () => updateRingAlert());

  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (isServerOrigin(url, settings.serverUrl)) {
      return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: appIcon(), webPreferences: webPrefs() } };
    }
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) void shell.openExternal(url);
    else if (parseDialUri(url)) requestDial(parseDialUri(url)!);
    return { action: "deny" };
  });
  wc.on("will-navigate", (e, url) => {
    if (isServerOrigin(url, settings.serverUrl) || isOwnPage(url)) return;
    e.preventDefault();
    const n = parseDialUri(url);
    if (n) requestDial(n);
    else if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  const track = (url: string) => {
    if (!isServerOrigin(url, settings.serverUrl)) {
      signedIn = false;
      phone = NO_PHONE;
    } else signedIn = !new URL(url).pathname.startsWith("/login");
    if (!signedIn) phone = NO_PHONE;
    updateTray();
    updateBadge();
  };
  wc.on("did-navigate", (_e, url) => track(url));
  wc.on("did-navigate-in-page", (_e, url, isMain) => isMain && track(url));
  wc.on("did-fail-load", (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3 /* aborted by a new navigation */) return;
    log("warn", `console failed to load: ${code} ${desc} ${url}`);
    void win.loadURL(pageUrl("offline", { reason: describeLoadError(code, desc), server: settings.serverUrl ?? "" }));
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(loadConsole, 15_000);
  });
  wc.on("render-process-gone", (_e, d) => {
    log("error", `console renderer gone: ${d.reason}`);
    if (d.reason !== "clean-exit") setTimeout(loadConsole, 1000);
  });
  wc.on("before-input-event", (e, input) => {
    // F5 / Ctrl+R reload the console like a browser; Ctrl+Shift+I opens developer tools for support.
    const mod = input.control || input.meta;
    if (input.type !== "keyDown") return;
    if (input.key === "F5" || (mod && input.key.toLowerCase() === "r" && !input.shift)) {
      e.preventDefault();
      loadConsole();
    }
    if (mod && input.shift && input.key.toLowerCase() === "i") wc.toggleDevTools();
  });
  loadConsole();
}

function describeLoadError(code: number, desc: string): string {
  if (/CERT|SSL/i.test(desc)) return "The server's certificate is not trusted. Open Change server to approve its certificate again.";
  if (code === -102 || /REFUSED/.test(desc)) return "The server refused the connection.";
  if (code === -105 || /NAME_NOT_RESOLVED/.test(desc)) return "The server address could not be found.";
  if (code === -106 || /INTERNET_DISCONNECTED/.test(desc)) return "This computer is offline.";
  if (/TIMED_OUT/.test(desc)) return "The server did not answer in time.";
  return `The console could not be loaded (${desc}).`;
}

function smallWindow(name: string, opts: Electron.BrowserWindowConstructorOptions): BrowserWindow {
  const w = new BrowserWindow({
    show: false,
    icon: appIcon(),
    autoHideMenuBar: true,
    backgroundColor: "#0f1420",
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    ...opts,
    webPreferences: webPrefs(),
  });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  w.webContents.on("will-navigate", (e, url) => !isOwnPage(url) && e.preventDefault());
  void w.loadURL(pageUrl(name));
  return w;
}

function openSetup() {
  if (setupWin && !setupWin.isDestroyed()) return setupWin.show();
  setupWin = smallWindow("setup", { width: 560, height: 640, title: "Connect to ZenConnect" });
  setupWin.once("ready-to-show", () => setupWin?.show());
  setupWin.on("closed", () => {
    setupWin = null;
    if (!settings.serverUrl && !quitting && !TEST) app.quit();
  });
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) return settingsWin.show();
  settingsWin = smallWindow("settings", { width: 620, height: 760, title: "ZenConnect settings", resizable: true, minWidth: 520, minHeight: 500 });
  settingsWin.once("ready-to-show", () => settingsWin?.show());
  settingsWin.on("closed", () => (settingsWin = null));
}

// ---------------------------------------------------------------------------------------------
// Incoming call: ring window, native notification, taskbar flash
// ---------------------------------------------------------------------------------------------

let notifiedCall: string | null = null;
let callNote: Notification | null = null;
const testLog = { notifications: [] as Array<{ title: string; body: string }>, flashes: 0, ringShown: 0 };

function notify(title: string, body: string, onClick?: () => void, opts: Partial<Electron.NotificationConstructorOptions> = {}): Notification | null {
  testLog.notifications.push({ title, body });
  if (!Notification.isSupported()) return null;
  try {
    const n = new Notification({ title, body, icon: appIcon(), ...opts });
    n.on("click", () => (onClick ?? showMain)());
    n.show();
    return n;
  } catch (e) {
    log("warn", "notification failed", e);
    return null;
  }
}

function updateRingAlert() {
  const want = wantsRingAlert(phone, consoleFocused());
  const call = phone.call;
  if (want && call) {
    if (notifiedCall !== call.id) {
      notifiedCall = call.id;
      callNote?.close();
      callNote = notify("Incoming call", call.peerName ? `${call.peerName} (${call.peer})` : call.peer, showMain, { silent: true, urgency: "critical", timeoutType: "never" });
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.flashFrame(true);
        testLog.flashes++;
      }
    }
    if (!ringWin || ringWin.isDestroyed()) {
      const wa = screen.getPrimaryDisplay().workArea;
      const W = 360, H = 148;
      ringWin = new BrowserWindow({
        x: wa.x + wa.width - W - 16,
        y: wa.y + wa.height - H - 16,
        width: W,
        height: H,
        frame: false,
        resizable: false,
        movable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        transparent: false,
        backgroundColor: "#141a2a",
        title: "Incoming call",
        webPreferences: webPrefs(),
      });
      ringWin.setAlwaysOnTop(true, "screen-saver");
      ringWin.setVisibleOnAllWorkspaces(true);
      ringWin.webContents.on("will-navigate", (e) => e.preventDefault());
      ringWin.once("ready-to-show", () => {
        // Don't steal the keyboard from whatever the agent is typing in.
        ringWin?.showInactive();
        testLog.ringShown++;
      });
      ringWin.on("closed", () => (ringWin = null));
      void ringWin.loadURL(pageUrl("ring"));
    } else ringWin.webContents.send("zc:ring", call);
  } else {
    if (ringWin && !ringWin.isDestroyed()) ringWin.close();
    ringWin = null;
    if (!phone.call || phone.call.state !== "ringing") {
      callNote?.close();
      callNote = null;
      if (notifiedCall && mainWin && !mainWin.isDestroyed()) mainWin.flashFrame(false);
      notifiedCall = null;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Tray, badge, menu
// ---------------------------------------------------------------------------------------------

let tray: Tray | null = null;
let lastTray: TrayView | null = null;
let lastBadge = 0;
const trayImages = new Map<string, NativeImage>();
const trayImage = (name: string) => {
  if (!trayImages.has(name)) {
    const img = nativeImage.createFromPath(join(ASSETS, "tray", `${name}.png`));
    if (process.platform === "darwin") img.setTemplateImage(false);
    trayImages.set(name, img);
  }
  return trayImages.get(name)!;
};

function updateTray() {
  const v = trayView(phone, signedIn);
  lastTray = v;
  if (!tray) {
    tray = new Tray(trayImage(v.icon));
    tray.on("click", () => (process.platform === "darwin" ? tray?.popUpContextMenu() : toggleMain()));
    tray.on("double-click", () => showMain());
  }
  tray.setImage(trayImage(v.icon));
  tray.setToolTip(v.tooltip);
  const c = phone.call;
  const up = updateStatus();
  const items: MenuItemConstructorOptions[] = [
    { label: v.statusLine, enabled: false },
    { type: "separator" },
    ...(c?.state === "ringing" && c.direction === "incoming"
      ? ([
          { label: "Answer", click: () => void runHotkey("answer") },
          { label: "Decline", click: () => void runHotkey("hangup") },
          { type: "separator" },
        ] as MenuItemConstructorOptions[])
      : []),
    ...(c && c.state !== "ringing"
      ? ([
          { label: c.muted ? "Unmute" : "Mute", click: () => void runHotkey("mute") },
          ...(c.state === "talking" ? [{ label: c.held ? "Resume" : "Hold", click: () => void runHotkey("hold") }] : []),
          { label: "Hang up", click: () => void runHotkey("hangup") },
          { type: "separator" },
        ] as MenuItemConstructorOptions[])
      : []),
    { label: "Show ZenConnect", click: showMain },
    { label: "Call number on clipboard", enabled: phone.status === "ready" && !c, click: () => void runHotkey("dialClipboard") },
    { type: "separator" },
    { label: "Settings…", click: openSettings },
    { label: "Start at sign-in", type: "checkbox", checked: settings.openAtLogin, enabled: !lockedFields(policy).has("openAtLogin"), click: (mi) => applySettings({ openAtLogin: mi.checked }) },
    ...(up.state === "ready"
      ? [{ label: `Restart to update to ${up.version}`, enabled: canRestartForUpdate(phone), click: () => restartToUpdate() }]
      : []),
    { type: "separator" },
    { label: "Quit ZenConnect", click: () => quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function updateBadge() {
  const n = signedIn ? phone.missed : 0;
  if (n === lastBadge) return;
  lastBadge = n;
  if (process.platform === "win32") {
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.setOverlayIcon(n ? nativeImage.createFromPath(join(ASSETS, "tray", `badge-${n > 9 ? "many" : n}.png`)) : null, n ? `${n} missed calls` : "");
    }
  } else app.setBadgeCount(n);
}

function buildAppMenu() {
  const mac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    {
      label: mac ? "ZenConnect" : "&File",
      submenu: [
        { label: "About ZenConnect", click: showAbout },
        { label: "Settings…", accelerator: "CommandOrControl+,", click: openSettings },
        { label: "Change server…", click: openSetup, enabled: !lockedFields(policy).has("serverUrl") },
        { label: "Check for updates", click: () => void checkNow() },
        { type: "separator" },
        { label: mac ? "Close window" : "Close to tray", accelerator: "CommandOrControl+W", click: () => mainWin?.hide() },
        { label: "Quit", accelerator: mac ? "Command+Q" : "Control+Q", click: () => quit() },
      ],
    },
    { role: "editMenu" },
    {
      label: "&View",
      submenu: [
        { label: "Reload console", accelerator: "CommandOrControl+R", click: loadConsole },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function showAbout() {
  void dialog.showMessageBox({
    type: "info",
    title: "About ZenConnect",
    message: `ZenConnect ${app.getVersion()}`,
    detail: `Server: ${settings.serverUrl ?? "not set"}\nElectron ${process.versions.electron}, Chromium ${process.versions.chrome}\nLogs: ${join(app.getPath("userData"), "logs")}`,
    icon: appIcon(),
  });
}

// ---------------------------------------------------------------------------------------------
// Hotkeys, click-to-dial
// ---------------------------------------------------------------------------------------------

let hotkeyFailures: string[] = [];

function registerHotkeys() {
  globalShortcut.unregisterAll();
  hotkeyFailures = [];
  for (const a of HOTKEY_ACTIONS) {
    const acc = settings.hotkeys[a];
    if (!acc) continue;
    if (!isValidAccelerator(acc)) {
      hotkeyFailures.push(`${HOTKEY_LABELS[a]}: "${acc}" is not a valid key combination`);
      continue;
    }
    let ok = false;
    try {
      ok = globalShortcut.register(acc, () => void runHotkey(a));
    } catch {
      ok = false;
    }
    if (!ok) hotkeyFailures.push(`${HOTKEY_LABELS[a]}: ${acc} is taken by another app`);
  }
  if (hotkeyFailures.length) log("warn", "hotkeys not registered", hotkeyFailures);
}

async function runHotkey(a: HotkeyAction): Promise<HostCommandResult> {
  switch (a) {
    case "answer": {
      const r = await phoneCommand({ type: "answer" });
      if (r.ok && settings.showWindowOnAnswer) showMain();
      return r;
    }
    case "hangup":
      return phoneCommand({ type: "hangup" });
    case "mute":
      return phoneCommand({ type: "toggleMute" });
    case "hold":
      return phoneCommand({ type: "toggleHold" });
    case "dialClipboard": {
      const text = await clipboard.readText();
      const n = extractNumber(text);
      if (!n) {
        notify("No phone number to call", "Copy a phone number first, then press the hotkey again.");
        return { ok: false, error: "No phone number on the clipboard" };
      }
      requestDial(n);
      return { ok: true };
    }
    case "showWindow":
      toggleMain();
      return { ok: true };
  }
}

/** A dial request waits up to 45 s for the console's phone to be ready (e.g. right after start). */
let pendingDial: { number: string; at: number; navigated: boolean } | null = null;
let dialTimer: ReturnType<typeof setInterval> | null = null;

function requestDial(number: string) {
  log("info", `dial request ${number}`);
  pendingDial = { number, at: Date.now(), navigated: false };
  showMain();
  if (!dialTimer) dialTimer = setInterval(() => void tryPendingDial(), 1500);
  void tryPendingDial();
}

let dialing = false;
async function tryPendingDial() {
  const p = pendingDial;
  if (!p || dialing) return;
  const done = () => {
    pendingDial = null;
    if (dialTimer) clearInterval(dialTimer);
    dialTimer = null;
  };
  if (Date.now() - p.at > 45_000) {
    done();
    notify("Call not placed", `Couldn't call ${p.number}: ${signedIn ? "the phone did not connect" : "sign in to ZenConnect first"}.`);
    return;
  }
  if (phone.call) {
    done();
    notify("Call not placed", `Finish the current call before calling ${p.number}.`);
    return;
  }
  if (phone.status === "ready") {
    dialing = true;
    const r = await phoneCommand({ type: "dial", number: p.number });
    dialing = false;
    done();
    if (!r.ok) notify("Call not placed", r.error ?? `Couldn't call ${p.number}.`);
    return;
  }
  // Signed in but on a page without the phone (e.g. My account): go to the home page.
  if (phone.status === "none" && signedIn && !p.navigated && mainWin) {
    p.navigated = true;
    loadConsole();
  }
}

function registerLinkHandlers(on: boolean) {
  if (TEST) return;
  for (const s of DIAL_SCHEMES) {
    try {
      if (!on) {
        app.removeAsDefaultProtocolClient(s);
        continue;
      }
      if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient(s, process.execPath, [join(process.argv[1]!)]);
      else app.setAsDefaultProtocolClient(s);
    } catch (e) {
      log("warn", `could not register ${s}: links`, e);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Local pages (setup, settings, ring, offline) talk to main through these
// ---------------------------------------------------------------------------------------------

function fromOwnPage(e: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return isOwnPage(e.senderFrame?.url ?? "");
}

function handle(channel: string, fn: (...args: any[]) => unknown) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!fromOwnPage(e)) throw new Error("not allowed");
    return fn(...args);
  });
}

type ProbeAnswer =
  | { ok: true; origin: string }
  | { ok: false; origin?: string; error: string }
  | { ok: false; origin: string; needsTrust: true; ca: ReturnType<typeof describeCert> | null; caPem: string | null; leaf: ReturnType<typeof describeCert>; leafSha256: string };

/** Can Chromium load the console with the trust we have? */
async function reachable(origin: string): Promise<{ ok: true } | { ok: false; cert: boolean; error: string }> {
  try {
    const res = await probeSession().fetch(`${origin}/healthz`, { method: "GET", cache: "no-store" } as RequestInit);
    await res.arrayBuffer().catch(() => {});
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, cert: /CERT|SSL/i.test(msg), error: msg };
  }
}

async function probe(address: string): Promise<ProbeAnswer> {
  let origin: string;
  try {
    origin = normalizeServerUrl(address);
  } catch (e) {
    return { ok: false, error: e instanceof ServerAddressError ? e.message : "That does not look like a server address." };
  }
  const r = await reachable(origin);
  if (r.ok) return { ok: true, origin };
  if (!r.cert) {
    log("warn", `probe ${origin}: ${r.error}`);
    return { ok: false, origin, error: `Can't reach ${origin}. Check the address and that this computer is on the same network as the server. (${r.error.replace(/^net::/, "")})` };
  }
  try {
    const { chainPems, publishedCaPems } = await probeServer(origin);
    if (!chainPems.length) return { ok: false, origin, error: "The server did not present a certificate." };
    const caPem = pickOfferedCa(chainPems, publishedCaPems, hostnameOf(origin));
    return { ok: false, origin, needsTrust: true, ca: caPem ? describeCert(caPem) : null, caPem, leaf: describeCert(chainPems[0]!), leafSha256: sha256Hex(chainPems[0]!) };
  } catch (e) {
    return { ok: false, origin, error: `Couldn't read the server's certificate: ${e instanceof Error ? e.message : e}` };
  }
}

async function connectTo(origin: string) {
  const changed = settings.serverUrl !== origin;
  saveSettings({ serverUrl: origin });
  setupWin?.close();
  if (changed && mainWin && !mainWin.isDestroyed()) {
    // The preload is told the console's origin when the window is made.
    quittingWindow(mainWin);
    mainWin = null;
  }
  showMain();
  void askForMicrophone();
}

function quittingWindow(w: BrowserWindow) {
  w.removeAllListeners("close");
  w.destroy();
}

function registerUiHandlers() {
  handle("zc:ui:setup-info", () => ({ server: settings.serverUrl, locked: lockedFields(policy).has("serverUrl"), version: app.getVersion(), policyError }));
  handle("zc:ui:setup-probe", (address: string) => probe(String(address)));
  handle("zc:ui:setup-trust", async (origin: string, kind: "ca" | "pin", value: string) => {
    origin = normalizeServerUrl(String(origin));
    if (kind === "ca") {
      const pems = splitPems(String(value));
      if (!pems.length) return { ok: false, error: "That file has no certificate in it." };
      saveSettings({ caPems: [...new Set([...(userSettings.caPems ?? []), ...pems])] });
    } else {
      const fp = normalizeFingerprint(String(value));
      if (fp.length !== 64) return { ok: false, error: "Bad fingerprint." };
      saveSettings({ pinnedSha256: [...new Set([...(userSettings.pinnedSha256 ?? []), fp])] });
    }
    const r = await reachable(origin);
    if (!r.ok) return { ok: false, error: r.cert ? "The server's certificate still isn't accepted with that certificate authority. Check you picked this server's ca.crt." : `Can't reach ${origin} (${r.error}).` };
    await connectTo(origin);
    return { ok: true };
  });
  handle("zc:ui:setup-import-ca", async () => {
    const parent = BrowserWindow.getFocusedWindow() ?? undefined;
    const r = await dialog.showOpenDialog(parent!, { title: "Choose the server's CA certificate", filters: [{ name: "Certificates", extensions: ["crt", "pem", "cer"] }], properties: ["openFile"] });
    if (r.canceled || !r.filePaths[0]) return null;
    const text = readFileSync(r.filePaths[0], "utf8");
    const pems = splitPems(text);
    if (!pems.length) return { error: "That file has no PEM certificate in it (it should start with -----BEGIN CERTIFICATE-----)." };
    return { pem: pems.join(""), ca: describeCert(pems[0]!) };
  });
  handle("zc:ui:setup-connect", async (origin: string) => {
    origin = normalizeServerUrl(String(origin));
    const r = await reachable(origin);
    if (!r.ok) return { ok: false, error: r.error };
    await connectTo(origin);
    return { ok: true };
  });

  handle("zc:ui:settings-get", () => ({
    settings: { ...settings, caPems: undefined },
    cas: settings.caPems.map((p) => describeCert(p)),
    pins: settings.pinnedSha256,
    locked: [...lockedFields(policy)],
    labels: HOTKEY_LABELS,
    defaults: DEFAULT_HOTKEYS,
    hotkeyFailures,
    version: app.getVersion(),
    platform: process.platform,
    update: updateStatus(),
    logs: join(app.getPath("userData"), "logs"),
  }));
  handle("zc:ui:settings-set", (patch: Partial<Settings>) => applySettings(patch));
  handle("zc:ui:forget-trust", () => {
    saveSettings({ caPems: [], pinnedSha256: [] });
    // Certificates the console already accepted stay cached until the app restarts.
    app.relaunch();
    quit();
    return { ok: true };
  });
  handle("zc:ui:change-server", () => openSetup());
  handle("zc:ui:check-updates", () => checkNow());
  handle("zc:ui:restart-update", () => (canRestartForUpdate(phone) ? restartToUpdate() : { error: "Finish the call first" }));
  handle("zc:ui:open-logs", () => shell.openPath(join(app.getPath("userData"), "logs")));
  handle("zc:ui:retry", () => loadConsole());
  handle("zc:ui:ring-state", () => phone.call);
  handle("zc:ui:ring-action", async (action: "answer" | "decline") => {
    if (action === "answer") return runHotkey("answer");
    return phoneCommand({ type: "decline" });
  });
  handle("zc:ui:ring-open", () => showMain());
}

/** Applies a settings change from the settings screen or tray. Returns problems to show. */
function applySettings(patch: Partial<Settings>): { ok: boolean; errors: string[] } {
  const locked = lockedFields(policy);
  const clean: Partial<Settings> = {};
  const errors: string[] = [];
  for (const k of ["openAtLogin", "startHidden", "closeToTray", "registerLinks", "showWindowOnAnswer"] as const) {
    if (typeof patch[k] === "boolean" && !locked.has(k)) clean[k] = patch[k];
  }
  if (typeof patch.updateUrl === "string" && !locked.has("updateUrl")) {
    const u = patch.updateUrl.trim();
    if (u && !/^https:\/\//i.test(u)) errors.push("The update address must start with https://");
    else clean.updateUrl = u;
  }
  if (patch.hotkeys && typeof patch.hotkeys === "object") {
    const next = { ...settings.hotkeys };
    for (const a of HOTKEY_ACTIONS) {
      const v = patch.hotkeys[a];
      if (typeof v !== "string" || locked.has(`hotkeys.${a}`)) continue;
      if (!isValidAccelerator(v.trim())) errors.push(`${HOTKEY_LABELS[a]}: "${v}" is not a valid key combination. Use at least one of Ctrl, Alt, Shift plus a key.`);
      else next[a] = v.trim();
    }
    errors.push(...hotkeyConflicts(next));
    if (!errors.length) clean.hotkeys = next;
  }
  if (errors.length) return { ok: false, errors };
  const before = settings;
  saveSettings(clean);
  if (clean.hotkeys) registerHotkeys();
  if (clean.openAtLogin !== undefined && clean.openAtLogin !== before.openAtLogin) setOpenAtLogin(settings.openAtLogin);
  if (clean.registerLinks !== undefined && clean.registerLinks !== before.registerLinks) registerLinkHandlers(settings.registerLinks);
  if (clean.updateUrl !== undefined && clean.updateUrl !== before.updateUrl) startUpdater(settings.updateUrl);
  updateTray();
  return { ok: hotkeyFailures.length === 0, errors: [...hotkeyFailures] };
}

async function askForMicrophone() {
  if (process.platform !== "darwin") return;
  try {
    if (systemPreferences.getMediaAccessStatus("microphone") !== "granted") await systemPreferences.askForMediaAccess("microphone");
  } catch (e) {
    log("warn", "microphone access request failed", e);
  }
}

function setPermissions() {
  const allowed = new Set(["media", "notifications", "clipboard-sanitized-write", "fullscreen", "speaker-selection", "display-capture"]);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) => {
    const url = details.requestingUrl ?? "";
    if (!isServerOrigin(url, settings.serverUrl) || !allowed.has(permission)) return cb(false);
    // Microphone only; the console never needs the camera. The screen has its own question below.
    if (permission === "media") {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      return cb(types.every((t) => t === "audio"));
    }
    cb(true);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => isServerOrigin(origin, settings.serverUrl) && allowed.has(permission));
  // Screen recording of calls (docs/adr/0169): whole screens only, never without the person's yes in this app.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    void chooseScreen(mayAskForScreen(request, settings.serverUrl))
      .catch((e) => { log("warn", "screen sharing failed", e); return null; })
      .then((source) => callback(source ? { video: source } : null));
  });
}

async function chooseScreen(allowed: boolean) {
  if (!allowed || !mainWin) return null;
  // On Wayland the desktop shows its own question here; on macOS the first time needs a yes in System Settings.
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
  if (!sources.length || !mainWin) return null;
  const { buttons, ...text } = shareQuestion(sources, hostnameOf(settings.serverUrl ?? ""));
  const { response } = await dialog.showMessageBox(mainWin, { type: "question", title: "ZenConnect", ...text, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true });
  return sources[response] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

function quit() {
  quitting = true;
  app.quit();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    const n = findDialArg(argv);
    if (n) requestDial(n);
    else showMain();
  });
  // macOS delivers links through open-url, possibly before the app is ready.
  let earlyDial: string | null = findDialArg(process.argv);
  app.on("open-url", (e, url) => {
    e.preventDefault();
    const n = parseDialUri(url);
    if (!n) return;
    if (app.isReady() && settings.serverUrl) requestDial(n);
    else earlyDial = n;
  });

  app.on("before-quit", () => (quitting = true));
  app.on("will-quit", () => globalShortcut.unregisterAll());
  app.on("window-all-closed", () => {
    // Stay in the tray; quitting is explicit.
  });
  app.on("activate", () => showMain());

  void app.whenReady().then(async () => {
    initLog(join(app.getPath("userData"), "logs"));
    loadSettings();
    log("info", `ZenConnect ${app.getVersion()} starting (Electron ${process.versions.electron}, ${process.platform})`);
    installTrust();
    setPermissions();
    registerUiHandlers();
    buildAppMenu();
    updateTray();
    registerHotkeys();
    registerLinkHandlers(settings.registerLinks);
    setOpenAtLogin(settings.openAtLogin);
    onUpdateStatus((s) => {
      updateTray();
      if (s.state === "ready") notify("Update ready", `ZenConnect ${s.version} installs when you quit, or pick Restart to update in the tray menu.`, openSettings);
    });
    startUpdater(settings.updateUrl);

    if (!settings.serverUrl) openSetup();
    else {
      createMain(launchedAtLogin() || settings.startHidden);
      void askForMicrophone();
    }
    if (earlyDial) requestDial(earlyDial);
    earlyDial = null;

    if (TEST) {
      (globalThis as Record<string, unknown>).__zc = {
        get phone() { return phone; },
        get signedIn() { return signedIn; },
        get tray() { return lastTray; },
        get badge() { return lastBadge; },
        get ringOpen() { return !!ringWin && !ringWin.isDestroyed() && ringWin.isVisible(); },
        get settings() { return settings; },
        log: testLog,
        hotkeysRegistered: () => HOTKEY_ACTIONS.map((a) => [a, settings.hotkeys[a], globalShortcut.isRegistered(settings.hotkeys[a])]),
        hotkey: (a: HotkeyAction) => runHotkey(a),
        dial: (n: string) => requestDial(n),
        minimize: () => mainWin?.minimize(),
        hide: () => mainWin?.hide(),
        showMain,
        openSettings,
        applySettings,
      };
    }
  });
}

