import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Bell, Ear, Hourglass, Megaphone, MessageSquareText, PhoneIncoming, PhoneMissed, Timer, Users, Volume2 } from "lucide-react";
import { useTenantId } from "@/lib/session";
import { useLive, useNow, type LiveAgent, type LiveCall, type Segment, type Suggestion } from "@/lib/live";
import { api, errorText, post } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Avatar, EmptyState, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Tip } from "@/components/ui/tooltip";
import { LANG_LABEL, LiveIndicator, SentimentBar, StateChip, STATE_META } from "@/components/live";
import { cn } from "@/lib/cn";
import { duration, phone, shortDuration, time } from "@/lib/format";

const SLA_TARGET = 80;

export function WallboardPage() {
  const tid = useTenantId();
  const { live, status, simulated, lag, onEvent } = useLive(tid);
  const now = useNow();
  const [openCall, setOpenCall] = useState<string | null>(null);

  if (!live) {
    return (
      <div className="px-6 py-8">
        <div className="grid gap-4 sm:grid-cols-3 xl:grid-cols-6">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-[104px] rounded-xl" />)}</div>
        <Skeleton className="mt-5 h-80 rounded-xl" />
      </div>
    );
  }

  const queues = [...live.queues.values()].sort((a, b) => a.name.localeCompare(b.name));
  const agents = [...live.agents.values()].sort((a, b) => a.extension.localeCompare(b.extension));
  const calls = [...live.calls.values()].filter((c) => c.state !== "ended");
  const waiting = calls.filter((c) => c.state === "queued");
  const longest = waiting.reduce((m, c) => Math.max(m, now - (c.queued_at ?? c.started_at)), 0);
  const tot = queues.reduce(
    (a, q) => ({ offered: a.offered + q.offered, answered: a.answered + q.answered, abandoned: a.abandoned + q.abandoned, sla: a.sla + q.answered_in_sla, handle: a.handle + q.handle_seconds }),
    { offered: 0, answered: 0, abandoned: 0, sla: 0, handle: 0 },
  );
  const sl = tot.answered + tot.abandoned ? Math.round((tot.sla / (tot.answered + tot.abandoned)) * 100) : null;
  const aht = tot.answered ? tot.handle / tot.answered : 0;
  const staffed = agents.filter((a) => a.state !== "offline" && a.state !== "away");
  const available = agents.filter((a) => a.state === "available");
  const talking = calls.filter((c) => c.state === "talking" || c.state === "held").sort((a, b) => (a.sentiment ?? 0) - (b.sentiment ?? 0));

  return (
    <div className="px-6 py-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">Live wallboard</h1>
          <p className="text-[13px] text-muted-fg">Queues, agents and AI alerts in real time. Today since midnight.</p>
        </div>
        <div className="flex items-center gap-3">
          <LiveIndicator status={status} lag={lag} simulated={simulated} />
          <span className="font-mono text-[13px] tabular text-muted-fg">{time(now)}</span>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Waiting now" value={waiting.length} icon={<Hourglass />} tone={waiting.length > 3 ? "danger" : waiting.length > 0 ? "warning" : "success"} sub={waiting.length ? `Longest ${duration(longest / 1000)}` : "No one waiting"} />
        <Kpi
          label="Service level"
          value={sl === null ? "–" : `${sl}%`}
          icon={<Timer />}
          tone={sl === null || sl >= SLA_TARGET ? "success" : sl >= SLA_TARGET - 10 ? "warning" : "danger"}
          sub={<SlaBar value={sl} />}
        />
        <Kpi label="Answered" value={tot.answered} icon={<PhoneIncoming />} tone="info" sub={`of ${tot.offered} offered`} />
        <Kpi label="Abandoned" value={tot.abandoned} icon={<PhoneMissed />} tone={tot.offered && tot.abandoned / tot.offered > 0.05 ? "danger" : "neutral"} sub={tot.offered ? `${((tot.abandoned / tot.offered) * 100).toFixed(1)}% of offered` : "–"} />
        <Kpi label="Avg handle time" value={tot.answered ? shortDuration(aht) : "–"} icon={<MessageSquareText />} tone="neutral" sub="Talk time per answered call" />
        <Kpi label="Agents available" value={`${available.length}/${staffed.length}`} icon={<Users />} tone={available.length ? "success" : "warning"} sub={`${agents.filter((a) => a.state === "busy").length} on calls`} />
      </div>

      <div className="mt-5 grid gap-5 2xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-5">
          <Card>
            <CardHeader title="Queues" description={`Service level is the share of calls answered within 20 seconds (target ${SLA_TARGET}%).`} />
            <div className="mt-3">
              <Table>
                <thead><tr><Th>Queue</Th><Th className="text-right">Waiting</Th><Th className="text-right">Longest wait</Th><Th className="text-right">Offered</Th><Th className="text-right">Answered</Th><Th className="text-right">Abandoned</Th><Th>Service level</Th><Th className="text-right">Avg handle</Th></tr></thead>
                <tbody>
                  {queues.length === 0 && <tr><Td colSpan={8} className="py-8 text-center text-muted-fg">No queue activity yet today.</Td></tr>}
                  {queues.map((q) => {
                    const qsl = q.answered + q.abandoned ? Math.round((q.answered_in_sla / (q.answered + q.abandoned)) * 100) : null;
                    const wait = q.longest_wait_since ? (now - q.longest_wait_since) / 1000 : 0;
                    return (
                      <tr key={q.name}>
                        <Td className="font-medium">{q.name}</Td>
                        <Td className="text-right tabular"><span className={cn("inline-flex min-w-7 justify-center rounded-md px-1.5 py-0.5 font-semibold", q.waiting > 2 ? "bg-danger/10 text-danger" : q.waiting > 0 ? "bg-warning/10 text-warning" : "text-muted-fg")}>{q.waiting}</span></Td>
                        <Td className={cn("text-right tabular", wait > 30 ? "font-semibold text-danger" : "text-muted-fg")}>{q.waiting ? duration(wait) : "–"}</Td>
                        <Td className="text-right tabular">{q.offered}</Td>
                        <Td className="text-right tabular">{q.answered}</Td>
                        <Td className="text-right tabular">{q.abandoned}</Td>
                        <Td><div className="flex items-center gap-2"><SlaBar value={qsl} className="w-24" /><span className="w-10 text-right text-[12.5px] font-medium tabular">{qsl === null ? "–" : `${qsl}%`}</span></div></Td>
                        <Td className="text-right tabular text-muted-fg">{q.answered ? shortDuration(q.handle_seconds / q.answered) : "–"}</Td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            </div>
          </Card>

          <Card>
            <CardHeader
              title="Agents"
              description="Click an agent on a call to see the live transcript, then listen, whisper or barge."
              action={
                <div className="hidden flex-wrap gap-3 text-[12px] text-muted-fg md:flex">
                  {(["available", "ringing", "busy", "wrap_up", "away"] as const).map((s) => (
                    <span key={s} className="inline-flex items-center gap-1.5"><span className={cn("h-2 w-2 rounded-full", STATE_META[s].dot)} />{STATE_META[s].label} <b className="font-semibold text-fg tabular">{agents.filter((a) => a.state === s).length}</b></span>
                  ))}
                </div>
              }
            />
            <CardBody>
              {agents.length === 0 ? (
                <EmptyState icon={<Users />} title="No agents signed in" className="py-8" />
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {agents.map((a) => <AgentTile key={a.extension} a={a} call={a.call_uuid ? live.calls.get(a.call_uuid) : undefined} now={now} onOpen={setOpenCall} />)}
                </div>
              )}
            </CardBody>
          </Card>
        </div>

        <div className="space-y-5">
          <Card>
            <CardHeader title="AI alerts" description="Raised by the supervisor AI while calls are in progress." action={<Bell className="h-4 w-4 text-muted-fg" />} />
            <CardBody className="max-h-[360px] space-y-2 overflow-y-auto scroll-thin">
              {live.alerts.length === 0 && <p className="py-6 text-center text-[13px] text-muted-fg">No alerts. All calls look healthy.</p>}
              {live.alerts.slice(0, 12).map((al) => (
                <button
                  key={al.id}
                  onClick={() => al.call_uuid && live.calls.get(al.call_uuid)?.state !== "ended" && live.calls.has(al.call_uuid) && setOpenCall(al.call_uuid)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-lg border p-3 text-left animate-slide-up",
                    al.severity === "critical" ? "border-danger/30 bg-danger/[0.04]" : al.severity === "warning" ? "border-warning/30 bg-warning/[0.05]" : "border-border bg-subtle",
                  )}
                >
                  <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", al.severity === "critical" ? "text-danger" : al.severity === "warning" ? "text-warning" : "text-info")} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium leading-snug">{al.message}</span>
                    <span className="mt-0.5 block text-[11.5px] text-muted-fg">{al.severity === "critical" ? "Critical" : al.severity === "warning" ? "Warning" : "Info"} · {time(al.at)}</span>
                  </span>
                </button>
              ))}
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Customer sentiment" description="Live calls, most negative first." />
            <CardBody className="space-y-1">
              {talking.length === 0 && <p className="py-6 text-center text-[13px] text-muted-fg">No calls in progress.</p>}
              {talking.slice(0, 10).map((c) => {
                const agent = c.agent_extension ? live.agents.get(c.agent_extension) : undefined;
                return (
                  <button key={c.call_uuid} onClick={() => setOpenCall(c.call_uuid)} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-subtle">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 truncate text-[13px] font-medium">{c.caller_name ?? phone(c.caller_id_number)}<Badge className="px-1 py-0 text-[10px]">{LANG_LABEL[c.language] ?? c.language}</Badge></div>
                      <div className="truncate text-[12px] text-muted-fg">{agent?.name ?? c.agent_extension} · {c.topic ?? c.queue} · {duration((now - (c.answered_at ?? c.started_at)) / 1000)}</div>
                    </div>
                    <SentimentBar score={c.sentiment} />
                  </button>
                );
              })}
            </CardBody>
          </Card>
        </div>
      </div>

      <MonitorDialog tid={tid} uuid={openCall} onClose={() => setOpenCall(null)} call={openCall ? live.calls.get(openCall) : undefined} agent={openCall ? live.agents.get(live.calls.get(openCall)?.agent_extension ?? "") : undefined} onEvent={onEvent} />
    </div>
  );
}

function Kpi({ label, value, sub, icon, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; icon: React.ReactNode; tone: "success" | "warning" | "danger" | "info" | "neutral" }) {
  const t = { success: "text-success bg-success/10", warning: "text-warning bg-warning/10", danger: "text-danger bg-danger/10", info: "text-info bg-info/10", neutral: "text-muted-fg bg-muted" }[tone];
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-card">
      <div className="flex items-center justify-between">
        <span className="text-[12.5px] font-medium text-muted-fg">{label}</span>
        <span className={cn("flex h-7 w-7 items-center justify-center rounded-lg [&>svg]:h-4 [&>svg]:w-4", t)}>{icon}</span>
      </div>
      <div className="mt-2 text-[28px] font-semibold leading-none tracking-tight tabular">{value}</div>
      <div className="mt-2 text-[12px] text-muted-fg">{sub}</div>
    </div>
  );
}

function SlaBar({ value, className }: { value: number | null; className?: string }) {
  const tone = value === null ? "bg-st-offline" : value >= SLA_TARGET ? "bg-success" : value >= SLA_TARGET - 10 ? "bg-warning" : "bg-danger";
  return (
    <span className={cn("relative block h-1.5 w-full overflow-hidden rounded-full bg-muted", className)} role="meter" aria-valuenow={value ?? 0} aria-valuemin={0} aria-valuemax={100} aria-label="Service level">
      <span className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-500", tone)} style={{ width: `${value ?? 0}%` }} />
      <span className="absolute inset-y-0 w-0.5 bg-fg/40" style={{ left: `${SLA_TARGET}%` }} />
    </span>
  );
}

function AgentTile({ a, call, now, onOpen }: { a: LiveAgent; call?: LiveCall; now: number; onOpen: (uuid: string) => void }) {
  const onCall = !!call && (a.state === "busy" || a.state === "ringing");
  const canOpen = !!call && a.state === "busy";
  const body = (
    <>
      <div className="flex items-center gap-3">
        <div className="relative">
          <Avatar name={a.name} size={36} />
          <span className={cn("absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full ring-2 ring-card", STATE_META[a.state].dot)} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-medium">{a.name}</div>
          <div className="text-[12px] text-muted-fg">Ext {a.extension} · {a.handled} handled</div>
        </div>
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <StateChip state={a.state} />
        <span className="font-mono text-[12px] tabular text-muted-fg">{duration((now - a.since) / 1000)}</span>
      </div>
      {onCall && call && (
        <div className="mt-3 border-t border-border pt-2.5">
          <div className="truncate text-[12.5px]"><span className="text-muted-fg">With</span> <span className="font-medium">{call.caller_name ?? phone(call.caller_id_number)}</span></div>
          <div className="mt-1 flex items-center justify-between gap-2">
            <span className="truncate text-[12px] text-muted-fg">{call.topic ?? call.queue}</span>
            {a.state === "busy" && <SentimentBar score={call.sentiment} />}
          </div>
        </div>
      )}
    </>
  );
  const cls = cn("rounded-xl border bg-card p-3.5 text-left transition-all", a.state === "ringing" ? "border-st-ringing/50 animate-ring" : "border-border", a.state === "offline" && "opacity-60");
  return canOpen && call ? (
    <button className={cn(cls, "hover:border-primary/40 hover:shadow-pop")} onClick={() => onOpen(call.call_uuid)}>{body}</button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

function MonitorDialog({ tid, uuid, call, agent, onClose, onEvent }: {
  tid: string;
  uuid: string | null;
  call?: LiveCall;
  agent?: LiveAgent;
  onClose: () => void;
  onEvent: (fn: (e: import("@server/events/types").Envelope) => void) => () => void;
}) {
  const [segs, setSegs] = useState<Segment[]>([]);
  const [sugs, setSugs] = useState<Suggestion[]>([]);
  const [mode, setMode] = useState<string | null>(null);
  const now = useNow();

  useEffect(() => {
    if (!uuid) return;
    setSegs([]);
    setSugs([]);
    setMode(null);
    api<{ transcript: Segment[]; suggestions: Suggestion[] }>(`/tenants/${tid}/live/calls/${uuid}`).then((d) => { setSegs(d.transcript); setSugs(d.suggestions); }).catch(() => {});
    return onEvent((e) => {
      const d = e.data as Record<string, any>;
      if (d.call_uuid !== uuid) return;
      if (e.type === "zc.call.transcript_segment") setSegs((s) => [...s, { at: Date.parse(e.time), speaker: d.speaker, text: d.text, lang: d.lang }]);
      if (e.type === "zc.ai.suggestion_made") setSugs((s) => [{ id: e.id, at: Date.parse(e.time), kind: d.kind, title: d.title, text: d.text }, ...s]);
    });
  }, [uuid, tid]); // eslint-disable-line react-hooks/exhaustive-deps

  const transcript = useMemo(() => segs.slice(-14), [segs]);

  async function monitor(m: "listen" | "whisper" | "barge") {
    try {
      await post(`/tenants/${tid}/live/monitor`, { call_uuid: uuid, mode: m });
      setMode(m);
      toast.success(m === "listen" ? "Listening in. The agent and caller cannot hear you." : m === "whisper" ? "Whispering. Only the agent can hear you." : "Barged in. Everyone can hear you.");
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  return (
    <Dialog
      open={!!uuid}
      onOpenChange={(v) => !v && onClose()}
      wide
      title={call ? `${call.caller_name ?? phone(call.caller_id_number)} with ${agent?.name ?? call.agent_extension ?? "queue"}` : "Call"}
      description={call ? `${call.queue ?? ""} · ${call.topic ?? ""} · ${call.state === "ended" ? "Call ended" : duration((now - (call.answered_at ?? call.started_at)) / 1000)}` : undefined}
      footer={
        call && call.state !== "ended" ? (
          <div className="flex w-full flex-wrap items-center gap-2">
            <span className="mr-auto text-[12px] text-muted-fg">{mode ? `Mode: ${mode}` : "Join the call"}</span>
            <Tip label="Hear the call without being heard"><Button variant={mode === "listen" ? "primary" : "secondary"} onClick={() => monitor("listen")}><Ear className="h-4 w-4" />Listen</Button></Tip>
            <Tip label="Speak to the agent only"><Button variant={mode === "whisper" ? "primary" : "secondary"} onClick={() => monitor("whisper")}><Volume2 className="h-4 w-4" />Whisper</Button></Tip>
            <Tip label="Join so everyone hears you"><Button variant={mode === "barge" ? "danger" : "outlineDanger"} onClick={() => monitor("barge")}><Megaphone className="h-4 w-4" />Barge</Button></Tip>
          </div>
        ) : undefined
      }
    >
      <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_220px]">
        <div>
          <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-muted-fg">
            <span>Live transcript</span>
            {call && <SentimentBar score={call.sentiment} />}
          </div>
          <div className="h-[300px] space-y-2 overflow-y-auto rounded-xl border border-border bg-subtle p-3 scroll-thin">
            {transcript.length === 0 && <p className="py-10 text-center text-[13px] text-muted-fg">Waiting for speech…</p>}
            {transcript.map((s, i) => (
              <div key={i} className={cn("flex", s.speaker === "agent" ? "justify-end" : "justify-start")}>
                <div dir="auto" className={cn("max-w-[85%] rounded-xl px-3 py-2 text-[13px]", s.speaker === "agent" ? "bg-primary text-primary-fg" : "border border-border bg-card")}>{s.text}</div>
              </div>
            ))}
          </div>
        </div>
        <div>
          <div className="mb-2 text-[12px] font-medium text-muted-fg">AI suggestions shown to the agent</div>
          <div className="space-y-2">
            {sugs.length === 0 && <p className="text-[12.5px] text-muted-fg">None yet.</p>}
            {sugs.slice(0, 3).map((s) => (
              <div key={s.id} className="rounded-lg border border-border p-2.5">
                <div className="text-[12.5px] font-medium">{s.title}</div>
                <div className="mt-0.5 text-[12px] text-muted-fg">{s.text}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
