import { td } from "@/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { PhoneDetails, PhoneDetailsLink } from "@/components/phone/PhoneDetails";
import { WorkspaceHome } from "./WorkspaceHome";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertCircle, ArrowDownLeft, ArrowUpRight, Headset, History, Lock, Mail, MailOpen, Mic, PhoneCall, PhoneMissed, RefreshCw, Star, Trash2, Users, Voicemail, Volume2 } from "lucide-react";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { EmptyState, Skeleton } from "@/components/ui/misc";
import { cn } from "@/lib/cn";
import { ApiError, api, del, errorText, post } from "@/lib/api";
import { duration, phone as fmtPhone, relative } from "@/lib/format";
import { usePhone } from "@/lib/phone";
import { agentStatus, AWAY_CHOICES } from "@/lib/presence-status";
import type { AwayReason } from "@server/lib/away";
import { LinkExtension } from "@/components/phone/LinkExtension";
import { PeopleView, SpeedDialDialog } from "@/components/phone/PeopleView";
import { CallHistoryView } from "@/components/phone/CallHistoryView";
import { VoicemailText, type Transcript } from "@/components/phone/VoicemailText";
import { tenantPath, useMe, useTenantId } from "@/lib/session";
import { audioPrefs, canPickOutput, isTestDevice, listAudioDevices, micConstraints, micProblem, routeOutput, setAudioPrefs, type DeviceList } from "@/lib/audio";
import type { Softphone } from "@/lib/softphone";
import { useFavorites, usePhonePrefs, type CallType } from "@/lib/call-history";

// ---------------------------------------------------------------------------------------------
// API shapes (routes/phone.ts)
// ---------------------------------------------------------------------------------------------

export interface DirectoryEntry { extension: string; name: string; label: string | null; is_me: boolean; user_id: string | null }
export interface VoicemailMessage {
  id: string; folder: string; created_at: string | null; read_at: string | null;
  caller_name: string | null; caller_number: string | null; duration_seconds: number; audio: boolean;
  /** Voicemail to text; null when the company has not switched it on (or the message is older than that). */
  transcript?: Transcript | null;
}
export interface AgentProfile {
  eligible: boolean;
  reason?: string;
  agent?: { state: string | null; reason: string | null; pending_state: string | null; since: string | null; enabled: boolean; extension: string | null; answered_today: number };
  queues?: Array<{ id: string; name: string; display_name: string | null; number: string | null }>;
  queues_unavailable?: boolean;
}

type Tab = "details" | "people" | "calls" | "meet" | "voicemail" | "settings";
const TABS: Tab[] = ["details","people", "calls", "meet", "voicemail", "settings"];

/** A short, honest sentence for a failed request, with the access-denied case named. */
function problemText(e: unknown): { title: string; text: string; denied: boolean } {
  if (e instanceof ApiError && (e.status === 403 || (e.status === 404 && e.code === "not_found"))) {
    return { title: "No access", text: "Your account can't open this for this company.", denied: true };
  }
  return { title: "Couldn't load", text: errorText(e), denied: false };
}

function useCall(sp: Softphone | null) {
  return (number: string, name?: string, opts?: { video?: boolean }) => {
    if (!sp || !sp.enabled || sp.status !== "ready") {
      toast.error(!sp?"This account needs a linked extension.":!sp.enabled?"Turn on the browser phone in the dial pad.":sp.error??"Your extension is connecting. Try again when it shows Ready.");
      return;
    }
    try {
      sp.dial(number, name, opts);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
}

/** Moves focus between the rows' main buttons with the arrow keys (and Home / End). */
function rowKeys(e: KeyboardEvent<HTMLElement>, selector: string) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(selector));
  if (!items.length) return;
  const i = items.indexOf(document.activeElement as HTMLElement);
  const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
  e.preventDefault();
  items[next]?.focus();
}

