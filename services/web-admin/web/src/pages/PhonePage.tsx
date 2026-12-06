import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle, BookUser, Headset, MessageCircle, Lock, Mail, MailOpen, Mic, Phone, PhoneCall, RefreshCw, Search, Settings2, Trash2, Voicemail, Volume2,
} from "lucide-react";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Avatar, EmptyState, PageHeader, Skeleton } from "@/components/ui/misc";
import { cn } from "@/lib/cn";
import { ApiError, api, del, errorText, post } from "@/lib/api";
import { duration, phone as fmtPhone, relative } from "@/lib/format";
import { usePhone } from "@/lib/phone";
import { useNow } from "@/lib/live";
import { InCall } from "@/components/phone/parts";
import { LinkExtension } from "@/components/phone/LinkExtension";
import { useMe, useTenantId } from "@/lib/session";
import { audioPrefs, canPickOutput, isTestDevice, listAudioDevices, micConstraints, micProblem, routeOutput, setAudioPrefs, type DeviceList } from "@/lib/audio";
import type { Softphone } from "@/lib/softphone";
import { linePresence, useCollab, useExtensionState, usePresence, useRegistrationsKnown } from "@/lib/collab";
import { PresenceAvatar, presenceText } from "@/components/collab/presence";
import { useOpenChat } from "@/components/collab/actions";

// ---------------------------------------------------------------------------------------------
// API shapes (routes/phone.ts)
// ---------------------------------------------------------------------------------------------

export interface DirectoryEntry { extension: string; name: string; label: string | null; is_me: boolean; user_id: string | null }
export interface VoicemailMessage {
  id: string; folder: string; created_at: string | null; read_at: string | null;
  caller_name: string | null; caller_number: string | null; duration_seconds: number; audio: boolean;
}
export interface AgentProfile {
  eligible: boolean;
  reason?: string;
  agent?: { state: string | null; reason: string | null; pending_state: string | null; since: string | null; enabled: boolean; extension: string | null; answered_today: number };
  queues?: Array<{ id: string; name: string; display_name: string | null; number: string | null }>;
  queues_unavailable?: boolean;
}

type Tab = "directory" | "voicemail" | "settings";

/** A short, honest sentence for a failed request, with the access-denied case named. */
function problemText(e: unknown): { title: string; text: string; denied: boolean } {
  if (e instanceof ApiError && (e.status === 403 || (e.status === 404 && e.code === "not_found"))) {
    return { title: "No access", text: "Your account can't open this for this company.", denied: true };
  }
  return { title: "Couldn't load", text: errorText(e), denied: false };
}

