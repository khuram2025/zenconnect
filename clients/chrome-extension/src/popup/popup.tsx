import { StrictMode, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { duration, formatNumber, initialsOf, isTestDevice, micProblem, normalizeServer, normalizeTenant } from "../core/sip-utils";
import type { AcdState, AgentProfile, AwayReason, BackgroundState, CallLogEntry, Credentials, DirectoryEntry, DirectoryResult, Msg, PhoneCommand, PhoneState, Reply, SettableState, Settings, VoicemailBox, VoicemailMessage } from "../core/types";
import { AWAY_REASONS, IDLE_PHONE } from "../core/types";
import * as I from "./icons";

// ---------------------------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------------------------

/** An error from the worker, with the server's problem code when there was one. */
class SendError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
  }
}

async function send<T>(m: Msg): Promise<T> {
  const r = (await chrome.runtime.sendMessage(m)) as Reply<T> | undefined;
  if (!r) throw new SendError("ZenConnect is starting. Try again.");
  if (!r.ok) throw new SendError(r.error, r.code);
  return r.data as T;
}
const command = (c: PhoneCommand) => send<PhoneState>({ to: "background", type: "command", command: c });
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown) => (e instanceof SendError ? e.code : undefined);

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const cls = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(" ");

/** Arrow-key handling for a row of buttons with one tab stop (tabs, radio groups). */
function rovingKey<T>(e: KeyboardEvent, items: T[], current: number, go: (item: T, index: number) => void) {
  let n = -1;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") n = (current + 1) % items.length;
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") n = (current - 1 + items.length) % items.length;
  else if (e.key === "Home") n = 0;
  else if (e.key === "End") n = items.length - 1;
  if (n < 0) return;
  e.preventDefault();
  go(items[n]!, n);
}

// ---------------------------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------------------------

function App() {
  const [st, setSt] = useState<BackgroundState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(() => {
    send<BackgroundState>({ to: "background", type: "get-state" }).then(setSt, (e: Error) => setLoadError(e.message));
  }, []);

  useEffect(() => {
    reload();
    const onMsg = (m: Msg) => {
      if (m?.to === "ui" && m.type === "phone-state") setSt((s) => (s ? { ...s, phone: m.state } : s));
    };
    const onStore = (ch: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && ("auth" in ch || "settings" in ch)) reload();
      if (area === "session" && ch.phone) setSt((s) => (s ? { ...s, phone: (ch.phone!.newValue as PhoneState) ?? IDLE_PHONE } : s));
    };
    chrome.runtime.onMessage.addListener(onMsg);
    chrome.storage.onChanged.addListener(onStore);
    return () => {
      chrome.runtime.onMessage.removeListener(onMsg);
      chrome.storage.onChanged.removeListener(onStore);
    };
  }, [reload]);

  if (!st) return <div className="center muted" role="status">{loadError ?? "Loading…"}</div>;
  if (!st.auth) return <SignIn onDone={setSt} />;
  return <Main st={st} setSt={setSt} />;
}

// ---------------------------------------------------------------------------------------------
// Sign in: e-mail, or company plus extension. Always the ZenConnect (web) password.
// ---------------------------------------------------------------------------------------------

type Method = "email" | "extension";
const METHODS: Array<{ id: Method; label: string }> = [
  { id: "email", label: "E-mail" },
  { id: "extension", label: "Extension" },
];