export function PhonePage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const { phone: sp, reason } = usePhone();
  const hasExt = !!me?.user.extension;
  // ?tab=people|calls|voicemail|settings opens that section (the microphone-problem toast links to settings;
  // ?tab=directory from older links opens People).
  const [params, setParams] = useSearchParams();
  const asked = params.get("tab");
  const askedTab = (asked === "directory" ? "people" : asked) as Tab | null;
  const tab: Tab = askedTab && TABS.includes(askedTab) ? askedTab : "people";
  const [focusNumber, setFocusNumber] = useState<string | null>(null);
  const setTab = (t: Tab) => setParams(t === "people" ? {} : { tab: t });
  const vm = useQuery({
    queryKey: ["voicemail", tid],
    queryFn: () => api<{ extension: string; new: number; total: number; items: VoicemailMessage[] }>(`/tenants/${tid}/me/voicemail`),
    enabled: hasExt && tab === "voicemail",
    retry: false,
    refetchInterval: 30_000,
  });
  const call = useCall(sp);
  const ready = !!sp?.canAdd;
  const onHistory = (n:string) => {setFocusNumber(n);setTab("calls")};
  const consumeFocus = useCallback(() => setFocusNumber(null), []);

  if (asked === "home" && me) return <WorkspaceHome me={me} tid={tid} ready={ready} onCall={call} onHistory={onHistory} speedDial={hasExt && <QuickDial tid={tid} ready={ready} onCall={call} onPeople={()=>setTab("people")}/>}/>;

  if (tab==="meet") return <Navigate replace to={tenantPath(tid,"meet")}/>;
  const title = { details:"Phone details", people:"People", calls:"My calls", voicemail:"Voicemail", settings:"Phone settings" }[tab];
  return (
    <div className="mx-auto max-w-[1400px] px-3 py-5 sm:px-6 sm:py-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{td(title)}</h1>
        {hasExt && tab!=="details" && <PhoneDetailsLink tid={tid}/>}
      </div>
      {reason === "no_extension" && !hasExt && (
        <Card className="mb-5" data-testid="phone-setup"><LinkExtension tid={tid}/></Card>
      )}
      <div className={cn("grid items-start gap-5", tab==="settings" && "xl:grid-cols-[minmax(0,1fr)_320px]")}>
        <Card className="min-w-0 p-3 sm:p-5" id={"phone-panel-"+tab}>
          {tab === "details" && sp && me?.user.extension && <PhoneDetails key={me.user.id} tid={tid} uid={me.user.id} extension={me.user.extension} name={me.user.display_name} sp={sp}/>}
          {tab === "people" && <PeopleView key={params.get("find") ?? ""} initialSearch={params.get("find") ?? ""} tid={tid} ready={ready} onCall={call} onHistory={onHistory} />}
          {tab === "calls" && <CallHistoryView key={params.get("filter") ?? "default"} initialFilter={params.get("filter")} tid={tid} ready={ready} onCall={call} focusNumber={focusNumber} onFocusConsumed={consumeFocus} />}
          {tab === "voicemail" && <VoicemailPanel tid={tid} sp={sp} hasExtension={hasExt} q={vm} />}
          {tab === "settings" && <SettingsPanel tid={tid} sp={sp} />}
        </Card>
        {tab==="settings" && <CallCenterCard tid={tid}/>}
      </div>
    </div>
  );
}

