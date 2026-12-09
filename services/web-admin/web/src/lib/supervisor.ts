import type { AgentState, LiveAgent, LiveCall, QueueStat } from "@server/live/projection";

/**
 * Pure logic behind the supervisor dashboard (pages/live/SupervisorPage.tsx), kept apart so it can be
 * unit tested. Every figure comes from the live projection (ACD queue.stats_updated and agent events,
 * pbx-control call events) or the ACD's queue settings; nothing here is estimated or made up. When a
 * figure can't be worked out (no calls yet), it is null and the page shows a dash.
 */

/** Service level the page colours against. Queues store only the answer-time threshold, not a goal. */
export const SL_TARGET_PCT = 80;
/** Rules for "Needs attention" (shown on the page so people know why something is listed). */
export const RULES = {
  /** Service level and abandon rules wait for this many finished calls, so one early call can't trip them. */
  minSample: 10,
  abandonPct: 10,
  /** Longest wait over the queue's threshold is a warning; over this many times it, critical. */
  waitCriticalFactor: 3,
  wrapUpSeconds: 180,
  ringingSeconds: 30,
  /** AI alerts older than this drop off the list. */
  alertMinutes: 15,
} as const;

export interface QueueRow {
  key: string;
  id?: string;
  name: string;
  waiting: number;
  longestWaitSec: number | null;
  offered: number;
  answered: number;
  abandoned: number;
  /** Answered within threshold ÷ (answered + abandoned); the ACD's own figure when it sends one. */
  slPct: number | null;
  slSeconds: number;
  abandonPct: number | null;
  avgTalkSec: number | null;
  /** Members of the queue (ACD settings), or null when membership is not known. */
  members: { total: number; available: number; staffed: number } | null;
}

export interface Totals {
  waiting: number;
  longestWaitSec: number | null;
  offered: number;
  answered: number;
  abandoned: number;
  slPct: number | null;
  abandonPct: number | null;
  avgTalkSec: number | null;
}

const STAFFED = (s: AgentState) => s !== "offline" && s !== "away";

export function pct(n: number, d: number): number | null {
  return d > 0 ? (n / d) * 100 : null;
}

/** queueKey -> extensions of its members, from the ACD's queues and agents (members are agent ids). */
export function membership(queues: Array<{ id: string; members?: string[] }>, agents: Array<{ id: string; extension: string | null }>): Map<string, Set<string>> {
  const extById = new Map(agents.filter((a) => a.extension).map((a) => [a.id, a.extension!]));
  const out = new Map<string, Set<string>>();
  for (const q of queues) out.set(q.id, new Set((q.members ?? []).map((id) => extById.get(id)).filter((x): x is string => !!x)));
  return out;
}

export function queueRows(queues: Map<string, QueueStat>, agents: LiveAgent[], now: number, members: Map<string, Set<string>> | null): QueueRow[] {
  const rows: QueueRow[] = [];
  for (const [key, q] of queues) {
    const finished = q.answered + q.abandoned;
    const own = q.id && members ? members.get(q.id) : undefined;
    const mine = own ? agents.filter((a) => own.has(a.extension)) : null;
    rows.push({
      key,
      id: q.id,
      name: q.name,
      waiting: q.waiting,
      longestWaitSec: q.waiting && q.longest_wait_since ? Math.max(0, (now - q.longest_wait_since) / 1000) : null,
      offered: q.offered,
      answered: q.answered,
      abandoned: q.abandoned,
      slPct: q.service_level_pct != null ? q.service_level_pct : pct(q.answered_in_sla, finished),
      slSeconds: q.sla_seconds,
      abandonPct: pct(q.abandoned, q.offered),
      avgTalkSec: q.answered ? q.handle_seconds / q.answered : null,
      members: own && mine ? { total: own.size, available: mine.filter((a) => a.state === "available").length, staffed: mine.filter((a) => STAFFED(a.state)).length } : null,
    });
  }
  // Most urgent first: callers waiting longest, then most waiting, then by name.
  return rows.sort((a, b) => (b.longestWaitSec ?? -1) - (a.longestWaitSec ?? -1) || b.waiting - a.waiting || a.name.localeCompare(b.name));
}

