import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ClipboardList, Search, Settings2, TriangleAlert, Users } from "lucide-react";
import { useMe, useTenantId } from "@/lib/session";
import { useLive, useNow } from "@/lib/live";
import { api, errorText } from "@/lib/api";
import { inView, teamRows, whyNot, type MonitorRule, type TeamRow, type TeamView } from "@/lib/liveTeam";
import { JoinButtons, MODES, SessionBar, useJoinCall, useMonitorRule, type JoinCall } from "@/components/JoinCall";
import { LiveIndicator, StateChip, sentimentMeta } from "@/components/live";
import { EmergencyBanner } from "@/components/EmergencyBanner";
import { emergencyAlerts, type LiveMonitor, type MonitorMode } from "@server/live/projection";
import { SegmentedControl, StatusPill } from "@/components/ds";
import { Avatar, EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/cn";
import { duration, phone } from "@/lib/format";
import { displayQueue } from "@/lib/pilot";

/**
 * The live team (Phase 4): everyone signed in, what they are doing and for how long, who may need help and why,
 * and one click to listen, whisper or barge in (ADR 0060). The model is lib/liveTeam.ts.
 */
export function LiveTeamPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const { live, version, status, lag, simulated } = useLive(tid);
  const now = useNow();
  const ruleQ = useMonitorRule(tid);
  const rule = ruleQ.data;
  const join = useJoinCall(tid);
  const [view, setView] = useState<TeamView>("all");
  const [find, setFind] = useState("");
  const [dialog, setDialog] = useState<"settings" | "log" | null>(null);
  const ownExtension = me?.user.extension;

  const rows = useMemo(() => (live && rule ? teamRows(live, rule, now) : []), [live, version, rule, now]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = live && me ? [...live.monitors.values()].find((m) => m.supervisor_user_id === me.user.id) ?? null : null;
  const needle = find.trim().toLowerCase();
  const shown = rows.filter((r) => inView(r, view) && (!needle || r.agent.name.toLowerCase().includes(needle) || r.agent.extension.startsWith(needle)));
  const attention = rows.filter((r) => r.flags.length).length;
  const blocked = rule ? whyNot(rule) : null;

  if (ruleQ.isError && !rule) return <div className="p-6"><EmptyState icon={<Users />} title="The live team is not available" description={errorText(ruleQ.error)} action={<Button onClick={() => void ruleQ.refetch()}>Try again</Button>} /></div>;
  return (
    <div className="space-y-4 p-5" data-testid="live-team">
      <PageHeader
        title="Live team"
        description="Who is doing what right now, who may need help, and one click to coach them on the call."
        actions={<>
          <LiveIndicator status={status} lag={lag} simulated={simulated} />
          <Button variant="secondary" size="sm" onClick={() => setDialog("log")}><ClipboardList className="h-4 w-4" />Who listened</Button>
          <Button variant="secondary" size="sm" onClick={() => setDialog("settings")} disabled={!rule}><Settings2 className="h-4 w-4" />Settings</Button>
        </>}
      />
      {live && <EmergencyBanner alerts={emergencyAlerts(live.alerts, now)} />}
      {mine && rule && live && (
        <SessionBar rule={rule} mine={mine} agentName={live.agents.get(mine.agent_extension)?.name ?? `Extension ${mine.agent_extension}`} call={live.calls.get(mine.call_id)} join={join} ownExtension={ownExtension} />
      )}
      {blocked && <p className="rounded-[12px] border border-border bg-subtle px-4 py-2.5 text-[13px]" data-testid="monitor-off">{blocked}</p>}

      <div className="flex flex-wrap items-center gap-3">
        <div className="max-w-full overflow-x-auto scroll-thin">
          <SegmentedControl<TeamView> label="Show" value={view} onChange={setView} options={[
            { value: "all", label: `Everyone (${rows.length})` },
            { value: "attention", label: `Needs attention (${attention})` },
            { value: "calls", label: `On calls (${rows.filter((r) => r.call).length})` },
            { value: "away", label: `Away (${rows.filter((r) => r.agent.state === "away").length})` },
          ]} />
        </div>
        <div className="relative w-full sm:ml-auto sm:w-60">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" aria-hidden />
          <Input value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find an agent" placeholder="Name or extension" className="pl-8" />
        </div>
      </div>

      <Card className="relative overflow-hidden">
        {!live || !rule ? <div className="space-y-2 p-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-14" />)}</div>
          : shown.length === 0 ? (
            <EmptyState icon={<Users />} title={rows.length === 0 ? "Nobody is signed in" : view === "attention" ? "Nobody needs attention" : "Nobody to show"}
              description={rows.length === 0 ? "Agents appear here when they go available, away or on a call." : view === "attention" ? "No call is at risk, and nobody has been on a call, away or in wrap-up for too long." : "Change the filter or the search."} />
          ) : (
            <Table aria-label="Agents">
              <thead><tr><Th>Agent</Th><Th>State</Th><Th>Current call</Th><Th>Needs attention</Th><Th><span className="sr-only">Join the call</span></Th></tr></thead>
              <tbody>{shown.map((r) => <Row key={r.agent.extension} r={r} rule={rule} mine={mine} join={join} ownExtension={ownExtension} />)}</tbody>
            </Table>
          )}
      </Card>
      <p className="text-[12px] text-muted-fg">
        "Needs attention" uses the customer's words in the live transcript, alerts from the supervisor AI, and time. Nobody's feelings are read from their voice.
      </p>

      {rule && dialog === "settings" && <SettingsDialog tid={tid} rule={rule} onClose={() => setDialog(null)} />}
      {dialog === "log" && <LogDialog tid={tid} onClose={() => setDialog(null)} />}
    </div>
  );
}

