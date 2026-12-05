// Service worker: sign-in, the offscreen phone's lifecycle, notifications, badge, context menu,
// keyboard shortcuts and click-to-call. It holds no call state of its own: the phone lives in the
// offscreen document (see offscreen.ts), and Chrome may stop this worker whenever it is idle.
import { Api, ApiError } from "../core/api";
import { formatNumber, micProblem, normalizeNumber, normalizeServer, normalizeTenant, sipSocketUrl } from "../core/sip-utils";
import type { AgentProfile, Auth, Credentials, BackgroundState, CallLogEntry, Msg, PhoneCommand, PhoneState, Reply, Settings } from "../core/types";
import { DEFAULT_SETTINGS, IDLE_PHONE } from "../core/types";

const OFFSCREEN = "offscreen.html";
const CONTENT_ID = "zc-click-to-call";
const ICON = "icons/icon-128.png";

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

async function getAuth(): Promise<Auth | null> {
  return ((await chrome.storage.local.get("auth")).auth as Auth | undefined) ?? null;
}
async function getSettings(): Promise<Settings> {
  return { ...DEFAULT_SETTINGS, ...((await chrome.storage.local.get("settings")).settings as Partial<Settings> | undefined) };
}
async function getPhone(): Promise<PhoneState> {
  return ((await chrome.storage.session.get("phone")).phone as PhoneState | undefined) ?? { ...IDLE_PHONE };
}
async function setPhone(p: PhoneState) {
  await chrome.storage.session.set({ phone: p });
}
/** Recent calls are kept per tenant and extension, like the console's browser phone. */
export function logKey(a: Pick<Auth, "user"> | null): string | null {
  return a?.user.tenant_id && a.user.extension ? `calls:${a.user.tenant_id}:${a.user.extension}` : null;
}

const api = async () => {
  const a = await getAuth();
  if (!a) throw new ApiError(401, "signed_out", "Sign in first");
  return { a, api: new Api(a.server, a.token) };
};

// ---------------------------------------------------------------------------------------------
// Offscreen phone
// ---------------------------------------------------------------------------------------------

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  return contexts.length > 0;
}