function SignIn({ onDone }: { onDone: (s: BackgroundState) => void }) {
  const [server, setServer] = useState("");
  const [method, setMethod] = useState<Method>("email");
  const [email, setEmail] = useState("");
  const [tenant, setTenant] = useState("");
  const [extension, setExtension] = useState("");
  const [password, setPassword] = useState("");
  const [clickToCall, setClickToCall] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const methodRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    chrome.storage.local.get(["lastServer", "lastEmail", "lastMethod", "lastTenant", "lastExtension"]).then((v) => {
      if (typeof v.lastServer === "string") setServer(v.lastServer.replace(/^https:\/\//, ""));
      if (typeof v.lastEmail === "string") setEmail(v.lastEmail);
      if (v.lastMethod === "extension" || v.lastMethod === "email") setMethod(v.lastMethod);
      if (typeof v.lastTenant === "string") setTenant(v.lastTenant);
      if (typeof v.lastExtension === "string") setExtension(v.lastExtension);
    });
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const origin = normalizeServer(server);
    if (!origin) return setError("Enter the server address, for example pbx.example.com:9443");
    let credentials: Credentials;
    if (method === "email") credentials = { email: email.trim(), password };
    else {
      if (!normalizeTenant(tenant)) return setError("Enter your company, for example acme or acme.example.com");
      if (!/^[0-9]{3,6}$/.test(extension.trim())) return setError("An extension is 3 to 6 digits, for example 1001");
      credentials = { tenant: normalizeTenant(tenant), extension: extension.trim(), password };
    }
    setBusy(true);
    try {
      // Chrome asks once to let ZenConnect talk to this server (and, for click-to-call, read pages).
      const origins = [`${origin}/*`, ...(clickToCall ? ["<all_urls>"] : [])];
      // (permissions.request must be the first await: Chrome only shows it during the click.)
      const granted = await chrome.permissions.request({ origins });
      if (!granted) {
        throw new Error(clickToCall ? "Chrome did not allow access. Allow it, or untick click-to-call and try again." : "ZenConnect needs permission to reach your server.");
      }
      await send({ to: "background", type: "settings", settings: { clickToCall } });
      onDone(await send<BackgroundState>({ to: "background", type: "sign-in", server: origin, credentials }));
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const current = METHODS.findIndex((m) => m.id === method);
  return (
    <form className="signin" onSubmit={submit} aria-label="Sign in">
      <div className="brand">
        <Logo />
        <div>
          <h1>ZenConnect</h1>
          <p className="muted">Sign in with your ZenConnect account</p>
        </div>
      </div>
      <label>
        <span>Server</span>
        <input name="server" value={server} onChange={(e) => setServer(e.target.value)} placeholder="pbx.example.com:9443" autoComplete="url" required spellCheck={false} />
      </label>
      <div className="seg-switch" role="radiogroup" aria-label="Sign in with">
        {METHODS.map((m, i) => (
          <button
            key={m.id}
            ref={(el) => { methodRefs.current[i] = el; }}
            type="button"
            role="radio"
            aria-checked={method === m.id}
            tabIndex={method === m.id ? 0 : -1}
            className={cls(method === m.id && "on")}
            data-testid={`login-${m.id}`}
            onClick={() => setMethod(m.id)}
            onKeyDown={(e) => rovingKey(e, METHODS, current, (x, n) => { setMethod(x.id); methodRefs.current[n]?.focus(); })}
          >
            {m.label}
          </button>
        ))}
      </div>
      {method === "email" ? (
        <label>
          <span>E-mail</span>
          <input name="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        </label>
      ) : (
        <div className="two">
          <label>
            <span>Company</span>
            <input name="tenant" value={tenant} onChange={(e) => setTenant(e.target.value)} placeholder="acme" autoComplete="organization" required spellCheck={false} aria-describedby="tenant-help" />
          </label>
          <label className="narrow">
            <span>Extension</span>
            <input name="extension" value={extension} onChange={(e) => setExtension(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="1001" inputMode="numeric" autoComplete="username" required />
          </label>
        </div>
      )}
      {method === "extension" && <p className="fine muted" id="tenant-help">Your company's short name or its SIP domain, as your administrator gave it.</p>}
      <label>
        <span>Password</span>
        <input name="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
      </label>
      <label className="check">
        <input type="checkbox" checked={clickToCall} onChange={(e) => setClickToCall(e.target.checked)} />
        <span>Click-to-call phone numbers on web pages</span>
      </label>
      {error && <div className="alert" role="alert">{error}</div>}
      <button className="btn primary block" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      <p className="fine muted">Your administrator gives you the server address. Use your ZenConnect password, not your phone's SIP password.</p>
    </form>
  );
}

function Logo() {
  return (
    <svg width="34" height="34" viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="16" fill="#4f46e5" />
      <path d="M18 20h28L22 44h24" stroke="#fff" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------
// Call-center profile (shared by the header and the Queue tab)
// ---------------------------------------------------------------------------------------------

interface AgentApi {
  profile: AgentProfile | undefined; // undefined while loading
  error: string | null;
  reload: () => void;
  set: (s: SettableState, reason?: AwayReason) => Promise<void>;
}

function useAgentProfile(enabled: boolean, callState: string | undefined): AgentApi {
  const [profile, setProfile] = useState<AgentProfile | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    send<AgentProfile>({ to: "background", type: "get-agent" }).then(
      (p) => { setProfile(p); setError(null); },
      (e) => setError(errText(e)),
    );
  }, []);
  useEffect(() => {
    if (!enabled) return;
    reload();
    const t = setInterval(reload, 10_000);
    return () => clearInterval(t);
  }, [enabled, reload, callState]);
  const set = useCallback(async (s: SettableState, reason?: AwayReason) => {
    setProfile(await send<AgentProfile>({ to: "background", type: "set-agent-state", state: s, reason }));
    setError(null);
  }, []);
  return { profile, error, reload, set };
}

const STATE_LABEL: Record<AcdState, string> = { available: "Available", reserved: "Reserved", on_call: "On a call", wrap_up: "Wrap-up", away: "Away", logged_out: "Logged out" };
const REASON_LABEL: Record<AwayReason, string> = { break: "Break", lunch: "Lunch", meeting: "Meeting", training: "Training", outbound: "Outbound calls", other: "Other" };
const reasonText = (r: string | null | undefined) => (r ? (REASON_LABEL as Record<string, string>)[r] ?? r : null);

// ---------------------------------------------------------------------------------------------
// Signed in
// ---------------------------------------------------------------------------------------------

type Tab = "keypad" | "people" | "voicemail" | "recent" | "queue" | "settings";

function Main({ st, setSt }: { st: BackgroundState; setSt: (s: BackgroundState) => void }) {
  const auth = st.auth!;
  const phone = st.phone;
  const [tab, setTab] = useState<Tab>("keypad");
  // Focus moves into a panel when it opens by pointer (or on popup open), not while arrowing along the tabs.
  const [focusPanel, setFocusPanel] = useState(true);
  const [log, setLog] = useState<CallLogEntry[]>([]);
  const [seen, setSeen] = useState(0);
  const [vmNew, setVmNew] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const tid = auth.user.tenant_id;
  const ext = auth.user.extension;
  const key = tid && ext ? `calls:${tid}:${ext}` : null;
  const agent = useAgentProfile(!!tid, phone.call?.state);
  const eligible = !!agent.profile?.eligible;

  useEffect(() => {
    if (!key) return;
    const load = () => chrome.storage.local.get([key, `${key}:seen`]).then((v) => {
      setLog((v[key] as CallLogEntry[] | undefined) ?? []);
      setSeen((v[`${key}:seen`] as number | undefined) ?? 0);
    });
    load();
    const on = (ch: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && (key in ch || `${key}:seen` in ch)) load();
      if (area === "session" && ch.voicemailNew) setVmNew((ch.voicemailNew.newValue as number | undefined) ?? 0);
    };
    chrome.storage.onChanged.addListener(on);
    return () => chrome.storage.onChanged.removeListener(on);
  }, [key]);

  // New-voicemail count for the tab badge (the worker stores it on every voicemail fetch).
  useEffect(() => {
    if (!tid || !ext) return;
    chrome.storage.session.get("voicemailNew").then((v) => setVmNew((v.voicemailNew as number | undefined) ?? 0));
    send({ to: "background", type: "voicemail" }).catch(() => {});
  }, [tid, ext]);

  const missed = log.filter((e) => e.result === "missed" && e.at > seen).length;

  useEffect(() => {
    if (tab === "recent" && missed > 0) send({ to: "background", type: "missed-seen" }).catch(() => {});
  }, [tab, missed]);

  const tabs = useMemo(() => {
    const t: Array<{ id: Tab; label: string; icon: ReactNode; badge?: number }> = [{ id: "keypad", label: "Keypad", icon: <I.Grid /> }];
    if (tid) t.push({ id: "people", label: "People", icon: <I.Users /> });
    if (tid && ext) t.push({ id: "voicemail", label: "Voicemail", icon: <I.Voicemail />, badge: vmNew });
    t.push({ id: "recent", label: "Recent", icon: <I.Clock />, badge: missed });
    if (eligible) t.push({ id: "queue", label: "Queue", icon: <I.Headset /> });
    t.push({ id: "settings", label: "Settings", icon: <I.Gear /> });
    return t;
  }, [tid, ext, vmNew, missed, eligible]);

  // A tab that went away (the user stopped being an agent) falls back to the keypad.
  useEffect(() => {
    if (!tabs.some((t) => t.id === tab)) setTab("keypad");
  }, [tabs, tab]);

  const flash = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(null), 3500);
  };
  const run = async (c: PhoneCommand) => {
    try {
      await command(c);
    } catch (e) {
      flash(errText(e));
    }
  };
  const dial = async (n: string) => {
    try {
      await send({ to: "background", type: "dial", number: n, source: "popup" });
    } catch (e) {
      flash(errText(e));
    }
  };
  const ready = phone.status === "ready";
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  const tabIndex = tabs.findIndex((t) => t.id === tab);

  return (
    <div className="main">
      <Header st={st} agent={agent} onError={flash} />
      <PhoneBanner phone={phone} hasExtension={!!ext} />
      {phone.call ? (
        <CallView phone={phone} run={run} onError={flash} />
      ) : (
        <>
          <nav className="tabs" role="tablist" aria-label="ZenConnect">
            {tabs.map((t) => (
              <button
                key={t.id}
                ref={(el) => { tabRefs.current[t.id] = el; }}
                role="tab"
                id={`tab-${t.id}`}
                aria-selected={tab === t.id}
                aria-controls="panel"
                tabIndex={tab === t.id ? 0 : -1}
                className={cls("tab", tab === t.id && "on")}
                onClick={(e) => { setFocusPanel(e.detail > 0); setTab(t.id); }}
                onKeyDown={(e) => rovingKey(e, tabs, tabIndex, (x) => { setFocusPanel(false); setTab(x.id); tabRefs.current[x.id]?.focus(); })}
                data-tab={t.id}
              >
                {t.icon}
                <span>{t.label}</span>
                {!!t.badge && <span className="badge" aria-label={t.id === "recent" ? `${t.badge} missed` : `${t.badge} new`}>{t.badge > 99 ? "99+" : t.badge}</span>}
              </button>
            ))}
          </nav>
          <div className="body" role="tabpanel" id="panel" aria-labelledby={`tab-${tab}`}>
            {tab === "keypad" && <Dialer ready={ready} onDial={dial} autoFocus={focusPanel} />}
            {tab === "people" && <PeopleView ready={ready} hasExtension={!!ext} onDial={dial} autoFocus={focusPanel} />}
            {tab === "voicemail" && <VoicemailView ready={ready} speakerId={st.settings.speakerId} onDial={dial} />}
            {tab === "recent" && <Recent log={log} seen={seen} onDial={dial} />}
            {tab === "queue" && <QueueView agent={agent} />}
            {tab === "settings" && <SettingsView st={st} onSignedOut={() => setSt({ ...st, auth: null, phone: IDLE_PHONE })} />}
          </div>
        </>
      )}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Header: who, extension, phone status, and (call-center members only) availability
// ---------------------------------------------------------------------------------------------

const HEADER_STATES: SettableState[] = ["available", "away", "logged_out"];

function Header({ st, agent, onError }: { st: BackgroundState; agent: AgentApi; onError: (m: string) => void }) {
  const auth = st.auth!;
  const phone = st.phone;
  const p = agent.profile;
  const a = p?.eligible ? p.agent : undefined;
  const current: AcdState = a?.state ?? "logged_out";

  const change = async (s: SettableState) => {
    try {
      await agent.set(s, s === "away" ? "break" : undefined);
    } catch (e) {
      onError(errText(e));
    }
  };

  const initials = initialsOf(auth.user.display_name);
  const dot = phone.status === "ready" ? "ok" : phone.status === "connecting" ? "wait" : phone.status === "failed" ? "bad" : "off";
  return (
    <header className="head">
      <div className="who">
        <div className="avatar" aria-hidden="true">{initials}<span className={cls("dot", dot)} /></div>
        <div className="who-text">
          <div className="name" title={auth.user.email}>{auth.user.display_name}</div>
          <div className="sub muted">
            {auth.user.extension ? <>Ext <b data-testid="extension">{auth.user.extension}</b> · </> : null}
            <span data-testid="phone-status">{phone.status === "ready" ? "Phone ready" : phone.status === "connecting" ? "Connecting…" : phone.status === "failed" ? "Phone offline" : "Phone off"}</span>
          </div>
        </div>
      </div>
      <div className="head-actions">
        {a && (
          <select
            className={cls("state", `st-${current}`)}
            aria-label="Queue availability"
            data-testid="agent-state"
            value={current}
            title={agent.error ?? (a.reason ? `Reason: ${reasonText(a.reason)}` : "Your availability for queue calls")}
            onChange={(e) => change(e.target.value as SettableState)}
          >
            {!HEADER_STATES.includes(current as SettableState) && <option value={current} disabled>{STATE_LABEL[current]}</option>}
            {HEADER_STATES.map((s) => (
              <option key={s} value={s}>{s === "available" && current === "wrap_up" ? "Available (finish wrap-up)" : STATE_LABEL[s]}</option>
            ))}
          </select>
        )}
        <button className="icon-btn" title="Open the ZenConnect console" aria-label="Open console" onClick={() => chrome.tabs.create({ url: auth.server })}><I.External /></button>
      </div>
    </header>
  );
}

/** Number of microphones Chrome can see (null until known). Re-checked when devices change. */
function useMicCount(): [number | null, () => void] {
  const [n, setN] = useState<number | null>(null);
  const check = useCallback(() => {
    navigator.mediaDevices?.enumerateDevices().then((d) => setN(d.filter((x) => x.kind === "audioinput").length)).catch(() => setN(null));
  }, []);
  useEffect(() => {
    check();
    navigator.mediaDevices?.addEventListener("devicechange", check);
    return () => navigator.mediaDevices?.removeEventListener("devicechange", check);
  }, [check]);
  return [n, check];
}

const openMicPage = () => chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") });

function PhoneBanner({ phone, hasExtension }: { phone: PhoneState; hasExtension: boolean }) {
  const [mics, recheck] = useMicCount();
  const dismissMic = () => command({ cmd: "dismiss-mic" }).catch(() => {});
  if (phone.status === "failed" || (!hasExtension && phone.error)) {
    return (
      <div className="banner bad" role="alert">
        <span>{phone.error ?? "The phone is offline."}</span>
        {hasExtension && <button className="link" onClick={() => send({ to: "background", type: "reconnect" }).catch(() => {})}>Reconnect</button>}
      </div>
    );
  }
  // The last call could not open the microphone: why, and what to do. Distinct for no device and blocked.
  if (hasExtension && phone.micIssue) {
    return (
      <div className="banner warn" role="alert" data-testid="mic-issue" data-issue={phone.micIssue}>
        <span>{micProblem(phone.micIssue)}</span>
        <span className="banner-actions">
          {phone.micIssue === "blocked"
            ? <button className="link" onClick={openMicPage}>Allow</button>
            : <button className="link" onClick={() => { recheck(); openMicPage(); }}>Check</button>}
          <button className="icon-btn" aria-label="Dismiss microphone warning" onClick={dismissMic}>×</button>
        </span>
      </div>
    );
  }
  // No input device at all (e.g. a Remote Desktop session without microphone redirection), before any call.
  if (hasExtension && mics === 0 && phone.status !== "off") {
    return (
      <div className="banner warn" role="status" data-testid="no-mic-banner">
        <span>{micProblem("missing")}</span>
        <button className="link" onClick={recheck}>Check again</button>
      </div>
    );
  }
  if (hasExtension && phone.mic !== "granted" && phone.status !== "off") {
    return (
      <div className="banner warn">
        <span>{phone.mic === "denied" ? "Microphone is blocked for ZenConnect. Allow it so callers can hear you." : "Allow the microphone so you can talk on calls."}</span>
        <button className="link" onClick={() => chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") })}>Allow</button>
      </div>
    );
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Keypad
// ---------------------------------------------------------------------------------------------

const KEYS: Array<[string, string]> = [["1", ""], ["2", "ABC"], ["3", "DEF"], ["4", "GHI"], ["5", "JKL"], ["6", "MNO"], ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"], ["*", ""], ["0", "+"], ["#", ""]];

function Keypad({ onKey }: { onKey: (k: string) => void }) {
  return (
    <div className="keypad">
      {KEYS.map(([k, sub]) => (
        <button key={k} type="button" className="key" onClick={() => onKey(k)} aria-label={k === "*" ? "star" : k === "#" ? "hash" : undefined} data-key={k}>
          {/* Digits take their name from what the key shows ("2 ABC"), so it contains the visible label (WCAG 2.5.3). */}
          <span className="digit">{k}</span>
          {sub && " "}
          <span className="letters">{sub}</span>
        </button>
      ))}
    </div>
  );
}

function Dialer({ ready, onDial, autoFocus }: { ready: boolean; onDial: (n: string) => void; autoFocus: boolean }) {
  const [n, setN] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const go = (e?: FormEvent) => {
    e?.preventDefault();
    if (n.trim()) onDial(n.trim());
  };
  return (
    <form className="dialer" onSubmit={go}>
      <div className="number">
        <input ref={input} aria-label="Number to call" data-testid="dial-input" value={n} onChange={(e) => setN(e.target.value.replace(/[^0-9+*#\s()-]/g, ""))} placeholder="Number or extension" inputMode="tel" />
        {n && <button type="button" className="icon-btn" aria-label="Delete" onClick={() => setN((x) => x.slice(0, -1))}><I.Delete /></button>}
      </div>
      <Keypad onKey={(k) => setN((x) => x + k)} />
      <button type="submit" className="btn call" disabled={!ready || !n.trim()} aria-label="Call" data-testid="call-button">
        <I.Phone /> Call
      </button>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------
// Shared states
// ---------------------------------------------------------------------------------------------

function Skeleton({ rows = 4, label }: { rows?: number; label: string }) {
  return (
    <div className="skeleton" role="status" aria-label={label} data-testid="loading">
      {Array.from({ length: rows }, (_, i) => <div key={i} className="sk-row"><span className="sk-dot" /><span className="sk-line" /></div>)}
    </div>
  );
}

function ErrorState({ text, onRetry, denied }: { text: string; onRetry?: () => void; denied?: boolean }) {
  return (
    <div className={cls("state-msg", denied ? "denied" : "bad")} role="alert" data-testid={denied ? "access-denied" : "load-error"}>
      <p>{denied ? "You do not have access to this." : "Could not load this."}</p>
      <p className="fine">{text}</p>
      {onRetry && !denied && <button className="btn" onClick={onRetry}>Try again</button>}
    </div>
  );
}

/** Up/Down moves between the rows' main buttons; Up from the first row goes back to `back`. */
function listKeys(e: KeyboardEvent<HTMLElement>, back?: HTMLElement | null) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-row]"));
  const i = rows.indexOf(document.activeElement as HTMLElement);
  e.preventDefault();
  if (e.key === "ArrowDown") rows[Math.min(i + 1, rows.length - 1)]?.focus();
  else if (i <= 0) back?.focus();
  else rows[i - 1]?.focus();
}

// ---------------------------------------------------------------------------------------------
// People: the company directory
// ---------------------------------------------------------------------------------------------

function PeopleView({ ready, hasExtension, onDial, autoFocus }: { ready: boolean; hasExtension: boolean; onDial: (n: string) => void; autoFocus: boolean }) {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<DirectoryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<{ text: string; denied: boolean } | null>(null);
  const seq = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const load = useCallback((query: string) => {
    const n = ++seq.current;
    setLoading(true);
    send<DirectoryResult>({ to: "background", type: "directory", q: query }).then(
      (r) => { if (n === seq.current) { setRes(r); setErr(null); } },
      (e) => { if (n === seq.current) setErr({ text: errText(e), denied: errCode(e) === "forbidden" }); },
    ).finally(() => { if (n === seq.current) setLoading(false); });
  }, []);

  useEffect(() => {
    const t = setTimeout(() => load(q), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, load]);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const items = res?.items ?? [];
  const canCall = (d: DirectoryEntry) => ready && !d.is_me;
  const callFirst = () => {
    const d = items.find(canCall);
    if (d) onDial(d.extension);
  };

  return (
    <div className="people">
      <div className="search">
        <input
          ref={input}
          type="search"
          aria-label="Search people by name or extension"
          placeholder="Search name or extension"
          data-testid="people-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); callFirst(); }
            if (e.key === "ArrowDown") { e.preventDefault(); list.current?.querySelector<HTMLElement>("[data-row]")?.focus(); }
          }}
        />
      </div>
      {!hasExtension && <p className="fine muted pad">Your account has no extension, so you cannot place calls from here.</p>}
      {err ? (
        <ErrorState text={err.text} denied={err.denied} onRetry={() => load(q)} />
      ) : loading && !res ? (
        <Skeleton label="Loading people" />
      ) : items.length === 0 ? (
        <div className="empty muted" data-testid="people-empty">{q.trim() ? `No one matches "${q.trim()}".` : "No one in your company has an extension yet."}</div>
      ) : (
        <ul className="calls people-list" ref={list} onKeyDown={(e) => listKeys(e, input.current)} aria-busy={loading} data-testid="people-list" aria-label="People">
          {items.map((d) => (
            <li key={d.extension} data-ext={d.extension}>
              <div className="mini-avatar" aria-hidden="true">{initialsOf(d.name)}</div>
              <div className="who-text">
                <div className="name">{d.name}{d.is_me && <span className="tag">You</span>}</div>
                <div className="sub muted">Ext {d.extension}{d.label ? ` · ${d.label}` : ""}</div>
              </div>
              {!d.is_me && (
                // aria-disabled, not disabled: rows stay reachable with the arrow keys while the phone is offline.
                <button
                  data-row
                  className="icon-btn call-back"
                  aria-disabled={!canCall(d)}
                  title={ready ? `Call ${d.name}` : "The phone is not ready"}
                  aria-label={`Call ${d.name}, extension ${d.extension}`}
                  onClick={() => canCall(d) && onDial(d.extension)}
                >
                  <I.Phone width={16} height={16} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {res?.truncated && <p className="fine muted pad">Showing the first {items.length}. Type to narrow the list.</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Voicemail: own mailbox only
// ---------------------------------------------------------------------------------------------

const VM_ERRORS: Record<string, string> = {
  voicemail_unavailable: "Voicemail is not reachable on the phone system right now. Try again later.",
  no_extension: "Your account has no extension, so it has no voicemail.",
};

function VoicemailView({ ready, speakerId, onDial }: { ready: boolean; speakerId: string | null; onDial: (n: string) => void }) {
  const [box, setBox] = useState<VoicemailBox | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<{ text: string; code?: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [audio, setAudio] = useState<{ id: string; url: string } | null>(null);
  const [audioErr, setAudioErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    send<VoicemailBox>({ to: "background", type: "voicemail" }).then(
      (b) => { setBox(b); setErr(null); },
      (e) => {
        // No mailbox yet means nobody left a message: an empty box, not an error.
        if (errCode(e) === "no_mailbox") { setBox({ extension: "", new: 0, total: 0, items: [] }); setErr(null); }
        else setErr({ text: errText(e), code: errCode(e) });
      },
    ).finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);
  useEffect(() => () => { if (audio) URL.revokeObjectURL(audio.url); }, [audio]);

  const patch = (id: string, f: (m: VoicemailMessage) => VoicemailMessage | null) =>
    setBox((b) => {
      if (!b) return b;
      const items = b.items.map((m) => (m.id === id ? f(m) : m)).filter((m): m is VoicemailMessage => !!m);
      return { ...b, items, total: items.length, new: items.filter((m) => !m.read_at).length };
    });

  const act = async (m: VoicemailMessage, action: "read" | "unread" | "delete") => {
    setBusy(m.id);
    try {
      await send({ to: "background", type: "voicemail-action", id: m.id, action });
      if (action === "delete") {
        patch(m.id, () => null);
        if (open === m.id) setOpen(null);
      } else patch(m.id, (x) => ({ ...x, read_at: action === "read" ? new Date().toISOString() : null }));
      chrome.storage.session.set({ voicemailNew: Math.max(0, (box?.new ?? 0) - (action === "read" && !m.read_at ? 1 : 0) + (action === "unread" && m.read_at ? 1 : 0) - (action === "delete" && !m.read_at ? 1 : 0)) });
    } catch (e) {
      setErr({ text: errText(e), code: errCode(e) });
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  };

  const play = async (m: VoicemailMessage) => {
    if (open === m.id) return setOpen(null);
    setOpen(m.id);
    setAudioErr(null);
    if (!m.audio) return setAudioErr("The recording for this message is missing.");
    if (audio?.id !== m.id) {
      try {
        const r = await send<{ type: string; base64: string }>({ to: "background", type: "voicemail-audio", id: m.id });
        const bin = atob(r.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        setAudio({ id: m.id, url: URL.createObjectURL(new Blob([bytes], { type: r.type })) });
      } catch (e) {
        return setAudioErr(errText(e));
      }
    }
    if (!m.read_at) act(m, "read");
  };

  if (err && !box) return <ErrorState text={VM_ERRORS[err.code ?? ""] ?? err.text} denied={err.code === "forbidden"} onRetry={err.code === "no_extension" ? undefined : load} />;
  if (loading && !box) return <Skeleton rows={3} label="Loading voicemail" />;
  const items = box?.items ?? [];
  return (
    <div className="vm">
      <div className="seg">
        <span className="fine muted" data-testid="vm-summary">{items.length === 0 ? "No messages" : `${box!.new} new · ${items.length} total`}</span>
        <button className="link right" onClick={load} disabled={loading} aria-label="Refresh voicemail">{loading ? "Refreshing…" : "Refresh"}</button>
      </div>
      {err && <div className="alert mx" role="alert">{err.text}</div>}
      {items.length === 0 ? (
        <div className="empty muted" data-testid="vm-empty">No voicemail. Messages callers leave for you appear here.</div>
      ) : (
        <ul className="calls vm-list" onKeyDown={(e) => listKeys(e)} data-testid="vm-list" aria-label="Voicemail messages">
          {items.map((m) => {
            const who = m.caller_name && m.caller_name !== m.caller_number ? m.caller_name : formatNumber(m.caller_number ?? "Unknown");
            const isOpen = open === m.id;
            return (
              <li key={m.id} className={cls("vm-item", !m.read_at && "new", isOpen && "open")} data-id={m.id}>
                <div className="vm-row">
                  <button data-row className="vm-main" aria-expanded={isOpen} aria-label={`${m.read_at ? "" : "New. "}${who}, ${duration(m.duration_seconds)}${m.created_at ? `, ${when(Date.parse(m.created_at))}` : ""}. ${isOpen ? "Close" : "Play"}`} onClick={() => play(m)}>
                    <span className="vm-ico">{isOpen ? <I.Pause width={15} height={15} /> : <I.Play width={15} height={15} />}</span>
                    <span className="who-text">
                      <span className="name">{who}</span>
                      <span className="sub muted">{m.caller_name && m.caller_number ? `${formatNumber(m.caller_number)} · ` : ""}{duration(m.duration_seconds)}</span>
                    </span>
                    <span className="time muted">{m.created_at ? when(Date.parse(m.created_at)) : ""}</span>
                  </button>
                </div>
                {isOpen && (
                  <div className="vm-detail">
                    {audioErr ? <div className="alert" role="alert">{audioErr}</div> : audio?.id === m.id ? (
                      <audio
                        controls
                        autoPlay
                        src={audio.url}
                        aria-label={`Voicemail from ${who}`}
                        ref={(el) => {
                          const sink = el as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
                          if (sink && speakerId) sink.setSinkId?.(speakerId).catch(() => {});
                        }}
                      />
                    ) : <div className="fine muted" role="status">Loading the recording…</div>}
                    <div className="vm-actions">
                      {m.caller_number && <button className="btn sm" disabled={!ready} onClick={() => onDial(m.caller_number!)}><I.Phone width={14} height={14} /> Call back</button>}
                      <button className="btn sm" disabled={busy === m.id} onClick={() => act(m, m.read_at ? "unread" : "read")} data-testid="vm-toggle-read">{m.read_at ? "Mark unread" : "Mark read"}</button>
                      {confirm === m.id ? (
                        <>
                          <button className="btn sm danger" autoFocus disabled={busy === m.id} onClick={() => act(m, "delete")} data-testid="vm-delete-confirm">Delete for good</button>
                          <button className="btn sm" onClick={() => setConfirm(null)}>Keep</button>
                        </>
                      ) : (
                        <button className="btn sm" onClick={() => setConfirm(m.id)} data-testid="vm-delete">Delete</button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Queue: availability, wrap-up, membership (call-center members only)
// ---------------------------------------------------------------------------------------------

function QueueView({ agent }: { agent: AgentApi }) {
  const [reason, setReason] = useState<AwayReason>("break");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const p = agent.profile;
  if (p === undefined) return agent.error ? <ErrorState text={agent.error} onRetry={agent.reload} /> : <Skeleton rows={3} label="Loading your queue status" />;
  if (!p.eligible || !p.agent) return <ErrorState denied text="Queue controls are only for call-center members." />;
  const a = p.agent;
  const state: AcdState = a.state ?? "logged_out";
  const since = a.since ? new Date(a.since).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;

  const go = async (s: SettableState, r?: AwayReason) => {
    setBusy(true);
    setErr(null);
    try {
      await agent.set(s, r);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="queue">
      <div className={cls("state-card", `st-${state}`)} data-testid="queue-state" data-state={state}>
        <span className="state-dot" aria-hidden="true" />
        <div>
          <div className="name">{STATE_LABEL[state]}{state === "away" && a.reason ? ` · ${reasonText(a.reason)}` : ""}</div>
          <div className="sub muted">{since ? `Since ${since}` : "Status for queue calls"} · {a.answered_today} answered today</div>
        </div>
      </div>
      {!a.enabled && <div className="alert" role="alert">Your agent profile is turned off. Ask a supervisor to turn it on.</div>}
      {a.pending_state && <p className="fine muted">Changes to {STATE_LABEL[a.pending_state as AcdState] ?? a.pending_state} after this call.</p>}
      {state === "wrap_up" && (
        <button className="btn primary block" disabled={busy} onClick={() => go("available")} data-testid="finish-wrapup">Finish wrap-up and take calls</button>
      )}
      <div className="q-actions" role="group" aria-label="Change availability">
        <button className="btn" disabled={busy || state === "available"} onClick={() => go("available")} data-testid="go-available">Available</button>
        <button className="btn" disabled={busy || state === "logged_out"} onClick={() => go("logged_out")} data-testid="go-logout">Log out</button>
      </div>
      <div className="away-row">
        <label className="field">
          <span>Away reason</span>
          <select value={reason} onChange={(e) => setReason(e.target.value as AwayReason)} data-testid="away-reason">
            {AWAY_REASONS.map((r) => <option key={r} value={r}>{REASON_LABEL[r]}</option>)}
          </select>
        </label>
        <button className="btn" disabled={busy || (state === "away" && a.reason === reason)} onClick={() => go("away", reason)} data-testid="go-away">Go away</button>
      </div>
      {err && <div className="alert" role="alert">{err}</div>}
      <h2 className="h-small">Your queues</h2>
      {p.queues_unavailable ? (
        <p className="fine muted">The queue list is not available right now.</p>
      ) : !p.queues?.length ? (
        <p className="fine muted" data-testid="queues-empty">You are not in any queue yet. A supervisor adds you.</p>
      ) : (
        <ul className="queues" data-testid="queue-list">
          {p.queues.map((q) => <li key={q.id}><span>{q.display_name ?? q.name}</span>{q.number && <span className="muted">{q.number}</span>}</li>)}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Recent calls
// ---------------------------------------------------------------------------------------------

function when(at: number): string {
  const d = new Date(at);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const y = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

const RESULT_TEXT: Record<CallLogEntry["result"], string> = { answered: "", missed: "Missed", declined: "Declined", no_answer: "No answer", busy: "Busy", failed: "Failed" };

function Recent({ log, seen, onDial }: { log: CallLogEntry[]; seen: number; onDial: (n: string) => void }) {
  const [filter, setFilter] = useState<"all" | "missed">("all");
  const items = useMemo(() => log.filter((e) => filter === "all" || e.result === "missed"), [log, filter]);
  return (
    <div className="recent">
      <div className="seg">
        <button className={cls(filter === "all" && "on")} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>All</button>
        <button className={cls(filter === "missed" && "on")} aria-pressed={filter === "missed"} onClick={() => setFilter("missed")}>Missed</button>
        {log.length > 0 && <button className="link right" onClick={() => send({ to: "background", type: "clear-log" }).catch(() => {})}>Clear</button>}
      </div>
      {items.length === 0 ? (
        <div className="empty muted">{filter === "missed" ? "No missed calls." : "Calls you make and take here show up in this list."}</div>
      ) : (
        <ul className="calls" data-testid="recent-list" onKeyDown={(e) => listKeys(e)}>
          {items.map((e) => {
            const Icon = e.result === "missed" ? I.PhoneMissed : e.direction === "incoming" ? I.PhoneIn : I.PhoneOut;
            return (
              <li key={e.id} className={cls(e.result === "missed" && "missed", e.result === "missed" && e.at > seen && "new")} data-result={e.result}>
                <Icon className="ico" width={16} height={16} />
                <div className="who-text">
                  <div className="name">{e.peerName ?? formatNumber(e.peer)}</div>
                  <div className="sub muted">
                    {e.peerName ? `${formatNumber(e.peer)} · ` : ""}
                    {e.result === "answered" ? duration(e.seconds) : (e.reason ?? RESULT_TEXT[e.result])}
                  </div>
                </div>
                <span className="time muted">{when(e.at)}</span>
                <button data-row className="icon-btn call-back" title={`Call ${e.peer}`} aria-label={`Call ${e.peer}`} onClick={() => onDial(e.peer)}><I.Phone width={16} height={16} /></button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// In a call
// ---------------------------------------------------------------------------------------------

function CallView({ phone, run, onError }: { phone: PhoneState; run: (c: PhoneCommand) => Promise<void>; onError: (m: string) => void }) {
  const call = phone.call!;
  const now = useNow(true);
  const [pad, setPad] = useState(false);
  const [xfer, setXfer] = useState(false);
  const [target, setTarget] = useState("");
  const [digits, setDigits] = useState("");
  const ringing = call.state === "ringing";
  const talking = call.state === "talking";
  const secs = (now - (call.answeredAt ?? call.startedAt)) / 1000;
  const q = phone.quality;

  const transfer = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await command({ cmd: "transfer", target });
      setXfer(false);
    } catch (err) {
      onError(errText(err));
    }
  };

  return (
    <section className={cls("incall", ringing && "ringing")} aria-live="polite" data-testid="call-view" data-state={call.state}>
      <div className="call-top">
        <div className={cls("big-avatar", ringing && "pulse")}><I.Phone width={26} height={26} /></div>
        <div className="call-peer" data-testid="call-peer">{call.peerName ?? formatNumber(call.peer)}</div>
        {call.peerName && call.peerName !== call.peer && <div className="muted">{formatNumber(call.peer)}</div>}
        <div className="call-status">
          {ringing ? "Incoming call" : call.state === "dialing" ? "Calling…" : call.held ? `On hold · ${duration(secs)}` : duration(secs)}
        </div>
        {talking && q && (
          <div className={cls("quality", q.grade && `g-${q.grade}`)} title={`Jitter ${q.jitterMs ?? "–"} ms · loss ${q.lossPct ?? "–"}% · RTT ${q.rttMs ?? "–"} ms`} data-testid="quality">
            <I.Signal width={13} height={13} /> {q.codec ?? "–"}{q.mos !== null ? ` · MOS ${q.mos.toFixed(1)}` : ""}
          </div>
        )}
        {talking && call.mic && (
          <div className={cls("mic-line", call.mic.test && "test")} data-testid="call-mic" data-test-media={call.mic.test ? "true" : "false"}>
            <I.Mic width={12} height={12} /> {call.mic.test ? "Test audio (not a real microphone)" : `Mic: ${call.mic.label}`}
          </div>
        )}
      </div>

      {ringing ? (
        <div className="answer-row">
          <button className="round decline" aria-label="Decline" data-testid="decline" onClick={() => run({ cmd: "decline" })}><I.PhoneOff /></button>
          <button className="round answer" aria-label="Answer" data-testid="answer" onClick={() => run({ cmd: "answer" })}><I.Phone /></button>
        </div>
      ) : (
        <>
          {pad && talking && (
            <div className="dtmf">
              <div className="dtmf-digits" aria-live="polite">{digits || " "}</div>
              <Keypad onKey={(k) => { setDigits((d) => (d + k).slice(-24)); run({ cmd: "dtmf", tone: k }); }} />
            </div>
          )}
          {xfer && talking && (
            <form className="xfer" onSubmit={transfer}>
              <input autoFocus aria-label="Transfer to" data-testid="transfer-input" placeholder="Transfer to extension or number" value={target} onChange={(e) => setTarget(e.target.value)} />
              <button className="btn primary" type="submit" disabled={!target.trim()}>Transfer</button>
            </form>
          )}
          <div className="controls">
            <Ctl label={call.muted ? "Unmute" : "Mute"} on={call.muted} disabled={!talking} onClick={() => run({ cmd: "mute" })} testid="mute">{call.muted ? <I.MicOff /> : <I.Mic />}</Ctl>
            <Ctl label={call.held ? "Resume" : "Hold"} on={call.held} disabled={!talking} onClick={() => run({ cmd: "hold" })} testid="hold">{call.held ? <I.Play /> : <I.Pause />}</Ctl>
            <Ctl label="Keypad" on={pad} disabled={!talking} onClick={() => { setPad((p) => !p); setXfer(false); }} testid="keypad">{<I.Grid />}</Ctl>
            <Ctl label="Transfer" on={xfer} disabled={!talking || call.held} onClick={() => { setXfer((x) => !x); setPad(false); }} testid="transfer">{<I.Transfer />}</Ctl>
          </div>
          <button className="round decline hang" aria-label="Hang up" data-testid="hangup" onClick={() => run({ cmd: "hangup" })}><I.PhoneOff /></button>
        </>
      )}
    </section>
  );
}

function Ctl({ label, on, disabled, onClick, children, testid }: { label: string; on?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode; testid: string }) {
  return (
    <button className={cls("ctl", on && "on")} disabled={disabled} onClick={onClick} aria-pressed={!!on} data-testid={testid}>
      <span className="ctl-ico">{children}</span>
      <span>{label}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

function SettingsView({ st, onSignedOut }: { st: BackgroundState; onSignedOut: () => void }) {
  const [s, setS] = useState<Settings>(st.settings);
  const [devices, setDevices] = useState<MediaDeviceInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const read = () => navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(() => setDevices([]));
    read();
    navigator.mediaDevices?.addEventListener("devicechange", read);
    return () => navigator.mediaDevices?.removeEventListener("devicechange", read);
  }, []);

  const save = async (p: Partial<Settings>) => {
    setErr(null);
    try {
      if (p.clickToCall) {
        const ok = await chrome.permissions.request({ origins: ["<all_urls>"] });
        if (!ok) throw new Error("Click-to-call needs permission to read web pages.");
      }
      setS(await send<Settings>({ to: "background", type: "settings", settings: p }));
    } catch (e) {
      setErr(errText(e));
    }
  };

  const mics = (devices ?? []).filter((d) => d.kind === "audioinput");
  const speakers = (devices ?? []).filter((d) => d.kind === "audiooutput");
  const labelled = (devices ?? []).some((d) => d.label);
  const onlyTest = labelled && mics.length > 0 && mics.every((d) => isTestDevice(d.label));
  const auth = st.auth!;

  return (
    <div className="settings">
      <label className="check">
        <input type="checkbox" checked={s.clickToCall} onChange={(e) => save({ clickToCall: e.target.checked })} data-testid="click-to-call" />
        <span>Click-to-call phone numbers on web pages</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={s.notifications} onChange={(e) => save({ notifications: e.target.checked })} />
        <span>Desktop notifications for incoming and missed calls</span>
      </label>
      {devices !== null && mics.length === 0 && <div className="alert" role="alert" data-testid="no-mic">{micProblem("NotFoundError")}</div>}
      {onlyTest && <div className="banner warn" data-testid="test-mic">Only test audio devices are present. Calls send a test tone, not your voice.</div>}
      <DeviceSelect label="Microphone" value={s.micId} options={mics} onChange={(v) => save({ micId: v })} />
      <DeviceSelect label="Speaker (call audio)" value={s.speakerId} options={speakers} onChange={(v) => save({ speakerId: v })} />
      <DeviceSelect label="Ringer" value={s.ringerId} options={speakers} onChange={(v) => save({ ringerId: v })} />
      {!labelled && mics.length > 0 && <p className="fine muted">Device names appear after you allow the microphone.</p>}
      {err && <div className="alert" role="alert">{err}</div>}
      <dl className="about">
        <dt>Server</dt><dd>{auth.server}</dd>
        <dt>Signed in as</dt><dd>{auth.user.email}</dd>
        {auth.user.extension && <><dt>Extension</dt><dd>{auth.user.extension}</dd></>}
        <dt>Account</dt>
        <dd><button className="link" onClick={() => chrome.tabs.create({ url: `${auth.server}/account` })}>Password and profile</button></dd>
        <dt>Shortcuts</dt>
        <dd><button className="link" onClick={() => chrome.tabs.create({ url: "chrome://extensions/shortcuts" })}>Answer, hang up and mute keys</button></dd>
        <dt>Version</dt><dd>{chrome.runtime.getManifest().version}</dd>
      </dl>
      <button className="btn signout" onClick={async () => { await send({ to: "background", type: "sign-out" }).catch(() => {}); onSignedOut(); }}>Sign out</button>
    </div>
  );
}

function DeviceSelect({ label, value, options, onChange }: { label: string; value: string | null; options: MediaDeviceInfo[]; onChange: (v: string | null) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">System default</option>
        {options.filter((d) => d.deviceId && d.deviceId !== "default").map((d, i) => (
          <option key={d.deviceId} value={d.deviceId}>{d.label ? `${d.label}${isTestDevice(d.label) ? " (test audio)" : ""}` : `Device ${i + 1}`}</option>
        ))}
      </select>
    </label>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