function QuickDial({ tid, ready, onCall, onPeople }: { tid: string; ready: boolean; onCall: (n: string, name?: string) => void; onPeople: () => void }) {
  const fav = useFavorites(tid);
  const [add, setAdd] = useState(false);
  return (
    <Card data-testid="quick-dial">
      <CardHeader title={<span className="inline-flex items-center gap-2"><Star className="h-4 w-4 text-amber-500" />Speed dial</span>}
        action={<Button size="sm" variant="ghost" onClick={() => setAdd(true)}>Add</Button>} />
      <CardBody className="pt-0">
        {fav.items.length === 0 ? (
          <p className="text-[12.5px] text-muted-fg">Star a colleague in <button type="button" className="font-medium text-primary hover:underline" onClick={onPeople}>People</button> or add an outside number to call it in one tap.</p>
        ) : (
          <ul className="space-y-1">
            {fav.items.map((f) => (
              <li key={`${f.kind}:${f.value}`} className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-muted/60">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{f.label ?? f.name ?? fmtPhone(f.value)}</span>
                  <span className="block font-mono text-[11.5px] text-muted-fg">{f.kind === "extension" ? `Ext ${f.value}` : fmtPhone(f.value)}</span>
                </span>
                <button type="button" disabled={!ready} onClick={() => onCall(f.value, f.label ?? f.name ?? undefined)} aria-label={`Call ${f.label ?? f.name ?? f.value}`}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-success/10 text-success hover:bg-success hover:text-white disabled:opacity-40"><PhoneCall className="h-4 w-4" /></button>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
      <SpeedDialDialog open={add} onOpenChange={setAdd} onSave={(n, l) => { void fav.set("number", n, true, l); setAdd(false); toast.success("Speed dial added"); }} />
    </Card>
  );
}

/** Choices for the People and Calls views, kept on the server so every device shows the same. */
function ViewSettings({ tid }: { tid: string }) {
  const { prefs, save } = usePhonePrefs(tid);
  const p = prefs.people ?? {};
  const c = prefs.calls ?? {};
  const row = (label: string, hint: string, control: React.ReactNode, id: string) => (
    <div className="flex items-center justify-between gap-4">
      <div><label htmlFor={id} className="text-[13.5px] font-medium">{label}</label><p className="text-[12.5px] text-muted-fg">{hint}</p></div>
      {control}
    </div>
  );
  const sel = "h-9 rounded-lg border border-input bg-card px-2 text-[13px]";
  return (
    <div className="space-y-4" data-testid="view-settings">
      <h3 className="flex items-center gap-2 text-[13px] font-semibold uppercase tracking-wide text-muted-fg"><Users className="h-4 w-4" />People</h3>
      {row("Layout", "Cards show more; the list fits more people.", (
        <select id="pv-layout" className={sel} value={p.view ?? "grid"} onChange={(e) => void save({ people: { view: e.target.value as "grid" | "list" } })}>
          <option value="grid">Cards</option><option value="list">List</option>
        </select>), "pv-layout")}
      {row("Sort by", "Status puts available colleagues first.", (
        <select id="pv-sort" className={sel} value={p.sort ?? "status"} onChange={(e) => void save({ people: { sort: e.target.value as "name" | "extension" | "status" } })}>
          <option value="status">Status</option><option value="name">Name</option><option value="extension">Extension</option>
        </select>), "pv-sort")}
      {row("Show offline people", "Off hides colleagues who are signed out (search still finds them).", <Switch id="pv-offline" checked={p.show_offline ?? true} onCheckedChange={(v) => void save({ people: { show_offline: v } })} />, "pv-offline")}
      {row("Show phones without a user", "Reception, meeting room and lobby phones.", <Switch id="pv-lines" checked={p.show_phone_only ?? true} onCheckedChange={(v) => void save({ people: { show_phone_only: v } })} />, "pv-lines")}
      <h3 className="flex items-center gap-2 pt-2 text-[13px] font-semibold uppercase tracking-wide text-muted-fg"><History className="h-4 w-4" />Calls</h3>
      {row("Open Calls on", "The list you see first.", (
        <select id="cv-default" className={sel} value={c.default_type ?? "all"} onChange={(e) => void save({ calls: { default_type: e.target.value as CallType } })}>
          <option value="all">All calls</option><option value="missed">Missed</option><option value="incoming">Incoming</option><option value="outgoing">Outgoing</option>
        </select>), "cv-default")}
      <p className="flex items-center gap-1.5 text-[12px] text-muted-fg"><ArrowDownLeft className="h-3.5 w-3.5 text-emerald-500" />incoming <ArrowUpRight className="ml-2 h-3.5 w-3.5 text-sky-500" />outgoing <PhoneMissed className="ml-2 h-3.5 w-3.5 text-danger" />missed. History covers every phone on your extension (desk phone, apps, this browser).</p>
    </div>
  );
}

function ErrorBox({ e, onRetry }: { e: unknown; onRetry?: () => void }) {
  const p = problemText(e);
  return (
    <div role="alert" className="flex items-start gap-3 rounded-lg border border-danger/25 bg-danger/5 p-3 text-[13px]">
      {p.denied ? <Lock className="mt-0.5 h-4 w-4 shrink-0 text-danger" /> : <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />}
      <div className="min-w-0 flex-1">
        <div className="font-medium text-danger">{p.title}</div>
        <div className="text-muted-fg">{p.text}</div>
      </div>
      {onRetry && !p.denied && <Button size="sm" variant="secondary" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" />Retry</Button>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Voicemail
// ---------------------------------------------------------------------------------------------

function VoicemailPanel({ tid, sp, hasExtension, q }: {
  tid: string;
  sp: Softphone | null;
  hasExtension: boolean;
  q: ReturnType<typeof useQuery<{ extension: string; new: number; total: number; items: VoicemailMessage[] }>>;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const call = useCall(sp);
  const refresh = () => qc.invalidateQueries({ queryKey: ["voicemail", tid] });
  const mark = useMutation({
    mutationFn: (v: { id: string; action: "read" | "unread" }) => post(`/tenants/${tid}/me/voicemail/${v.id}`, { action: v.action }),
    onSuccess: refresh,
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => del(`/tenants/${tid}/me/voicemail/${id}`),
    onSuccess: () => { toast.success("Message deleted"); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });

  if (!hasExtension) {
    return <EmptyState icon={<Voicemail className="h-5 w-5" />} title="No mailbox" description="Your account has no extension, so it has no voicemail. Link one above to get a mailbox." />;
  }
  if (q.isPending) {
    return <div className="space-y-2" role="status" aria-busy="true" aria-label="Loading voicemail">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14" />)}</div>;
  }
  if (q.isError) return <ErrorBox e={q.error} onRetry={() => q.refetch()} />;
  const items = q.data?.items ?? [];
  if (!items.length) {
    return <EmptyState icon={<Voicemail className="h-5 w-5" />} title="No messages" description="Callers who reach your voicemail show up here. You can also dial *98 from your phone." />;
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-[12.5px] text-muted-fg">
        <span>{q.data!.new} new, {q.data!.total} in total</span>
        <Button size="sm" variant="ghost" onClick={() => q.refetch()} aria-label="Refresh voicemail"><RefreshCw className={cn("h-3.5 w-3.5", q.isFetching && "animate-spin")} />Refresh</Button>
      </div>
      <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Voicemail messages" onKeyDown={(e) => rowKeys(e, "[data-vm-open]")} data-testid="vm-list">
        {items.map((m) => {
          const who = m.caller_name && m.caller_name !== m.caller_number ? m.caller_name : fmtPhone(m.caller_number) || "Unknown caller";
          const unread = !m.read_at;
          return (
            <li key={m.id} className="px-3 py-2.5">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  data-vm-open=""
                  aria-expanded={open === m.id}
                  aria-label={`${unread ? "New message" : "Message"} from ${who}, ${duration(m.duration_seconds)}${m.created_at ? `, ${relative(m.created_at)}` : ""}. ${open === m.id ? "Hide player" : "Show player"}`}
                  onClick={() => {
                    setOpen(open === m.id ? null : m.id);
                    if (unread && open !== m.id) mark.mutate({ id: m.id, action: "read" });
                  }}
                  className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {unread ? <Mail className="h-4 w-4 shrink-0 text-primary" /> : <MailOpen className="h-4 w-4 shrink-0 text-muted-fg" />}
                  <div className="min-w-0 flex-1">
                    <div className={cn("truncate text-[13.5px]", unread ? "font-semibold" : "font-medium")}>{who}</div>
                    <div className="truncate text-[12px] text-muted-fg">
                      {m.caller_name && m.caller_number && <span className="font-mono">{fmtPhone(m.caller_number)} · </span>}
                      {duration(m.duration_seconds)}{m.created_at && <> · {relative(m.created_at)}</>}
                    </div>
                  </div>
                </button>
                {m.caller_number && (
                  <Button size="iconSm" variant="ghost" aria-label={`Call back ${who}`} onClick={() => call(m.caller_number!, who)}><PhoneCall className="h-4 w-4" /></Button>
                )}
                <Button size="iconSm" variant="ghost" aria-label={unread ? `Mark message from ${who} as read` : `Mark message from ${who} as unread`} onClick={() => mark.mutate({ id: m.id, action: unread ? "read" : "unread" })}>
                  {unread ? <MailOpen className="h-4 w-4" /> : <Mail className="h-4 w-4" />}
                </Button>
                <Button
                  size="iconSm"
                  variant="ghost"
                  aria-label={`Delete message from ${who}`}
                  onClick={() => { if (window.confirm(`Delete the message from ${who}? This can't be undone.`)) remove.mutate(m.id); }}
                >
                  <Trash2 className="h-4 w-4 text-danger" />
                </Button>
              </div>
              {open !== m.id && <div className="ps-7"><VoicemailText transcript={m.transcript} short /></div>}
              {open === m.id && (
                <div className="mt-2 ps-7">
                  {m.audio ? (
                    // eslint-disable-next-line jsx-a11y/media-has-caption
                    <audio controls autoPlay preload="none" className="h-9 w-full" src={`/api/v1/tenants/${tid}/me/voicemail/${m.id}/audio`} aria-label={`Voicemail from ${who}`} data-testid="vm-audio" />
                  ) : (
                    <p className="text-[12.5px] text-muted-fg">This message has no audio.</p>
                  )}
                  {m.transcript && <div className="mt-2"><VoicemailText transcript={m.transcript} /></div>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Settings: audio devices, microphone test, browser phone on/off
// ---------------------------------------------------------------------------------------------

function SettingsPanel({ tid, sp }: { tid: string; sp: Softphone | null }) {
  const [devices, setDevices] = useState<DeviceList | null>(null);
  const [prefs, setPrefs] = useState(audioPrefs);
  const [test, setTest] = useState<{ level: number; label: string; fake: boolean } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const stop = useRef<(() => void) | null>(null);

  const reload = () => listAudioDevices().then(setDevices).catch(() => setDevices({ inputs: [], outputs: [], labelled: false }));
  useEffect(() => {
    reload();
    navigator.mediaDevices?.addEventListener?.("devicechange", reload);
    return () => {
      navigator.mediaDevices?.removeEventListener?.("devicechange", reload);
      stop.current?.();
    };
  }, []);

  const save = (p: typeof prefs) => {
    setPrefs(p);
    setAudioPrefs(p);
  };

  async function testMic() {
    stop.current?.();
    setProblem(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setProblem("This browser can't use a microphone here (it needs HTTPS).");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(prefs), video: false });
    } catch (e) {
      setProblem(micProblem((e as { name?: string }).name));
      reload();
      return;
    }
    reload();
    const track = stream.getAudioTracks()[0];
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    let raf = 0;
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      setTest({ level: Math.min(1, peak / 64), label: track?.label ?? "Microphone", fake: isTestDevice(track?.label) });
      raf = requestAnimationFrame(tick);
    };
    tick();
    const timer = setTimeout(() => stop.current?.(), 10_000);
    stop.current = () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      stream.getTracks().forEach((t) => t.stop());
      ctx.close().catch(() => {});
      stop.current = null;
      setTest(null);
    };
  }

  async function testSpeaker() {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = 660;
    g.gain.value = 0.08;
    o.connect(g).connect(dest);
    const el = new Audio();
    el.srcObject = dest.stream;
    await routeOutput(el, prefs.output);
    o.start();
    await el.play().catch(() => {});
    setTimeout(() => { o.stop(); el.srcObject = null; ctx.close().catch(() => {}); }, 900);
  }

  const inputs = devices?.inputs ?? [];
  const outputs = devices?.outputs ?? [];
  const busy = !!sp?.call;

  return (
    <div className="space-y-6">
      {sp && (
        <div className="flex items-center justify-between gap-4">
          <div>
            <label htmlFor="phone-on" className="text-[13.5px] font-medium">Browser phone</label>
            <p className="text-[12.5px] text-muted-fg">Registers your extension here so calls ring in this app.</p>
          </div>
          <Switch id="phone-on" checked={sp.enabled} onCheckedChange={sp.setEnabled} />
        </div>
      )}
      {sp && (
        <div className="flex items-center justify-between gap-4">
          <div>
            <label htmlFor="call-waiting" className="text-[13.5px] font-medium">Call waiting</label>
            <p className="text-[12.5px] text-muted-fg">A second caller shows on screen with a soft beep while you talk. When off, they hear a busy tone.</p>
          </div>
          <Switch id="call-waiting" checked={sp.callWaiting} onCheckedChange={sp.setCallWaiting} />
        </div>
      )}

      <div className="space-y-2">
        <label htmlFor="mic" className="flex items-center gap-2 text-[13.5px] font-medium"><Mic className="h-4 w-4" />Microphone</label>
        {devices && inputs.length === 0 ? (
          <div role="alert" className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-[13px]" data-testid="no-mic">
            No microphone found. Connect a headset. If you use this PC over Remote Desktop, turn on microphone redirection in the Remote Desktop app (Local resources, Remote audio, Record from this computer).
          </div>
        ) : (
          <select
            id="mic"
            className="h-9 w-full rounded-lg border border-input bg-card px-3 text-[13.5px] focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/15"
            value={prefs.input ?? ""}
            onChange={(e) => save({ ...prefs, input: e.target.value || null })}
          >
            <option value="">System default</option>
            {inputs.filter((d) => d.deviceId && d.deviceId !== "default").map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>{d.label || `Microphone ${i + 1}`}{isTestDevice(d.label) ? " (test audio)" : ""}</option>
            ))}
          </select>
        )}
        {devices && !devices.labelled && inputs.length > 0 && <p className="text-[12px] text-muted-fg">Device names appear after you allow the microphone once (Test microphone).</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" onClick={test ? () => stop.current?.() : testMic} disabled={busy} data-testid="mic-test">
            <Mic className="h-3.5 w-3.5" />{test ? "Stop test" : "Test microphone"}
          </Button>
          {busy && <span className="text-[12px] text-muted-fg">Not during a call.</span>}
        </div>
        {test && (
          <div className="space-y-1" data-testid="mic-level">
            <div className="h-2 overflow-hidden rounded-full bg-muted" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(test.level * 100)}>
              <div className="h-full bg-success transition-[width] duration-75" style={{ width: `${Math.round(test.level * 100)}%` }} />
            </div>
            <p className="text-[12px] text-muted-fg">
              {test.fake ? "Test audio from the browser's fake device, not a real microphone." : `Using ${test.label}. Speak: the bar should move.`}
            </p>
          </div>
        )}
        {problem && <p role="alert" className="text-[12.5px] text-danger" data-testid="mic-problem">{problem}</p>}
      </div>

      <div className="space-y-2">
        <label htmlFor="speaker" className="flex items-center gap-2 text-[13.5px] font-medium"><Volume2 className="h-4 w-4" />Speaker</label>
        {canPickOutput() && outputs.length > 0 ? (
          <select
            id="speaker"
            className="h-9 w-full rounded-lg border border-input bg-card px-3 text-[13.5px] focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/15"
            value={prefs.output ?? ""}
            onChange={(e) => save({ ...prefs, output: e.target.value || null })}
          >
            <option value="">System default</option>
            {outputs.filter((d) => d.deviceId && d.deviceId !== "default").map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Speaker ${i + 1}`}</option>)}
          </select>
        ) : (
          <p className="text-[12.5px] text-muted-fg">Calls play on the system's default speaker.</p>
        )}
        <Button size="sm" variant="secondary" onClick={testSpeaker}><Volume2 className="h-3.5 w-3.5" />Play test sound</Button>
      </div>

      <div className="border-t border-border pt-5"><ViewSettings tid={tid} /></div>

      <div className="rounded-lg bg-muted/60 p-3 text-[12.5px] text-muted-fg">
        Password and profile: <Link to="/account" className="font-medium text-primary hover:underline">Account</Link>.
        {typeof window !== "undefined" && "zenHost" in window && <> Hotkeys, start at sign-in and the ring window are in the desktop app's own Settings (tray menu).</>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Call center: queues, availability, wrap-up (only for agents the contact center knows)
// ---------------------------------------------------------------------------------------------

const STATE_LABEL: Record<string, { label: string; tone: "success" | "warning" | "danger" | "info" | "neutral" }> = {
  available: { label: "Available", tone: "success" },
  reserved: { label: "Call offered", tone: "info" },
  on_call: { label: "On a call", tone: "info" },
  wrap_up: { label: "Wrap-up", tone: "warning" },
  away: { label: "Away", tone: "warning" },
  logged_out: { label: "Logged out", tone: "neutral" },
};

function CallCenterCard({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState<AwayReason>("break");
  const p = useQuery({
    queryKey: ["agent-profile", tid],
    queryFn: () => api<AgentProfile>(`/tenants/${tid}/agent/profile`),
    refetchInterval: 10_000,
    retry: false,
  });
  const set = useMutation({
    mutationFn: (b: { state: string; reason?: string }) => api<{ pending: boolean; state: string }>(`/tenants/${tid}/agent/state`, { method: "PUT", body: b }),
    onSuccess: (r) => {
      if (r.pending) toast.message("Your status changes when the current call ends");
      qc.invalidateQueries({ queryKey: ["agent-profile", tid] });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const since = useMemo(() => (p.data?.agent?.since ? relative(p.data.agent.since) : null), [p.data?.agent?.since]);

  // Not part of the contact center: show nothing at all (no call-center controls).
  if (p.isSuccess && !p.data.eligible) return null;
  if (p.isPending) return <Card><CardBody><Skeleton className="h-28" /></CardBody></Card>;
  if (p.isError) {
    return (
      <Card>
        <CardHeader title="Call center" />
        <CardBody><ErrorBox e={p.error} onRetry={() => p.refetch()} /></CardBody>
      </Card>
    );
  }
  const a = p.data.agent!;
  const st = STATE_LABEL[a.state ?? ""] ?? { label: a.state ?? "Unknown", tone: "neutral" as const };
  return (
    <Card data-testid="call-center">
      <CardHeader title={<span className="inline-flex items-center gap-2"><Headset className="h-4 w-4" />Call center</span>} description={`${a.answered_today} answered today`} />
      <CardBody className="space-y-4">
        <div className="flex flex-wrap items-center gap-2" aria-live="polite">
          <Badge tone={st.tone} data-testid="agent-state">{a.state === "away" ? agentStatus("away", a.reason).en : st.label}</Badge>
          {a.state === "away" && <span lang="ar" dir="rtl" className="text-[12px] text-muted-fg">{agentStatus("away", a.reason).ar}</span>}
          {since && <span className="text-[12px] text-muted-fg">since {since}</span>}
          {a.pending_state && <Badge tone="info">Next: {STATE_LABEL[a.pending_state]?.label ?? a.pending_state}</Badge>}
          {!a.enabled && <Badge tone="danger">Disabled by your supervisor</Badge>}
        </div>
        {a.state === "wrap_up" && (
          <Button className="w-full" variant="success" loading={set.isPending} onClick={() => set.mutate({ state: "available" })} data-testid="finish-wrapup">
            Finish wrap-up
          </Button>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Button variant={a.state === "available" || a.state === "away" ? "success" : "secondary"} aria-pressed={a.state === "available"} disabled={!a.enabled || set.isPending} onClick={() => set.mutate({ state: "available" })} data-testid="agent-available">{a.state === "away" ? "Go available" : "Available"}</Button>
          <Button variant="secondary" aria-pressed={a.state === "logged_out"} disabled={set.isPending} onClick={() => set.mutate({ state: "logged_out" })}>Log out</Button>
        </div>
        <div className="flex gap-2">
          <label htmlFor="away-reason" className="sr-only">Away reason</label>
          <select id="away-reason" value={reason} onChange={(e) => setReason(e.target.value as typeof reason)} className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-card px-2 text-[13px]">
            {AWAY_CHOICES.map((r) => <option key={r.id} value={r.id}>{r.en} · {r.ar}</option>)}
          </select>
          <Button variant="secondary" aria-pressed={a.state === "away"} disabled={set.isPending} onClick={() => set.mutate({ state: "away", reason })}>Away</Button>
        </div>
        <div>
          <div className="mb-1.5 text-[12px] font-medium uppercase tracking-wide text-muted-fg">Your queues</div>
          {p.data.queues_unavailable ? (
            <p className="text-[12.5px] text-muted-fg">Queue names are not available right now.</p>
          ) : (p.data.queues ?? []).length === 0 ? (
            <p className="text-[12.5px] text-muted-fg">You are not in any queue yet.</p>
          ) : (
            <ul className="space-y-1" data-testid="agent-queues">
              {p.data.queues!.map((q) => (
                <li key={q.id} className="flex items-center justify-between rounded-md bg-muted/60 px-2.5 py-1.5 text-[13px]">
                  <span className="truncate">{q.display_name || q.name}</span>
                  {q.number && <span className="font-mono text-[12px] text-muted-fg">{q.number}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardBody>
    </Card>
  );
}