let creating: Promise<void> | null = null;
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN,
      reasons: [chrome.offscreen.Reason.WEB_RTC, chrome.offscreen.Reason.USER_MEDIA],
      justification: "Keeps the ZenConnect phone registered and plays call audio while the popup is closed.",
    })
    .catch((e: unknown) => {
      if (!String(e).includes("single offscreen")) throw e;
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

async function closeOffscreen() {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => {});
}

async function toOffscreen<T = PhoneState>(m: Msg): Promise<T> {
  const r = (await chrome.runtime.sendMessage(m)) as Reply<T> | undefined;
  if (!r) throw new Error("The phone is not running");
  if (!r.ok) throw new Error(r.error);
  return r.data as T;
}

/** Phone problems that happen before the offscreen phone runs (no extension, server refused). */
async function phoneProblem(error: string) {
  const p: PhoneState = { ...IDLE_PHONE, status: "failed", error };
  await setPhone(p);
  chrome.runtime.sendMessage({ to: "ui", type: "phone-state", state: p } satisfies Msg).catch(() => {});
  await updateBadge();
}

let starting: Promise<void> | null = null;
/** Fetches the SIP login for the user's own extension and (re)starts the offscreen phone. */
function startPhone(): Promise<void> {
  starting ??= (async () => {
    const a = await getAuth();
    if (!a) return;
    if (!a.user.tenant_id) return phoneProblem("Platform admin accounts have no phone. Sign in with a tenant user.");
    if (!a.user.extension) return phoneProblem("Your account has no extension. Ask an admin to link one in Users.");
    let login;
    try {
      login = await new Api(a.server, a.token).sipLogin(a.user.tenant_id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return signedOutByServer();
      return phoneProblem(e instanceof Error ? e.message : "Could not load your phone login");
    }
    await ensureOffscreen();
    await toOffscreen({ to: "offscreen", type: "start", login, socket: sipSocketUrl(a.server, login.wss_url), settings: await getSettings() });
  })().finally(() => {
    starting = null;
  });
  return starting;
}

/** Restarts the phone if it should run and the offscreen document is gone (browser restart, crash). */
async function keepPhoneAlive() {
  const a = await getAuth();
  if (!a?.user.extension) return;
  if (!(await hasOffscreen())) await startPhone();
}

// ---------------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------------

function deviceName(): string {
  const ua = navigator.userAgent;
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "computer";
  return `Chrome on ${os}`;
}

async function signIn(serverInput: string, c: Credentials): Promise<BackgroundState> {
  const server = normalizeServer(serverInput);
  if (!server) throw new Error("Enter the server address, for example pbx.example.com:9443");
  const creds: Credentials = "email" in c ? { email: c.email.trim(), password: c.password } : { tenant: normalizeTenant(c.tenant), extension: c.extension.trim(), password: c.password };
  const t = await new Api(server, null).signIn(creds, deviceName());
  const auth: Auth = { server, token: t.access_token, user: t.user, tenants: t.tenants, signedInAt: Date.now() };
  // Remembered for the next sign-in form (never the password).
  const remember: Record<string, string> = "email" in creds
    ? { lastMethod: "email", lastEmail: creds.email }
    : { lastMethod: "extension", lastTenant: creds.tenant, lastExtension: creds.extension };
  await chrome.storage.local.set({ auth, lastServer: server, ...remember });
  await setPhone({ ...IDLE_PHONE });
  await startPhone().catch(() => {});
  await syncContentScript();
  return state();
}

async function clearSession() {
  await chrome.storage.local.remove("auth");
  await toOffscreen({ to: "offscreen", type: "stop" }).catch(() => {});
  await closeOffscreen();
  await setPhone({ ...IDLE_PHONE });
  await chrome.notifications.getAll().then((all) => Object.keys(all).forEach((id) => chrome.notifications.clear(id)));
  await updateBadge();
  chrome.runtime.sendMessage({ to: "ui", type: "phone-state", state: { ...IDLE_PHONE } } satisfies Msg).catch(() => {});
}

async function signOut() {
  const a = await getAuth();
  if (a) await new Api(a.server, a.token).signOut().catch(() => {});
  await clearSession();
}

/** The server no longer accepts the token (expired, revoked, user disabled). */
async function signedOutByServer() {
  await clearSession();
  chrome.notifications.create("signed-out", {
    type: "basic",
    iconUrl: ICON,
    title: "Signed out of ZenConnect",
    message: "Your session ended. Open ZenConnect from the toolbar to sign in again.",
    priority: 1,
  });
}

/** Checks the token and refreshes the user (extension or roles may have changed). */
async function refreshUser() {
  const a = await getAuth();
  if (!a) return;
  try {
    const me = await new Api(a.server, a.token).me();
    const changed = me.user.extension !== a.user.extension || me.user.tenant_id !== a.user.tenant_id;
    await chrome.storage.local.set({ auth: { ...a, user: me.user, tenants: me.tenants } });
    if (changed) await startPhone();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) await signedOutByServer();
  }
}

async function state(): Promise<BackgroundState> {
  const a = await getAuth();
  let auth: BackgroundState["auth"] = null;
  if (a) {
    const { token: _t, ...rest } = a;
    auth = rest;
  }
  return { auth, phone: await getPhone(), settings: await getSettings() };
}

// ---------------------------------------------------------------------------------------------
// Calls: notifications, badge, log
// ---------------------------------------------------------------------------------------------

const callNote = (id: string) => `call:${id}`;

async function onPhoneState(p: PhoneState) {
  const before = await getPhone();
  await setPhone(p);
  const s = await getSettings();
  const ringing = p.call?.direction === "incoming" && p.call.state === "ringing" ? p.call : null;
  const wasRinging = before.call?.direction === "incoming" && before.call.state === "ringing" ? before.call : null;
  if (ringing && ringing.id !== wasRinging?.id && s.notifications) {
    chrome.notifications.create(callNote(ringing.id), {
      type: "basic",
      iconUrl: ICON,
      title: "Incoming call",
      message: ringing.peerName ? `${ringing.peerName} · ${formatNumber(ringing.peer)}` : formatNumber(ringing.peer),
      contextMessage: "ZenConnect",
      buttons: [{ title: "Answer" }, { title: "Decline" }],
      requireInteraction: true,
      priority: 2,
      silent: true,
    });
  }
  if (wasRinging && ringing?.id !== wasRinging.id) chrome.notifications.clear(callNote(wasRinging.id));
  await updateBadge();
}

async function onCallEnded(e: CallLogEntry) {
  const a = await getAuth();
  const key = logKey(a);
  if (!key) return;
  const log = ((await chrome.storage.local.get(key))[key] as CallLogEntry[] | undefined) ?? [];
  await chrome.storage.local.set({ [key]: [e, ...log.filter((x) => x.id !== e.id)].slice(0, 100) });
  if (e.result === "missed" && (await getSettings()).notifications) {
    chrome.notifications.create(`missed:${e.id}`, {
      type: "basic",
      iconUrl: ICON,
      title: "Missed call",
      message: e.peerName ? `${e.peerName} · ${formatNumber(e.peer)}` : formatNumber(e.peer),
      contextMessage: e.reason ?? "ZenConnect",
      buttons: [{ title: "Call back" }],
      priority: 1,
    });
  }
  // The microphone could not open: say why (no device, blocked, busy), with the way to check it.
  if (e.micIssue) {
    chrome.notifications.create(`mic:${e.id}`, {
      type: "basic",
      iconUrl: ICON,
      title: e.micIssue === "missing" ? "No microphone" : e.micIssue === "blocked" ? "Microphone blocked" : "Microphone unavailable",
      message: `${e.direction === "outgoing" ? `Call to ${formatNumber(e.peer)} not placed.` : `Call from ${formatNumber(e.peer)} not answered.`} ${e.reason ?? ""}`,
      buttons: [{ title: e.micIssue === "blocked" ? "Allow microphone" : "Check microphone" }],
      priority: 2,
    });
  }
  await updateBadge();
}

export async function missedCount(): Promise<number> {
  const key = logKey(await getAuth());
  if (!key) return 0;
  const got = await chrome.storage.local.get([key, `${key}:seen`]);
  const seen = (got[`${key}:seen`] as number | undefined) ?? 0;
  return ((got[key] as CallLogEntry[] | undefined) ?? []).filter((e) => e.result === "missed" && e.at > seen).length;
}

async function updateBadge() {
  const [a, p] = await Promise.all([getAuth(), getPhone()]);
  let text = "";
  let color = "#64748b";
  let title = "ZenConnect";
  if (!a) title = "ZenConnect: signed out";
  else if (p.call?.state === "ringing") {
    text = "RING";
    color = "#dc2626";
    title = `ZenConnect: incoming call from ${p.call.peerName ?? p.call.peer}`;
  } else if (p.call) {
    text = "●";
    color = "#16a34a";
    title = `ZenConnect: in a call with ${p.call.peerName ?? p.call.peer}`;
  } else if (a.user.extension && p.micIssue) {
    text = "!";
    color = "#d97706";
    title = `ZenConnect: ${micProblem(p.micIssue)}`;
  } else if (a.user.extension && p.status !== "ready") {
    text = "!";
    color = "#d97706";
    title = `ZenConnect: ${p.error ?? "phone connecting"}`;
  } else {
    const n = await missedCount();
    if (n > 0) {
      text = n > 99 ? "99+" : String(n);
      color = "#dc2626";
      title = `ZenConnect: ${n} missed call${n === 1 ? "" : "s"}`;
    } else title = `ZenConnect: extension ${a.user.extension ?? "none"} ready`;
  }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({ title });
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

async function command(c: PhoneCommand): Promise<PhoneState> {
  if (!(await getAuth())) throw new Error("Sign in to ZenConnect first");
  if (!(await hasOffscreen())) await startPhone();
  return toOffscreen({ to: "offscreen", type: "command", command: c });
}

async function dialFrom(number: string, source: "popup" | "page" | "menu"): Promise<PhoneState> {
  const n = normalizeNumber(number);
  const fail = (message: string) => {
    if (source !== "popup") chrome.notifications.create(`dial-failed:${Date.now()}`, { type: "basic", iconUrl: ICON, title: "Call not started", message, priority: 1 });
    return new Error(message);
  };
  if (!n) throw fail(`"${number.slice(0, 40)}" is not a phone number`);
  if (!(await getAuth())) throw fail("Sign in to ZenConnect from the toolbar to call.");
  try {
    return await command({ cmd: "dial", target: n });
  } catch (e) {
    throw fail(e instanceof Error ? e.message : String(e));
  }
}

/** The call-center profile; not eligible for accounts outside a company. */
async function agentProfile(): Promise<AgentProfile> {
  const { a, api: c } = await api();
  if (!a.user.tenant_id) return { eligible: false, reason: "no_tenant" };
  return c.agentProfile(a.user.tenant_id);
}

// ---------------------------------------------------------------------------------------------
// Click-to-call on web pages (optional <all_urls> permission)
// ---------------------------------------------------------------------------------------------

async function syncContentScript() {
  const [s, granted] = await Promise.all([getSettings(), chrome.permissions.contains({ origins: ["<all_urls>"] })]);
  const want = s.clickToCall && granted;
  const have = (await chrome.scripting.getRegisteredContentScripts({ ids: [CONTENT_ID] })).length > 0;
  if (want && !have) {
    await chrome.scripting.registerContentScripts([
      { id: CONTENT_ID, js: ["content.js"], css: ["content.css"], matches: ["<all_urls>"], runAt: "document_idle", allFrames: false, persistAcrossSessions: true },
    ]);
  } else if (!want && have) {
    await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_ID] });
  }
}

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "zc-call-selection", title: "Call “%s” with ZenConnect", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "zc-call-link", title: "Call with ZenConnect", contexts: ["link"], targetUrlPatterns: ["tel:*", "callto:*", "sip:*"] });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupMenus();
  chrome.alarms.create("keepalive", { periodInMinutes: 1 });
  chrome.alarms.create("refresh-user", { periodInMinutes: 15 });
  syncContentScript().catch(() => {});
  keepPhoneAlive().catch(() => {});
  updateBadge().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  keepPhoneAlive().catch(() => {});
  refreshUser().catch(() => {});
  updateBadge().catch(() => {});
});