/** Totals across the given queue rows, weighted by calls (not an average of percentages). */
export function totals(rows: QueueRow[], queues: Map<string, QueueStat>): Totals {
  let inSla = 0;
  let finished = 0;
  let talk = 0;
  const t = { waiting: 0, longestWaitSec: null as number | null, offered: 0, answered: 0, abandoned: 0 };
  for (const r of rows) {
    const q = queues.get(r.key);
    t.waiting += r.waiting;
    if (r.longestWaitSec !== null) t.longestWaitSec = Math.max(t.longestWaitSec ?? 0, r.longestWaitSec);
    t.offered += r.offered;
    t.answered += r.answered;
    t.abandoned += r.abandoned;
    if (q) {
      inSla += q.answered_in_sla;
      finished += q.answered + q.abandoned;
      talk += q.handle_seconds;
    }
  }
  return { ...t, slPct: pct(inSla, finished), abandonPct: pct(t.abandoned, t.offered), avgTalkSec: t.answered ? talk / t.answered : null };
}

export type Severity = "critical" | "warning" | "info";
export interface Attention {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  /** What the item points at, so the page can offer the right action. */
  target: { kind: "queue"; key: string; id?: string } | { kind: "agent"; extension: string } | { kind: "call"; call_uuid: string };
}

/**
 * What a supervisor should look at now, most severe first. Each item names the rule that raised it.
 * `alerts` are AI alerts from conv-intel (live.alerts); `calls` lets them be tied to calls still running.
 */
