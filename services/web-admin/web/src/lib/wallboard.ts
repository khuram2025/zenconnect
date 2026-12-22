import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { displayZone } from "@/lib/zone";
import { moodOf, topicLabel, type Board, type BoardConversation, type BoardHour, type BoardView, type Mood } from "@server/live/board";
import { queueTargets, SL_REFERENCE_PCT, TARGET_MIN_CONTACTS, type AgentState, type LiveAgent, type LiveCall, type QueueStat, type TenantLive } from "@server/live/projection";

export type { Board, BoardConversation, BoardHour, BoardView, Mood };

/** GET /tenants/:tid/wallboard/board (server/src/routes/wallboard.ts): today so far, refreshed every 10 s. */
export function useBoard(tid: string, view: BoardView) {
  return useQuery({
    queryKey: ["wallboard-board", tid, view],
    queryFn: () => api<Board>(`/tenants/${tid}/wallboard/board?view=${view}&time_zone=${encodeURIComponent(displayZone())}`),
    refetchInterval: 10_000,
    staleTime: 5_000,
    retry: 1,
    placeholderData: (prev) => prev,
  });
}

export const VIEW_LABEL: Record<BoardView, string> = { all: "All queues", voice: "Voice", messaging: "Messaging", ai: "AI agents" };
export const CHANNEL_LABEL: Record<string, string> = {
  voice: "Call", chat: "Web chat", whatsapp: "WhatsApp", email: "E-mail", sms: "SMS", messenger: "Messenger", instagram: "Instagram", telegram: "Telegram",
};
export const MOOD_LABEL: Record<Mood, string> = { positive: "Positive", neutral: "Neutral", at_risk: "At risk" };

/** One line of the Queues table: the live queue (waiting, service level, calls in progress) with the board's day figures. */
export interface QueueRow {
  key: string;
  id: string | null;
  name: string;
  languages: string[];
  waiting: number;
  longestSince: number | null;
  /** Service level so far today in %, and the goal it is judged by (null = none set). */
  serviceLevel: number | null;
  goal: number | null;
  slaSeconds: number | null;
  below: Array<"service_level" | "abandon">;
  abandonRate: number | null;
  limit: number | null;
  inProgress: number;
  aiShare: number | null;
  firstReply: number | null;
  /** Today's conversations of the queue in this view: all, finished by an AI agent, answered by people, abandoned. */
  offered: number;
  ai: number;
  people: number;
  abandoned: number;
}

/** One line of "Customer sentiment · live conversations". */
export interface ConversationRow {
  id: string;
  kind: "ai" | "agent";
  channel: string;
  handler: string;
  queue: string | null;
  topic: string | null;
  since: number;
  mood: Mood | null;
  /** The live call to open for listen / whisper / barge (calls with people only). */
  callId: string | null;
}

export interface ShiftAgent { extension: string; name: string; group: ShiftGroup; state: AgentState; since: number; callId: string | null }
export type ShiftGroup = "on_call" | "available" | "wrap_up" | "away";
export const SHIFT_LABEL: Record<ShiftGroup, string> = { on_call: "On a call", available: "Available", wrap_up: "Wrap-up", away: "Away" };

export interface WallModel {
  view: BoardView;
  noun: "calls" | "conversations";
  waiting: number;
  longestSince: number | null;
  serviceLevel: number | null;
  /** The goal the company-wide figure is shown against, and whether queues set it themselves (else 80% is a reference). */
  target: number;
  targetIsGoal: boolean;
  /** Answer time of the queues: one number, or the lowest and highest when they differ. */
  answerSeconds: [number, number] | null;
  abandonLimit: number | null;
  queuesOverLimit: number;
  queues: QueueRow[];
  below: QueueRow[];
  conversations: ConversationRow[];
  withAi: number;
  withPeople: number;
  agents: ShiftAgent[];
  shift: Record<ShiftGroup, number>;
}

const GROUP: Partial<Record<AgentState, ShiftGroup>> = { busy: "on_call", ringing: "on_call", available: "available", wrap_up: "wrap_up", away: "away" };
const MOOD_ORDER: Record<string, number> = { at_risk: 0, neutral: 1, positive: 2 };

const weighted = (items: Array<{ value: number | null | undefined; weight: number }>): number | null => {
  const set = items.filter((x): x is { value: number; weight: number } => x.value != null);
  if (!set.length) return null;
  const w = set.reduce((a, x) => a + Math.max(x.weight, 1), 0);
  return set.reduce((a, x) => a + x.value * Math.max(x.weight, 1), 0) / w;
};

/**
 * Everything the wallboard shows that depends on the live stream, for one view. The board (today's counts) may
 * still be loading: the live parts show at once. Pure, so it is unit-tested (server/test/wallboard.test.ts).
 */