chrome.alarms.onAlarm.addListener((al) => {
  if (al.name === "keepalive") keepPhoneAlive().catch(() => {});
  if (al.name === "refresh-user") refreshUser().catch(() => {});
});

chrome.contextMenus.onClicked.addListener((info) => {
  const text = info.menuItemId === "zc-call-link" ? info.linkUrl : info.selectionText;
  if (text) dialFrom(text, "menu").catch(() => {});
});

function onNotificationButton(id: string, button: number) {
  if (id.startsWith("call:")) {
    command({ cmd: button === 0 ? "answer" : "decline" }).catch(() => {});
    chrome.notifications.clear(id);
  } else if (id.startsWith("mic:")) {
    chrome.notifications.clear(id);
    chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") }).catch(() => {});
  } else if (id.startsWith("missed:")) {
    chrome.notifications.clear(id);
    getAuth().then(async (a) => {
      const key = logKey(a);
      if (!key) return;
      const log = ((await chrome.storage.local.get(key))[key] as CallLogEntry[] | undefined) ?? [];
      const e = log.find((x) => `missed:${x.id}` === id);
      if (e) await dialFrom(e.peer, "menu");
    }).catch(() => {});
  }
}
chrome.notifications.onButtonClicked.addListener(onNotificationButton);
// Notification buttons cannot be clicked by test automation; the end-to-end test calls this.
(globalThis as Record<string, unknown>).__zcNotificationButton = onNotificationButton;