function Row({ r, rule, mine, join, ownExtension }: { r: TeamRow; rule: MonitorRule; mine: LiveMonitor | null; join: JoinCall; ownExtension: string | null | undefined }) {
  const { agent: a, call } = r;
  const urgent = r.flags.some((f) => f.urgent);
  const others = r.monitors.filter((m) => m.id !== mine?.id && m.state !== "ringing");
  return (
    <tr data-testid={`agent-${a.extension}`} className={cn(urgent && "bg-danger/[0.04]")}>
      <Td>
        <div className="flex min-w-[150px] items-center gap-2.5">
          <Avatar name={a.name} size={32} />
          <div className="min-w-0"><div className="truncate font-medium" dir="auto">{a.name}</div><div className="text-[12px] text-muted-fg">Extension {a.extension}</div></div>
        </div>
      </Td>
      <Td>
        <StateChip state={a.state} reason={a.state === "away" ? a.reason ?? "other" : null} />
        <div className="mt-1 text-[12px] tabular text-muted-fg">for {duration(r.seconds)}</div>
      </Td>
      <Td>
        {call ? (
          <div className="min-w-[170px]">
            <div className="font-medium" dir="auto">{call.caller_name ?? phone(call.caller_id_number)}</div>
            <div className="text-[12px] text-muted-fg">
              {call.queue ? displayQueue(call.queue) : "Direct call"} · {call.state === "held" ? "on hold" : <span className="tabular">{duration(r.callSeconds ?? 0)}</span>}
              {call.sentiment !== null && <> · <span className={sentimentMeta(call.sentiment).tone} title="From the customer's words in the live transcript">{sentimentMeta(call.sentiment).label}</span></>}
            </div>
            {others.map((m) => <div key={m.id} className="mt-0.5 text-[12px] text-info">{m.supervisor_name} is on this call ({MODES.find((x) => x.id === m.mode)!.label.toLowerCase()})</div>)}
          </div>
        ) : <span className="text-muted-fg">None</span>}
      </Td>
      <Td>
        {r.flags.length === 0 ? <span className="text-muted-fg">No</span> : (
          <ul className="min-w-[180px] max-w-[300px] space-y-1">
            {r.flags.map((f) => (
              <li key={f.kind} className="flex items-start gap-1.5 text-[12.5px]">
                <TriangleAlert className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", f.urgent ? "text-danger" : "text-warning")} aria-label={f.urgent ? "Urgent" : "Notice"} />
                <span dir="auto">{f.text}</span>
              </li>
            ))}
          </ul>
        )}
      </Td>
      <Td>{call && <JoinButtons rule={rule} call={call} agentName={a.name} mine={mine} join={join} ownExtension={ownExtension} compact />}</Td>
    </tr>
  );
}