export function attention(
  rows: QueueRow[],
  agents: LiveAgent[],
  calls: Map<string, LiveCall>,
  alerts: Array<{ id: string; at: number; severity: Severity; message: string; call_uuid?: string; agent_extension?: string }>,
  now: number,
): Attention[] {
  const out: Attention[] = [];
  const availableAnywhere = agents.some((a) => a.state === "available");
  for (const r of rows) {
    const target = { kind: "queue" as const, key: r.key, id: r.id };
    if (r.waiting > 0) {
      const none = r.members ? r.members.available === 0 : !availableAnywhere;
      if (none) {
        out.push({
          id: `q-noagent-${r.key}`, severity: "critical", target,
          title: `${r.name}: ${r.waiting} waiting, no agent available`,
          detail: r.members ? `${r.members.staffed} of ${r.members.total} members signed in, none available.` : "No agent is available right now.",
        });
      }
      if (r.longestWaitSec !== null && r.longestWaitSec > r.slSeconds) {
        out.push({
          id: `q-wait-${r.key}`, severity: r.longestWaitSec > r.slSeconds * RULES.waitCriticalFactor ? "critical" : "warning", target,
          title: `${r.name}: longest wait ${clock(r.longestWaitSec)}`,
          detail: `Over the queue's ${r.slSeconds} s answer threshold.`,
        });
      }
    }
    if (r.slPct !== null && r.answered + r.abandoned >= RULES.minSample && r.slPct < SL_TARGET_PCT) {
      out.push({
        id: `q-sl-${r.key}`, severity: r.slPct < SL_TARGET_PCT - 20 ? "critical" : "warning", target,
        title: `${r.name}: service level ${Math.round(r.slPct)}% today`,
        detail: `Below the ${SL_TARGET_PCT}% target (answered within ${r.slSeconds} s).`,
      });
    }
    if (r.abandonPct !== null && r.offered >= RULES.minSample && r.abandonPct > RULES.abandonPct) {
      out.push({
        id: `q-ab-${r.key}`, severity: "warning", target,
        title: `${r.name}: ${Math.round(r.abandonPct)}% abandoned today`,
        detail: `${r.abandoned} of ${r.offered} callers hung up before an agent answered (rule: over ${RULES.abandonPct}%).`,
      });
    }
  }
  for (const a of agents) {
    const sec = (now - a.since) / 1000;
    if (a.state === "wrap_up" && sec > RULES.wrapUpSeconds) {
      out.push({ id: `a-wrap-${a.extension}`, severity: "warning", target: { kind: "agent", extension: a.extension }, title: `${a.name} in wrap-up for ${clock(sec)}`, detail: `Longer than ${RULES.wrapUpSeconds / 60} minutes.` });
    }
    if (a.state === "ringing" && sec > RULES.ringingSeconds) {
      out.push({ id: `a-ring-${a.extension}`, severity: "warning", target: { kind: "agent", extension: a.extension }, title: `${a.name}'s phone ringing for ${clock(sec)}`, detail: `Not answered within ${RULES.ringingSeconds} s.` });
    }
  }
  for (const al of alerts) {
    if (al.severity === "info" || now - al.at > RULES.alertMinutes * 60_000) continue;
    const call = al.call_uuid ? calls.get(al.call_uuid) : undefined;
    if (!call || call.state === "ended") continue;
    out.push({ id: `ai-${al.id}`, severity: al.severity, target: { kind: "call", call_uuid: call.call_uuid }, title: al.message, detail: `AI alert on a live call, ${clock((now - al.at) / 1000)} ago.` });
  }
  const rank: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** m:ss (or h:mm:ss) for waits and time in state. */
export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

export const AGENT_SORTS = { attention: "Longest in state", name: "Name", extension: "Extension", handled: "Handled today" } as const;
export type AgentSort = keyof typeof AGENT_SORTS;

/** Agents shown in the table after filters; offline agents last unless filtered for. */
export function agentRows(agents: LiveAgent[], f: { states: AgentState[]; q: string; members: Set<string> | null; sort: AgentSort }, now: number): LiveAgent[] {
  const q = f.q.trim().toLowerCase();
  const rows = agents.filter((a) =>
    (!f.states.length || f.states.includes(a.state)) &&
    (!f.members || f.members.has(a.extension)) &&
    (!q || a.name.toLowerCase().includes(q) || a.extension.includes(q)));
  const off = (a: LiveAgent) => (a.state === "offline" ? 1 : 0);
  const by: Record<AgentSort, (a: LiveAgent, b: LiveAgent) => number> = {
    attention: (a, b) => off(a) - off(b) || (now - b.since) - (now - a.since),
    name: (a, b) => a.name.localeCompare(b.name),
    extension: (a, b) => a.extension.localeCompare(b.extension, undefined, { numeric: true }),
    handled: (a, b) => b.handled - a.handled || a.name.localeCompare(b.name),
  };
  return rows.sort(by[f.sort]);
}

/**
 * Query string for the queue performance report of one queue. Reporting filters by ACD queue id, so
 * two queues with the same display name still open their own report; the name is used only when no
 * id is known (simulated queues).
 */
export function queueReportQuery(r: Pick<QueueRow, "id" | "name">): string {
  return `reports?tab=reports&report=queue_performance&filter.queue=${encodeURIComponent(r.id ?? r.name)}`;
}

/** Analytics (today) for one queue, by id; all queues when the id is unknown. */
export function queueAnalyticsQuery(r: Pick<QueueRow, "id">): string {
  return `analytics?section=queues&time_period=today${r.id ? `&queue=${encodeURIComponent(r.id)}` : ""}`;
}

/**
 * Names to show for queues, telling apart queues that share a display name: "Sales (8001)" with the
 * queue's number when the ACD gives one, else the first characters of its id.
 */
export function queueLabels(rows: Array<Pick<QueueRow, "key" | "id" | "name">>, numbers: Map<string, string | null> = new Map()): Map<string, string> {
  const count = new Map<string, number>();
  for (const r of rows) count.set(r.name, (count.get(r.name) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const r of rows) {
    const dup = (count.get(r.name) ?? 0) > 1;
    const tag = dup ? (r.id && numbers.get(r.id)) || (r.id ? r.id.slice(0, 8) : r.key.slice(0, 8)) : null;
    out.set(r.key, tag ? `${r.name} (${tag})` : r.name);
  }
  return out;
}