function useCall(sp: Softphone | null) {
  return (number: string, name?: string) => {
    if (!sp || !sp.enabled || sp.status !== "ready") {
      toast.error("The phone is not connected yet. Check Settings.");
      return;
    }
    try {
      sp.dial(number, name);
      toast.success(`Calling ${name ?? fmtPhone(number)}`);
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
  // ?tab=voicemail|settings opens that section (the microphone-problem toast links to settings).
  const [params, setParams] = useSearchParams();
  const asked = params.get("tab");
  const [tab, setTabState] = useState<Tab>(asked === "voicemail" || asked === "settings" ? asked : "directory");
  useEffect(() => {
    if (asked === "voicemail" || asked === "settings" || asked === "directory") setTabState(asked);
  }, [asked]);
  const setTab = (t: Tab) => {
    setTabState(t);
    if (asked) setParams({}, { replace: true });
  };
  const vm = useQuery({
    queryKey: ["voicemail", tid],
    queryFn: () => api<{ extension: string; new: number; total: number; items: VoicemailMessage[] }>(`/tenants/${tid}/me/voicemail`),
    enabled: !!me?.user.extension,
    retry: false,
    refetchInterval: 30_000,
  });

  const tabs: Array<{ id: Tab; label: string; icon: typeof Phone; badge?: number }> = [
    { id: "directory", label: "Directory", icon: BookUser },
    { id: "voicemail", label: "Voicemail", icon: Voicemail, badge: vm.data?.new },
    { id: "settings", label: "Settings", icon: Settings2 },
  ];

  const status = !me?.user.extension
    ? "No extension linked to your account"
    : reason === "no_tenant"
      ? "The phone works in your own company only"
      : !sp?.enabled
        ? "Browser phone is off"
        : sp.status === "ready"
          ? `Ready on extension ${sp.extension ?? me.user.extension}`
          : sp.status === "connecting"
            ? "Connecting…"
            : (sp.error ?? "Not connected");

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <PageHeader
        title="Phone"
        description="Call colleagues, listen to your voicemail and set up your audio."
        actions={
          <Badge tone={sp?.status === "ready" ? "success" : "warning"} data-testid="phone-status">
            <Phone className="h-3 w-3" />
            {status}
          </Badge>
        }
      />
      {reason && (
        <Card className="mb-5" data-testid="phone-setup">
          <LinkExtension tid={tid} />
        </Card>
      )}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Card>
          <div role="tablist" aria-label="Phone sections" className="flex gap-1 border-b border-border px-3 pt-3">
            {tabs.map((t, i) => (
              <button
                key={t.id}
                id={`phone-tab-${t.id}`}
                role="tab"
                type="button"
                aria-selected={tab === t.id}
                aria-controls={`phone-panel-${t.id}`}
                tabIndex={tab === t.id ? 0 : -1}
                data-testid={`phone-tab-${t.id}`}
                onClick={() => setTab(t.id)}
                onKeyDown={(e) => {
                  const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                  if (!d) return;
                  e.preventDefault();
                  const next = tabs[(i + d + tabs.length) % tabs.length]!;
                  setTab(next.id);
                  document.getElementById(`phone-tab-${next.id}`)?.focus();
                }}
                className={cn(
                  "-mb-px inline-flex items-center gap-2 rounded-t-lg border-b-2 px-3 py-2 text-[13.5px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  tab === t.id ? "border-primary text-fg" : "border-transparent text-muted-fg hover:text-fg",
                )}
              >
                <t.icon className="h-4 w-4" />
                {t.label}
                {!!t.badge && <span className="rounded-full bg-danger px-1.5 text-[11px] font-semibold text-white" aria-label={`${t.badge} new`}>{t.badge}</span>}
              </button>
            ))}
          </div>
          <div id={`phone-panel-${tab}`} role="tabpanel" aria-labelledby={`phone-tab-${tab}`} className="p-4">
            {tab === "directory" && <DirectoryPanel tid={tid} sp={sp} />}
            {tab === "voicemail" && <VoicemailPanel tid={tid} sp={sp} hasExtension={!!me?.user.extension} q={vm} />}
            {tab === "settings" && <SettingsPanel sp={sp} />}
          </div>
        </Card>
        <div className="space-y-5">
          {sp?.call && <CurrentCall sp={sp} />}
          <CallCenterCard tid={tid} />
        </div>
      </div>
    </div>
  );
}

/** The call in progress, so a call placed from the directory or voicemail stays in view here. */
function CurrentCall({ sp }: { sp: Softphone }) {
  const now = useNow();
  return (
    <Card data-testid="current-call">
      <CardHeader title={<span className="inline-flex items-center gap-2"><PhoneCall className="h-4 w-4" />Current call</span>} />
      <CardBody><InCall sp={sp} now={now} compactKeys /></CardBody>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------------------------

function DirectoryPanel({ tid, sp }: { tid: string; sp: Softphone | null }) {
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const d = useQuery({
    queryKey: ["directory", tid, term],
    queryFn: () => api<{ items: DirectoryEntry[]; truncated: boolean }>(`/tenants/${tid}/directory${term ? `?q=${encodeURIComponent(term)}` : ""}`),
    placeholderData: (prev) => prev,
    retry: false,
  });
  const call = useCall(sp);
  const people = (d.data?.items ?? []).filter((x) => !x.is_me);
  const ready = !!sp && sp.enabled && sp.status === "ready" && !sp.call;
  // Results are current only when they answer what is typed now (not the debounced or previous search).
  const current = term === q.trim() && !d.isPlaceholderData && !d.isFetching && d.isSuccess;
  // Enter before the results for the typed query arrive waits for them, so it never calls the
  // first match of an older search. No match: nothing is called.
  const [pending, setPending] = useState<string | null>(null);
  const callFirst = () => {
    if (people[0]) call(people[0].extension, people[0].name);
  };
  useEffect(() => {
    if (pending === null) return;
    if (d.isError) return setPending(null);
    if (!current || term !== pending) return;
    setPending(null);
    callFirst();
  }, [pending, current, term, d.isError]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-3">
      <label htmlFor="dir-search" className="sr-only">Search the directory</label>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
        <Input
          id="dir-search"
          type="search"
          autoComplete="off"
          value={q}
          onChange={(e) => { setQ(e.target.value); setPending(null); }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (current) callFirst();
              else {
                setPending(q.trim());
                setTerm(q.trim()); // skip the debounce
              }
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              (document.querySelector("[data-dir-call]") as HTMLElement | null)?.focus();
            }
          }}
          placeholder="Name or extension (Enter calls the first match)"
          className="h-10 pl-9"
          data-testid="dir-search"
        />
      </div>
      {!ready && sp?.call == null && (
        <p className="text-[12.5px] text-muted-fg">Calling needs the phone to be connected. See the status at the top.</p>
      )}
      {d.isPending ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading the directory">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12" />)}
        </div>
      ) : d.isError ? (
        <ErrorBox e={d.error} onRetry={() => d.refetch()} />
      ) : people.length === 0 ? (
        <EmptyState icon={<BookUser className="h-5 w-5" />} title={term ? "No one matches" : "No colleagues yet"} description={term ? `Nothing for "${term}". Try a name or extension.` : "Extensions your admin adds show up here."} />
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border" aria-label="Directory" onKeyDown={(e) => rowKeys(e, "[data-dir-call]")} data-testid="dir-list">
          {people.map((p) => (
            <DirectoryRow key={p.extension} p={p} ready={ready} onCall={() => call(p.extension, p.name)} />
          ))}
        </ul>
      )}
      {d.data?.truncated && <p className="text-[12px] text-muted-fg">Showing the first {d.data.items.length}. Type more to narrow it down.</p>}
    </div>
  );
}