const REASON: Record<string, string> = {
  stopped: "Left the call", hung_up: "Hung up", call_ended: "The call ended", payment: "A payment started", replaced: "Joined another call",
  not_allowed: "No longer allowed", unregistered: "Phone not connected", no_answer: "Phone not answered", busy: "Phone busy", rejected: "Declined on the phone",
  no_reply: "Phone system did not answer", failed: "Ended for safety: the phone system did not confirm a step", lost: "The phone system no longer had it", own_call: "Own call", agent_left: "The agent had left", call_gone: "The call had ended",
};

interface Session {
  id: string; supervisor_name: string; agent_name: string | null; agent_extension: string; queue_name: string | null; modes_used: MonitorMode[]; agent_notified: boolean;
  simulated: boolean; state: string; started_at: string; joined_at: string | null; seconds: number | null; end_reason: string | null;
}

function LogDialog({ tid, onClose }: { tid: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["monitor-sessions", tid], queryFn: () => api<{ items: Session[]; days: number; everyone: boolean }>(`/tenants/${tid}/live/monitor/sessions?days=30`), staleTime: 0 });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} wide title="Who listened"
      description={q.data?.everyone === false ? "Your own sessions in the last 30 days. Administrators see everyone's." : "Every time someone joined a call in the last 30 days. Each step is also in the audit log."}>
      {q.isPending ? <Skeleton className="h-40" /> : q.isError ? <p className="text-[13px] text-danger">{errorText(q.error)}</p> : q.data.items.length === 0 ? <EmptyState title="Nobody has joined a call yet" /> : (
        <ul className="max-h-[60vh] divide-y divide-border overflow-y-auto scroll-thin" tabIndex={0} aria-label="Sessions">
          {q.data.items.map((s) => (
            <li key={s.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5 text-[13px]">
              <div>
                <p><b className="font-medium" dir="auto">{s.supervisor_name}</b> {s.joined_at ? "was on" : "tried to join"} <b className="font-medium" dir="auto">{s.agent_name ?? `extension ${s.agent_extension}`}</b>'s call</p>
                <p className="text-[12px] text-muted-fg">
                  {s.queue_name ? `${displayQueue(s.queue_name)} · ` : ""}{s.modes_used.map((m) => MODES.find((x) => x.id === m)!.label).join(", ")} · {s.agent_notified ? "agent told" : "agent not told"}{s.simulated ? " · simulated call" : ""}
                </p>
              </div>
              <div className="text-right">
                <p className="tabular">{new Date(s.started_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}{s.seconds !== null && ` · ${duration(s.seconds)}`}</p>
                <p className="text-[12px] text-muted-fg">{s.state !== "ended" ? <StatusPill tone="success" dot>On the call</StatusPill> : REASON[s.end_reason ?? ""] ?? "Not joined"}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

const WHO: Array<{ value: MonitorRule["who"]; label: string; hint: string }> = [
  { value: "supervisors", label: "Supervisors and administrators", hint: "Supervisors limited to their own queues can only join calls of those queues." },
  { value: "admins", label: "Administrators only", hint: "Supervisors see the live team but cannot join calls." },
];

function SettingsDialog({ tid, rule, onClose }: { tid: string; rule: MonitorRule; onClose: () => void }) {
  const qc = useQueryClient();
  const [s, setS] = useState({
    enabled: rule.enabled, who: rule.who, modes: rule.modes, notify_agent: rule.notify_agent, include_direct_calls: rule.include_direct_calls,
    call: String(rule.long_call_seconds / 60), away: String(rule.long_away_seconds / 60), wrap: String(rule.long_wrap_seconds / 60),
  });
  const [busy, setBusy] = useState(false);
  const ro = !rule.can_change;
  const set = (p: Partial<typeof s>) => setS((x) => ({ ...x, ...p }));
  const secs = (v: string, min: number) => { const n = Math.round(Number(v) * 60); return Number.isFinite(n) && n >= min && n <= 14_400 ? n : null; };
  const call = secs(s.call, 60), away = secs(s.away, 60), wrap = secs(s.wrap, 30);
  const bad = s.modes.length === 0 || call === null || away === null || wrap === null;

  async function save() {
    if (bad) return;
    setBusy(true);
    try {
      const r = await api<MonitorRule>(`/tenants/${tid}/live/monitor/settings`, { method: "PUT", body: {
        enabled: s.enabled, who: s.who, modes: s.modes, notify_agent: s.notify_agent, include_direct_calls: s.include_direct_calls,
        long_call_seconds: call, long_away_seconds: away, long_wrap_seconds: wrap } });
      qc.setQueryData(["monitor-rule", tid], r);
      toast.success("Saved. Anyone who may no longer listen has been taken off the call.");
      onClose();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const toggle = (id: string, label: string, hint: string, on: boolean, f: (v: boolean) => void) => (
    <div className="flex items-start justify-between gap-4">
      <label htmlFor={id} className="text-[13.5px]"><span className="font-medium">{label}</span><span className="block text-[12.5px] text-muted-fg">{hint}</span></label>
      <Switch id={id} checked={on} onCheckedChange={f} disabled={ro} />
    </div>
  );
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title="Listening to live calls" description={ro ? "Set by your administrators." : "Who may join live calls, and whether the agent is told."}
      footer={ro ? <Button variant="secondary" onClick={onClose}>Close</Button> : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => void save()} loading={busy} disabled={bad}>Save</Button></>}>
      <div className="space-y-5">
        {toggle("lm-on", "Allow listening to live calls", "Off for every company until an administrator switches it on.", s.enabled, (v) => set({ enabled: v }))}
        <fieldset disabled={ro} className="space-y-2.5">
          <legend className="mb-1 text-[13.5px] font-medium">Who may listen</legend>
          {WHO.map((o) => (
            <label key={o.value} className="flex cursor-pointer items-start gap-3 text-[13.5px]">
              <input type="radio" name="lm-who" checked={s.who === o.value} onChange={() => set({ who: o.value })} className="mt-1 h-4 w-4 accent-[hsl(var(--primary))]" />
              <span>{o.label}<span className="block text-[12.5px] text-muted-fg">{o.hint}</span></span>
            </label>
          ))}
        </fieldset>
        <fieldset disabled={ro} className="space-y-2">
          <legend className="mb-1 text-[13.5px] font-medium">What they may do</legend>
          {MODES.map((m) => (
            <label key={m.id} className="flex cursor-pointer items-start gap-3 text-[13.5px]">
              <input type="checkbox" checked={s.modes.includes(m.id)} onChange={(e) => set({ modes: MODES.map((x) => x.id).filter((x) => (x === m.id ? e.target.checked : s.modes.includes(x))) })} className="mt-1 h-4 w-4 accent-[hsl(var(--primary))]" />
              <span>{m.label}<span className="block text-[12.5px] text-muted-fg">{m.hint}</span></span>
            </label>
          ))}
          {s.modes.length === 0 && <p className="text-[12.5px] text-danger">Pick at least one.</p>}
        </fieldset>
        {toggle("lm-tell", "Tell the agent", "A short beep on their phone and a notice on their screen when someone joins.", s.notify_agent, (v) => set({ notify_agent: v }))}
        {!s.notify_agent && <p role="note" className="rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-[12.5px]">Many countries require that staff know their calls may be listened to. Check your local rules and tell your team in writing before you switch this off.</p>}
        {toggle("lm-direct", "Include direct calls", "Also calls to and from an extension that did not come through a queue. These can be private.", s.include_direct_calls, (v) => set({ include_direct_calls: v }))}
        <fieldset disabled={ro}>
          <legend className="mb-2 text-[13.5px] font-medium">Mark an agent after this many minutes</legend>
          <div className="grid grid-cols-3 gap-3">
            <Field label="On one call" htmlFor="lm-call" error={call === null ? "1 to 240" : undefined}><Input id="lm-call" inputMode="decimal" value={s.call} onChange={(e) => set({ call: e.target.value })} aria-invalid={call === null} /></Field>
            <Field label="Away" htmlFor="lm-away" error={away === null ? "1 to 240" : undefined}><Input id="lm-away" inputMode="decimal" value={s.away} onChange={(e) => set({ away: e.target.value })} aria-invalid={away === null} /></Field>
            <Field label="In wrap-up" htmlFor="lm-wrap" error={wrap === null ? "0.5 to 240" : undefined}><Input id="lm-wrap" inputMode="decimal" value={s.wrap} onChange={(e) => set({ wrap: e.target.value })} aria-invalid={wrap === null} /></Field>
          </div>
        </fieldset>
      </div>
    </Dialog>
  );
}