chrome.notifications.onClicked.addListener((id) => {
  if (id.startsWith("call:") || id.startsWith("missed:")) chrome.action.openPopup?.().catch(() => {});
  if (id.startsWith("mic:")) chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") }).catch(() => {});
});

chrome.commands.onCommand.addListener((name) => {
  getPhone().then((p) => {
    if (name === "answer-call" && p.call?.state === "ringing") return command({ cmd: "answer" });
    if (name === "hang-up" && p.call) return command({ cmd: p.call.state === "ringing" ? "decline" : "hangup" });
    if (name === "toggle-mute" && p.call?.state === "talking") return command({ cmd: "mute" });
    return undefined;
  }).catch(() => {});
});

chrome.permissions.onAdded.addListener(() => syncContentScript().catch(() => {}));
chrome.permissions.onRemoved.addListener(() => syncContentScript().catch(() => {}));

type Handler = (m: Msg, sender: chrome.runtime.MessageSender) => Promise<unknown>;
const handlers: Partial<Record<string, Handler>> = {
  "phone-state": async (m) => onPhoneState((m as Extract<Msg, { type: "phone-state" }>).state),
  "call-ended": async (m) => onCallEnded((m as Extract<Msg, { type: "call-ended" }>).entry),
  "offscreen-ready": async () => undefined,
  "sign-in": async (m) => {
    const x = m as Extract<Msg, { type: "sign-in" }>;
    return signIn(x.server, x.credentials);
  },
  "sign-out": async () => signOut(),
  "get-state": async () => state(),
  command: async (m) => command((m as Extract<Msg, { type: "command" }>).command),
  dial: async (m) => {
    const x = m as Extract<Msg, { type: "dial" }>;
    return dialFrom(x.number, x.source);
  },
  "set-agent-state": async (m) => {
    const { a, api: c } = await api();
    if (!a.user.tenant_id) throw new Error("Your account belongs to no company.");
    const x = m as Extract<Msg, { type: "set-agent-state" }>;
    const r = await c.setAcdState(a.user.tenant_id, x.state, x.reason);
    return { ...(await agentProfile()), pending: r.pending };
  },
  "get-agent": async () => agentProfile(),
  directory: async (m) => {
    const { a, api: c } = await api();
    if (!a.user.tenant_id) return { items: [], truncated: false };
    return c.directory(a.user.tenant_id, (m as Extract<Msg, { type: "directory" }>).q);
  },
  voicemail: async () => {
    const { a, api: c } = await api();
    if (!a.user.tenant_id || !a.user.extension) throw new ApiError(409, "no_extension", "Your account has no extension, so it has no voicemail.");
    const box = await c.voicemail(a.user.tenant_id);
    await chrome.storage.session.set({ voicemailNew: box.new });
    await updateBadge();
    return box;
  },
  "voicemail-action": async (m) => {
    const { a, api: c } = await api();
    const x = m as Extract<Msg, { type: "voicemail-action" }>;
    await c.voicemailAction(a.user.tenant_id!, x.id, x.action);
    return undefined;
  },
  "voicemail-audio": async (m) => {
    const { a, api: c } = await api();
    const r = await c.voicemailAudio(a.user.tenant_id!, (m as Extract<Msg, { type: "voicemail-audio" }>).id);
    // Messages are small (8 kHz WAV, about 1 MB a minute); sent to the popup as base64.
    const u8 = new Uint8Array(r.bytes);
    let bin = "";
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return { type: r.type, base64: btoa(bin) };
  },
  settings: async (m) => {
    const next = { ...(await getSettings()), ...(m as Extract<Msg, { type: "settings" }>).settings };
    await chrome.storage.local.set({ settings: next });
    await syncContentScript();
    if (await hasOffscreen()) await toOffscreen({ to: "offscreen", type: "settings", settings: next }).catch(() => {});
    return next;
  },
  "missed-seen": async () => {
    const key = logKey(await getAuth());
    if (key) await chrome.storage.local.set({ [`${key}:seen`]: Date.now() });
    await updateBadge();
  },
  "clear-log": async () => {
    const key = logKey(await getAuth());
    if (key) await chrome.storage.local.set({ [key]: [] });
    await updateBadge();
  },
  reconnect: async () => {
    await refreshUser();
    await startPhone();
    return state();
  },
};

/** Web pages' content scripts may only ask to dial; everything else is for extension pages. */
const FROM_PAGES = new Set(["dial"]);

chrome.runtime.onMessage.addListener((m: Msg, sender, reply: (r: Reply) => void) => {
  if (m?.to !== "background" || sender.id !== chrome.runtime.id) return false;
  if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL("")) && !FROM_PAGES.has(m.type)) return false;
  const h = handlers[m.type];
  if (!h) return false;
  h(m, sender).then(
    (data) => reply({ ok: true, data }),
    async (e: unknown) => {
      if (e instanceof ApiError && e.status === 401 && m.type !== "sign-in") await signedOutByServer();
      reply({ ok: false, error: e instanceof Error ? e.message : String(e), code: e instanceof ApiError ? e.code : undefined });
    },
  );
  return true;
});

// A fresh worker (after Chrome stopped an idle one) checks that the phone still runs.
keepPhoneAlive().catch(() => {});