/** One colleague: live presence (or line state for extensions without a user), chat and call. */
function DirectoryRow({ p, ready, onCall }: { p: DirectoryEntry; ready: boolean; onCall: () => void }) {
  const c = useCollab();
  const live = usePresence(c?.enabled ? p.user_id : null);
  const line = useExtensionState(c?.enabled ? p.extension : null);
  const { open, busy } = useOpenChat();
  const regKnown = useRegistrationsKnown();
  const lineText = c?.enabled && !p.user_id ? linePresence(p.extension, line, regKnown).label : line?.state === "on_call" ? "On a call" : line?.state === "ringing" ? "Ringing" : line?.state === "on_hold" ? "On hold" : null;
  const status = live ? presenceText(live) : lineText;
  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      {c?.enabled && p.user_id ? <PresenceAvatar userId={p.user_id} name={p.name} size={32} presence={live} /> : <Avatar name={p.name} size={32} />}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-medium">{p.name}</div>
        <div className="truncate text-[12px] text-muted-fg">
          <span className="font-mono">{p.extension}</span>
          {p.label && <> · {p.label}</>}
          {status && <> · <span className={cn(line && line.state !== "idle" && "text-rose-600 dark:text-rose-400")}>{status}</span></>}
        </div>
      </div>
      {c?.enabled && p.user_id && (
        <Button size="sm" variant="ghost" loading={busy} aria-label={`Chat with ${p.name}`} onClick={() => void open(p.user_id!)}>
          <MessageCircle className="h-3.5 w-3.5" />Chat
        </Button>
      )}
      <Button size="sm" variant="secondary" data-dir-call="" aria-label={`Call ${p.name}, extension ${p.extension}`} disabled={!ready} onClick={onCall}>
        <PhoneCall className="h-3.5 w-3.5" />Call
      </Button>
    </li>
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
    return <div className="space-y-2" aria-busy="true" aria-label="Loading voicemail">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14" />)}</div>;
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
              {open === m.id && (
                <div className="mt-2 pl-7">
                  {m.audio ? (
                    // eslint-disable-next-line jsx-a11y/media-has-caption
                    <audio controls autoPlay preload="none" className="h-9 w-full" src={`/api/v1/tenants/${tid}/me/voicemail/${m.id}/audio`} aria-label={`Voicemail from ${who}`} data-testid="vm-audio" />
                  ) : (
                    <p className="text-[12.5px] text-muted-fg">This message has no audio.</p>
                  )}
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

function SettingsPanel({ sp }: { sp: Softphone | null }) {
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
const AWAY_REASONS = ["break", "lunch", "meeting", "training", "outbound", "other"] as const;

function CallCenterCard({ tid }: { tid: string }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState<(typeof AWAY_REASONS)[number]>("break");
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
          <Badge tone={st.tone} data-testid="agent-state">{st.label}{a.state === "away" && a.reason ? ` (${a.reason})` : ""}</Badge>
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
          <Button variant={a.state === "available" ? "success" : "secondary"} aria-pressed={a.state === "available"} disabled={!a.enabled || set.isPending} onClick={() => set.mutate({ state: "available" })} data-testid="agent-available">Available</Button>
          <Button variant="secondary" aria-pressed={a.state === "logged_out"} disabled={set.isPending} onClick={() => set.mutate({ state: "logged_out" })}>Log out</Button>
        </div>
        <div className="flex gap-2">
          <label htmlFor="away-reason" className="sr-only">Away reason</label>
          <select id="away-reason" value={reason} onChange={(e) => setReason(e.target.value as typeof reason)} className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-card px-2 text-[13px] capitalize">
            {AWAY_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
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