export function wallModel(live: TenantLive, board: Board | undefined, view: BoardView): WallModel {
  const voice = view === "all" || view === "voice";
  const messaging = view === "all" || view === "messaging";
  const calls = [...live.calls.values()].filter((c) => c.state !== "ended");
  const liveQueues = [...live.queues.values()];
  const used = new Set<QueueStat>();
  const onCalls = (q: QueueStat) => calls.filter((c) => (c.state === "talking" || c.state === "held") && (c.queue_id ? c.queue_id === q.id : c.queue === q.name)).length;

  // A demo company's replayed day is judged on that day's stored calls, so the service level belongs to
  // the same calls as the counts next to it. Everywhere else the ACD's live counters are the service level.
  const replay = !!board?.replay;
  const judged = (lq: QueueStat | undefined, bq: Board["queues"][number] | undefined) => {
    if (!voice) return null;
    if (!replay || !bq) return lq ? queueTargets(lq) : null;
    const den = bq.sl_answered + bq.sl_abandoned;
    const serviceLevel = bq.sla_seconds > 0 && den ? Math.round((1000 * bq.sl_within) / den) / 10 : null;
    const abandonRate = den ? Math.round((1000 * bq.sl_abandoned) / den) / 10 : null;
    const below: Array<"service_level" | "abandon"> = [];
    if (den >= TARGET_MIN_CONTACTS) {
      if (bq.goal_pct != null && serviceLevel != null && serviceLevel < bq.goal_pct) below.push("service_level");
      if (bq.limit_pct != null && abandonRate != null && abandonRate > bq.limit_pct) below.push("abandon");
    }
    return { serviceLevel, abandonRate, goal: bq.goal_pct, limit: bq.limit_pct, below };
  };

  const row = (lq: QueueStat | undefined, bq: Board["queues"][number] | undefined): QueueRow => {
    const t = judged(lq, bq);
    const wv = lq && voice ? lq.waiting : 0;
    const wm = bq && messaging ? bq.msg_waiting : 0;
    const since = [lq && voice && lq.waiting ? lq.longest_wait_since : null, bq && messaging && bq.msg_waiting_since ? Date.parse(bq.msg_waiting_since) : null]
      .filter((x): x is number => x != null);
    return {
      key: bq?.id ?? lq?.id ?? lq?.name ?? "",
      id: bq?.id ?? lq?.id ?? null,
      name: bq?.display_name ?? lq?.name ?? "Queue",
      languages: bq?.languages ?? [],
      waiting: wv + wm,
      longestSince: since.length ? Math.min(...since) : null,
      serviceLevel: t?.serviceLevel ?? null,
      goal: t?.goal ?? bq?.goal_pct ?? null,
      slaSeconds: lq?.sla_seconds ?? bq?.sla_seconds ?? null,
      below: t?.below ?? [],
      abandonRate: t?.abandonRate ?? null,
      limit: t?.limit ?? bq?.limit_pct ?? null,
      inProgress: (lq && voice ? onCalls(lq) : 0) + (bq && messaging ? bq.msg_in_progress : 0),
      aiShare: bq?.ai_share_pct ?? null,
      firstReply: bq?.first_reply_seconds ?? null,
      offered: bq?.offered ?? 0, ai: bq?.ai ?? 0, people: bq?.people ?? 0, abandoned: bq?.abandoned ?? 0,
    };
  };

  const queues: QueueRow[] = [];
  for (const bq of board?.queues ?? []) {
    const lq = liveQueues.find((q) => q.id === bq.id) ?? liveQueues.find((q) => !q.id && [bq.display_name, bq.name].includes(q.name));
    if (lq) used.add(lq);
    queues.push(row(lq, bq));
  }
  // Queues the live stream knows and the board does not list (no board yet, or a queue of the simulator).
  if (voice) for (const lq of liveQueues) if (!used.has(lq) && (!board || !lq.id)) queues.push(row(lq, undefined));
  if (!board) queues.sort((a, b) => a.name.localeCompare(b.name));

  const inView = liveQueues.filter((q) => voice && (used.has(q) || !board || !q.id));
  // The company-wide figure: each queue's calls against its own answer time, goals weighted by the calls behind them.
  const parts = replay && voice
    ? (board?.queues ?? []).map((q) => ({ den: q.sl_answered + q.sl_abandoned, weight: q.sl_answered + q.sl_abandoned, within: q.sl_within, goal: q.goal_pct, limit: q.limit_pct, seconds: q.sla_seconds }))
    : inView.map((q) => ({ den: q.answered + q.abandoned, weight: q.offered, within: q.answered_in_sla, goal: q.service_level_goal_pct, limit: q.abandon_limit_pct, seconds: q.sla_seconds }));
  const timed = parts.filter((x) => x.seconds > 0);
  const den = timed.reduce((a, x) => a + x.den, 0);
  const sla = timed.reduce((a, x) => a + x.within, 0);
  const goal = weighted(timed.map((x) => ({ value: x.goal, weight: x.weight })));
  const limit = weighted(parts.map((x) => ({ value: x.limit, weight: x.weight })));
  const secs = timed.map((x) => x.seconds);
  const longest = queues.map((q) => q.longestSince).filter((x): x is number => x != null);

  const conversations: ConversationRow[] = [];
  if (voice) {
    for (const c of calls) {
      if (c.state !== "talking" && c.state !== "held") continue;
      const agent = c.agent_extension ? live.agents.get(c.agent_extension) : undefined;
      conversations.push({
        id: `call:${c.call_uuid}`, kind: "agent", channel: "voice", handler: agent?.name ?? (c.agent_extension ? `Ext ${c.agent_extension}` : "Agent"),
        queue: c.queue, topic: topicLabel(c.topic), since: c.answered_at ?? c.started_at, mood: moodOf(c.sentiment), callId: c.call_uuid,
      });
    }
  }
  const fromBoard = (c: BoardConversation): ConversationRow => ({
    id: c.id, kind: c.kind, channel: c.channel, handler: c.handler, queue: c.queue, topic: c.topic, since: Date.parse(c.started_at), mood: c.mood, callId: null,
  });
  const ai = (board?.ai_live ?? []).map(fromBoard);
  const people = (board?.people_live ?? []).map(fromBoard);
  const withPeople = conversations.length + people.length;
  conversations.push(...ai, ...people);
  // Conversations that need a supervisor first, then the longest running.
  conversations.sort((a, b) => (MOOD_ORDER[a.mood ?? "positive"]! - MOOD_ORDER[b.mood ?? "positive"]!) || a.since - b.since);

  const agents: ShiftAgent[] = [...live.agents.values()]
    .flatMap((a: LiveAgent) => {
      const group = GROUP[a.state];
      const call: LiveCall | undefined = a.call_uuid ? live.calls.get(a.call_uuid) : undefined;
      return group ? [{ extension: a.extension, name: a.name, group, state: a.state, since: a.since, callId: a.state === "busy" && call && call.state !== "ended" ? call.call_uuid : null }] : [];
    })
    .sort((a, b) => a.extension.localeCompare(b.extension));
  const shift: Record<ShiftGroup, number> = { on_call: 0, available: 0, wrap_up: 0, away: 0 };
  for (const a of agents) shift[a.group]++;

  return {
    view,
    noun: board?.noun ?? "calls",
    waiting: queues.reduce((a, q) => a + q.waiting, 0),
    longestSince: longest.length ? Math.min(...longest) : null,
    serviceLevel: den ? Math.round((sla / den) * 100) : null,
    target: goal !== null ? Math.round(goal) : SL_REFERENCE_PCT,
    targetIsGoal: goal !== null,
    answerSeconds: secs.length ? [Math.min(...secs), Math.max(...secs)] : null,
    abandonLimit: limit !== null ? Math.round(limit) : null,
    queuesOverLimit: queues.filter((q) => q.below.includes("abandon")).length,
    queues,
    below: queues.filter((q) => q.below.length > 0),
    conversations,
    withAi: ai.length,
    withPeople,
    agents,
    shift,
  };
}

/** Round axis top for the hourly chart: 3 or 4 even steps above the tallest column. */
export function axisFor(max: number): { top: number; step: number } {
  if (max <= 0) return { top: 4, step: 1 };
  const raw = max / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw && Number.isInteger(s)) ?? Math.ceil(raw);
  return { top: step * Math.ceil(max / step), step };
}

/** What a column of the hourly chart shows: the hours so far as they went, the coming hours as forecast. */
export function hourColumn(h: BoardHour, currentHour: number): { ai: number; people: number; abandoned: number; forecast: number; total: number } {
  const total = h.ai + h.people + h.abandoned;
  const future = h.hour > currentHour;
  const forecast = h.forecast == null ? 0 : future ? h.forecast : h.hour === currentHour ? Math.max(0, h.forecast - total - h.open) : 0;
  return { ai: future ? 0 : h.ai, people: future ? 0 : h.people, abandoned: future ? 0 : h.abandoned, forecast, total: future ? 0 : total };
}

export const initialsOf = (name: string): string => {
  const p = name.trim().split(/\s+/).filter(Boolean);
  if (!p.length) return "?";
  return (p.length === 1 ? p[0]!.slice(0, 2) : p[0]![0]! + p[p.length - 1]![0]!).toUpperCase();
};
