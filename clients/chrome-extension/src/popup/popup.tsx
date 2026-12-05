import { StrictMode, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { duration, formatNumber, normalizeServer } from "../core/sip-utils";
import type { AgentInfo, AgentState, BackgroundState, CallLogEntry, Msg, PhoneCommand, PhoneState, Reply, Settings } from "../core/types";
import { IDLE_PHONE } from "../core/types";
import * as I from "./icons";

// ---------------------------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------------------------

async function send<T>(m: Msg): Promise<T> {
  const r = (await chrome.runtime.sendMessage(m)) as Reply<T> | undefined;
  if (!r) throw new Error("ZenConnect is starting. Try again.");
  if (!r.ok) throw new Error(r.error);
  return r.data as T;
}
const command = (c: PhoneCommand) => send<PhoneState>({ to: "background", type: "command", command: c });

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

  if (!st) return <div className="center muted">{loadError ?? "Loading…"}</div>;
  if (!st.auth) return <SignIn onDone={setSt} />;
  return <Main st={st} setSt={setSt} />;
}

// ---------------------------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------------------------

function SignIn({ onDone }: { onDone: (s: BackgroundState) => void }) {
  const [server, setServer] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [clickToCall, setClickToCall] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    chrome.storage.local.get(["lastServer", "lastEmail"]).then((v) => {
      if (typeof v.lastServer === "string") setServer(v.lastServer.replace(/^https:\/\//, ""));
      if (typeof v.lastEmail === "string") setEmail(v.lastEmail);
    });
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const origin = normalizeServer(server);
    if (!origin) return setError("Enter the server address, for example pbx.example.com:9443");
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
      onDone(await send<BackgroundState>({ to: "background", type: "sign-in", server: origin, email, password }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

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
      <label>
        <span>E-mail</span>
        <input name="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
      </label>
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
      <p className="fine muted">Your administrator gives you the server address. Your extension is linked to your account in the ZenConnect console.</p>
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
// Signed in
// ---------------------------------------------------------------------------------------------

type Tab = "keypad" | "recent" | "settings";

function Main({ st, setSt }: { st: BackgroundState; setSt: (s: BackgroundState) => void }) {
  const auth = st.auth!;
  const phone = st.phone;
  const [tab, setTab] = useState<Tab>("keypad");
  const [log, setLog] = useState<CallLogEntry[]>([]);
  const [seen, setSeen] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const key = auth.user.tenant_id && auth.user.extension ? `calls:${auth.user.tenant_id}:${auth.user.extension}` : null;

  useEffect(() => {
    if (!key) return;
    const load = () => chrome.storage.local.get([key, `${key}:seen`]).then((v) => {
      setLog((v[key] as CallLogEntry[] | undefined) ?? []);
      setSeen((v[`${key}:seen`] as number | undefined) ?? 0);
    });
    load();
    const on = (ch: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && (key in ch || `${key}:seen` in ch)) load();
    };
    chrome.storage.onChanged.addListener(on);
    return () => chrome.storage.onChanged.removeListener(on);
  }, [key]);

  const missed = log.filter((e) => e.result === "missed" && e.at > seen).length;

  useEffect(() => {
    if (tab === "recent" && missed > 0) send({ to: "background", type: "missed-seen" }).catch(() => {});
  }, [tab, missed]);

  const flash = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(null), 3500);
  };
  const run = async (c: PhoneCommand) => {
    try {
      await command(c);
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e));
    }
  };
  const dial = async (n: string) => {
    try {
      await send({ to: "background", type: "dial", number: n, source: "popup" });
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="main">
      <Header st={st} />
      <PhoneBanner phone={phone} hasExtension={!!auth.user.extension} />
      {phone.call ? (
        <CallView phone={phone} run={run} onError={flash} />
      ) : (
        <>
          <nav className="tabs" role="tablist">
            <TabButton id="keypad" tab={tab} setTab={setTab} icon={<I.Grid />}>Keypad</TabButton>
            <TabButton id="recent" tab={tab} setTab={setTab} icon={<I.Clock />} badge={missed}>Recent</TabButton>
            <TabButton id="settings" tab={tab} setTab={setTab} icon={<I.Gear />}>Settings</TabButton>
          </nav>
          <div className="body">
            {tab === "keypad" && <Dialer ready={phone.status === "ready"} onDial={dial} />}
            {tab === "recent" && <Recent log={log} seen={seen} onDial={dial} />}
            {tab === "settings" && <SettingsView st={st} onSignedOut={() => setSt({ ...st, auth: null, phone: IDLE_PHONE })} />}
          </div>
        </>
      )}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

function TabButton({ id, tab, setTab, icon, badge, children }: { id: Tab; tab: Tab; setTab: (t: Tab) => void; icon: ReactNode; badge?: number; children: ReactNode }) {
  return (
    <button role="tab" aria-selected={tab === id} className={cls("tab", tab === id && "on")} onClick={() => setTab(id)} data-tab={id}>
      {icon}
      <span>{children}</span>
      {!!badge && <span className="badge" aria-label={`${badge} missed`}>{badge}</span>}
    </button>
  );
}

// ---------------------------------------------------------------------------------------------
// Header: who, extension, phone status, agent state
// ---------------------------------------------------------------------------------------------

const AGENT_STATES: Array<{ id: AgentState; label: string; settable: boolean }> = [
  { id: "available", label: "Available", settable: true },
  { id: "away", label: "Away", settable: true },
  { id: "wrap_up", label: "Wrap-up", settable: false },
  { id: "busy", label: "On a call", settable: false },
  { id: "ringing", label: "Ringing", settable: false },
  { id: "offline", label: "Offline", settable: true },
];

function Header({ st }: { st: BackgroundState }) {
  const auth = st.auth!;
  const phone = st.phone;
  const [agent, setAgent] = useState<AgentInfo | null | undefined>(undefined);
  const [agentErr, setAgentErr] = useState<string | null>(null);
  const isAgent = !!auth.user.tenant_id && !!auth.user.extension;

  useEffect(() => {
    if (!isAgent) return;
    let alive = true;
    const load = () => send<AgentInfo | null>({ to: "background", type: "get-agent" }).then((a) => alive && (setAgent(a), setAgentErr(null)), (e: Error) => alive && setAgentErr(e.message));
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [isAgent, phone.call?.state]);

  const setState = async (s: AgentState) => {
    try {
      setAgent(await send<AgentInfo | null>({ to: "background", type: "set-agent-state", state: s }));
    } catch (e) {
      setAgentErr(e instanceof Error ? e.message : String(e));
    }
  };

  const initials = auth.user.display_name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const dot = phone.status === "ready" ? "ok" : phone.status === "connecting" ? "wait" : phone.status === "failed" ? "bad" : "off";
  const current = agent?.state ?? "offline";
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
        {isAgent && agent !== null && (
          <select
            className={cls("state", `st-${current}`)}
            aria-label="Agent status"
            data-testid="agent-state"
            value={current}
            title={agentErr ?? (agent?.reason ? `Reason: ${agent.reason}` : "Your status in the queues")}
            disabled={agent === undefined}
            onChange={(e) => setState(e.target.value as AgentState)}
          >
            {AGENT_STATES.filter((s) => s.settable || s.id === current).map((s) => (
              <option key={s.id} value={s.id} disabled={!s.settable}>{s.label}</option>
            ))}
          </select>
        )}
        <button className="icon-btn" title="Open the ZenConnect console" aria-label="Open console" onClick={() => chrome.tabs.create({ url: auth.server })}><I.External /></button>
      </div>
    </header>
  );
}

function PhoneBanner({ phone, hasExtension }: { phone: PhoneState; hasExtension: boolean }) {
  if (phone.status === "failed" || (!hasExtension && phone.error)) {
    return (
      <div className="banner bad" role="alert">
        <span>{phone.error ?? "The phone is offline."}</span>
        {hasExtension && <button className="link" onClick={() => send({ to: "background", type: "reconnect" }).catch(() => {})}>Reconnect</button>}
      </div>
    );
  }
  if (hasExtension && phone.mic !== "granted" && phone.status !== "off") {
    return (
      <div className="banner warn">
        <span>{phone.mic === "denied" ? "Microphone is blocked for ZenConnect." : "Allow the microphone so you can talk on calls."}</span>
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
        <button key={k} className="key" onClick={() => onKey(k)} aria-label={k} data-key={k}>
          <span className="digit">{k}</span>
          <span className="letters">{sub}</span>
        </button>
      ))}
    </div>
  );
}

function Dialer({ ready, onDial }: { ready: boolean; onDial: (n: string) => void }) {
  const [n, setN] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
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
        <button className={cls(filter === "all" && "on")} onClick={() => setFilter("all")}>All</button>
        <button className={cls(filter === "missed" && "on")} onClick={() => setFilter("missed")}>Missed</button>
        {log.length > 0 && <button className="link right" onClick={() => send({ to: "background", type: "clear-log" }).catch(() => {})}>Clear</button>}
      </div>
      {items.length === 0 ? (
        <div className="empty muted">{filter === "missed" ? "No missed calls." : "Calls you make and take here show up in this list."}</div>
      ) : (
        <ul className="calls" data-testid="recent-list">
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
                <button className="icon-btn call-back" title={`Call ${e.peer}`} aria-label={`Call ${e.peer}`} onClick={() => onDial(e.peer)}><I.Phone width={16} height={16} /></button>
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
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className={cls("incall", ringing && "ringing")} aria-live="polite" data-testid="call-view" data-state={call.state}>
      <div className="call-top">
        <div className={cls("big-avatar", ringing && "pulse")}><I.Phone width={26} height={26} /></div>
        <div className="call-peer" data-testid="call-peer">{call.peerName ?? formatNumber(call.peer)}</div>
        {call.peerName && <div className="muted">{formatNumber(call.peer)}</div>}
        <div className="call-status">
          {ringing ? "Incoming call" : call.state === "dialing" ? "Calling…" : call.held ? `On hold · ${duration(secs)}` : duration(secs)}
        </div>
        {talking && q && (
          <div className={cls("quality", q.grade && `g-${q.grade}`)} title={`Jitter ${q.jitterMs ?? "–"} ms · loss ${q.lossPct ?? "–"}% · RTT ${q.rttMs ?? "–"} ms`} data-testid="quality">
            <I.Signal width={13} height={13} /> {q.codec ?? "–"}{q.mos !== null ? ` · MOS ${q.mos.toFixed(1)}` : ""}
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
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(() => {});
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
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const mics = devices.filter((d) => d.kind === "audioinput");
  const speakers = devices.filter((d) => d.kind === "audiooutput");
  const labelled = devices.some((d) => d.label);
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
      <DeviceSelect label="Microphone" value={s.micId} options={mics} onChange={(v) => save({ micId: v })} />
      <DeviceSelect label="Speaker (call audio)" value={s.speakerId} options={speakers} onChange={(v) => save({ speakerId: v })} />
      <DeviceSelect label="Ringer" value={s.ringerId} options={speakers} onChange={(v) => save({ ringerId: v })} />
      {!labelled && <p className="fine muted">Device names appear after you allow the microphone.</p>}
      {err && <div className="alert" role="alert">{err}</div>}
      <dl className="about">
        <dt>Server</dt><dd>{auth.server}</dd>
        <dt>Signed in as</dt><dd>{auth.user.email}</dd>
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
          <option key={d.deviceId} value={d.deviceId}>{d.label || `Device ${i + 1}`}</option>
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
