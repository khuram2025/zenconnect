import type { Db, Tx } from "../lib/db.js";
import { MENU_ONLY, OUTCOME_JOIN } from "../lib/call-outcome.js";
import { companyZone, validZone } from "../lib/company-zone.js";

/**
 * The live wallboard's "board": what today looks like so far, and who is talking to customers right now
 * besides the people on calls (those come from the live stream).
 *
 *   - today's conversations by who finished them (an AI agent, a person, nobody), in total, per queue
 *     and per hour, with a forecast for the hours still to come;
 *   - each queue's AI share and languages;
 *   - conversations AI agents are in now, and messaging conversations people are in now.
 *
 * It reads the facts reporting keeps (rpt_conversations and their segments, rpt_ai_sessions,
 * rpt_queue_legs) and the messaging conversations (chn_conversations), as zen_app under row-level security.
 *
 * Companies on the live simulator (the Northwind demo) have no calls today: their history ends when the
 * demo was seeded. For them the board replays the most recent same weekday in that history, moved to
 * today, so the wallboard moves with the time of day like the simulated calls do. `replay` says so.
 */

export type BoardView = "all" | "voice" | "messaging" | "ai";
export const BOARD_VIEWS: readonly BoardView[] = ["all", "voice", "messaging", "ai"];

/** menu: the caller reached the phone menu only (lib/call-outcome.ts); counted apart, neither offered nor abandoned. */
export type Category = "ai" | "people" | "abandoned" | "open" | "menu";
export type Mood = "positive" | "neutral" | "at_risk";

/** One group of today's conversations, as the day queries return them. */
export interface DayRow {
  source: "voice" | "messaging";
  hour: number;
  queue_id: string | null;
  ai_agent: string | null;
  language: string | null;
  cat: Category;
  ai_involved: boolean;
  n: number;
  /** Messaging: conversations a person has answered, and the seconds from the customer's first message to that answer. */
  replies?: number;
  reply_seconds?: number;
  /** Messaging: the queue the conversation names, and the account it came in on ("account:<id>"). */
  queue_name?: string | null;
  home_key?: string | null;
}

export interface QueueInfo {
  id: string; name: string; display_name: string; number: string | null; channels: string[];
  sla_seconds: number; goal_pct: number | null; limit_pct: number | null;
}

export interface Counts { offered: number; answered: number; ai: number; people: number; abandoned: number; open: number; menu: number }
/** Messaging only: how long customers waited for a person's first answer today (null: nobody answered yet). */
export interface Reply { first_reply_seconds: number | null }

export interface BoardQueue extends QueueInfo, Counts, Reply {
  languages: string[];
  /** AI-finished conversations / answered conversations, in %; null when nothing was answered yet. */
  ai_share_pct: number | null;
  /** Messaging conversations waiting for a person now, and since when the oldest waits. */
  msg_waiting: number;
  msg_waiting_since: string | null;
  /** Messaging conversations people are in now. */
  msg_in_progress: number;
  /**
   * Calls on this queue today from the stored history: answered, answered within the queue's answer
   * time, and abandoned (short abandons left out). The live ACD counters are the service level on a
   * real company's board; a demo company's replayed day uses these.
   */
  sl_answered: number;
  sl_within: number;
  sl_abandoned: number;
}

export interface QueueSl { queue_id: string; answered: number; within: number; abandoned: number }

export interface BoardHour { hour: number; ai: number; people: number; abandoned: number; open: number; menu: number; forecast: number | null }

export interface BoardConversation {
  id: string;
  /** Who has the conversation: an AI agent or a person. */
  kind: "ai" | "agent";
  channel: string;
  handler: string;
  extension: string | null;
  queue_id: string | null;
  queue: string | null;
  topic: string | null;
  started_at: string;
  mood: Mood | null;
  language: string | null;
}

export interface Board {
  at: string;
  view: BoardView;
  time_zone: string;
  date: string;
  /** The hour in progress, 0-23 in the company's time zone. */
  hour: number;
  /** Set when the day shown is a replay of an earlier one (simulated companies): which date, how many weeks back. */
  replay: { date: string; weeks: number } | null;
  /** What the view counts: calls, messaging conversations or both. */
  noun: "calls" | "conversations";
  totals: Counts & Reply & { ai_share_pct: number | null; abandon_pct: number | null; ai_involved: number; handed_over: number };
  queues: BoardQueue[];
  hours: BoardHour[];
  forecast: { available: boolean; weeks_used: number; total: number | null; reason?: string };
  /** Conversations AI agents are in now. */
  ai_live: BoardConversation[];
  /** Messaging conversations people are in now. */
  people_live: BoardConversation[];
  ai_agents: Array<{ name: string; live: number; today: number; resolved: number }>;
}

export const WEEK_MS = 7 * 24 * 3600 * 1000;
/** A simulated company's history counts as current when its last conversation is this recent. */
const FRESH_MS = 15 * 60_000;
/** The forecast: mean of the same hour on the same weekday in the last 8 weeks, at least 4 (as reporting's P1-05). */
export const FORECAST_WEEKS = 8;
export const FORECAST_MIN_WEEKS = 4;

/**
 * Weeks to go back for a simulated company whose history ended at `last`: the fewest whole weeks that put
 * "now" inside the history. 0: the history is current (or there is none), so nothing is replayed.
 */
export function replayWeeks(now: number, last: number | null): number {
  if (last === null || now - last <= FRESH_MS) return 0;
  const weeks = Math.ceil((now - last) / WEEK_MS);
  return weeks > 104 ? 0 : weeks;
}

const lang = (v: string | null | undefined): string | null => {
  const s = String(v ?? "").toLowerCase().replace("_", "-").split("-")[0]!;
  return /^[a-z]{2,3}$/.test(s) ? s : null;
};

/** snake_case intents ("order_status") as people read them ("Order status"); labels pass through. */
export function topicLabel(v: string | null | undefined): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (!/^[a-z0-9]+(_[a-z0-9]+)+$/.test(s) && !/^[a-z0-9]+$/.test(s)) return s.slice(0, 80);
  const t = s.replace(/_/g, " ");
  return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 80);
}

/** The first words of a customer's message, as a topic when nothing better is known. */
export function snippet(text: string | null | undefined, max = 44): string | null {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 12)).trimEnd()}…`;
}

// A plain word count, as the voice agent's own live sentiment: no model call, the same answer every time.
const NEGATIVE = ["angry", "annoyed", "awful", "bad", "broken", "cancel", "complain", "complaint", "damaged", "disappointed", "frustrated", "late", "missing",
  "never", "not working", "refund", "ridiculous", "still waiting", "terrible", "unacceptable", "upset", "worst", "wrong",
  "سيء", "غاضب", "متأخر", "تأخر", "مشكلة", "لم يصل", "استرجاع", "إلغاء", "مكسور", "تالف", "شكوى"];
const POSITIVE = ["appreciate", "awesome", "excellent", "good", "great", "happy", "helpful", "love", "perfect", "thank", "thanks", "wonderful",
  "شكرا", "شكراً", "ممتاز", "رائع", "جيد", "ممتن"];

/** Mood of a messaging conversation from the customer's own words. */
export function moodFromText(lines: string[]): Mood | null {
  if (!lines.length) return null;
  let score = 0;
  for (const l of lines) {
    const t = ` ${l.toLowerCase().replace(/[.,!?؟،]/g, " ")} `;
    for (const w of NEGATIVE) if (t.includes(` ${w}`)) score--;
    for (const w of POSITIVE) if (t.includes(` ${w}`)) score++;
  }
  return score < 0 ? "at_risk" : score > 0 ? "positive" : "neutral";
}

/** A live sentiment score (-1 to 1) or the voice agent's word for it, as the wallboard's mood. */
export function moodOf(v: number | string | null | undefined): Mood | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string") return v === "negative" ? "at_risk" : v === "positive" ? "positive" : v === "neutral" ? "neutral" : null;
  if (!Number.isFinite(v)) return null;
  // The same bands as the live sentiment bar (components/live.tsx): its red band is "At risk".
  return v <= -0.5 ? "at_risk" : v > 0.15 ? "positive" : "neutral";
}

/**
 * Which queue an AI agent's own conversations count for: the queue it hands callers of that language to
 * most often (last 30 days), else the queue it hands over to most often. An AI agent that never handed
 * anyone over has no queue; its conversations still count in the totals.
 */
export class AiHome {
  private byLang = new Map<string, string>();
  private byAgent = new Map<string, string>();
  private ids = new Map<string, string>();

  constructor(rows: Array<{ agent: string; language: string; queue: string; n: number }>, queues: QueueInfo[]) {
    const ids = this.ids;
    for (const q of queues) for (const k of [q.id, q.name, q.display_name, q.number]) if (k) ids.set(k.toLowerCase(), q.id);
    const best = new Map<string, { id: string; n: number }>();
    const total = new Map<string, Map<string, number>>();
    for (const r of rows) {
      const id = ids.get(String(r.queue).toLowerCase());
      if (!id) continue;
      const a = r.agent.toLowerCase();
      const key = `${a}\n${lang(r.language) ?? ""}`;
      const b = best.get(key);
      if (!b || r.n > b.n) best.set(key, { id, n: r.n });
      const t = total.get(a) ?? new Map<string, number>();
      t.set(id, (t.get(id) ?? 0) + r.n);
      total.set(a, t);
    }
    for (const [k, v] of best) this.byLang.set(k, v.id);
    for (const [a, t] of total) this.byAgent.set(a, [...t].sort((x, y) => y[1] - x[1])[0]![0]);
  }

  queue(agent: string | null | undefined, language: string | null | undefined): string | null {
    if (!agent) return null;
    const a = agent.toLowerCase();
    return this.byLang.get(`${a}\n${lang(language) ?? ""}`) ?? this.byAgent.get(a) ?? null;
  }

  /** A queue by its id, name, display name or number. */
  named(name: string | null | undefined): string | null {
    return name ? this.ids.get(name.toLowerCase()) ?? null : null;
  }
}

const inView = (view: BoardView, r: { source: "voice" | "messaging"; ai_involved: boolean }) =>
  view === "all" || (view === "voice" && r.source === "voice") || (view === "messaging" && r.source === "messaging") || (view === "ai" && r.ai_involved);

const convInView = (view: BoardView, c: BoardConversation) =>
  view === "all" || (view === "voice" && c.channel === "voice") || (view === "messaging" && c.channel !== "voice") || (view === "ai" && c.kind === "ai");

const zero = (): Counts => ({ offered: 0, answered: 0, ai: 0, people: 0, abandoned: 0, open: 0, menu: 0 });
const add = (c: Counts, cat: Category, n: number) => {
  c[cat] += n;
  if (cat === "menu") return;
  c.offered += n;
  if (cat === "ai" || cat === "people") c.answered += n;
};
const pct = (a: number, b: number): number | null => (b > 0 ? Math.round((1000 * a) / b) / 10 : null);

export interface ForecastWeeks {
  /** Weeks of history the forecast day has behind it (0 = none). */
  history_weeks: number;
  /** Per past week (1 = last week): conversations per hour, by source and whether an AI agent took part. */
  weeks: Array<{ voice: number[]; voice_ai: number[]; messaging: number[]; messaging_ai: number[] }>;
}

/** Conversations expected per hour for a view, or null when the history is too short. */
export function forecastFor(view: BoardView, f: ForecastWeeks | null): { hours: number[] | null; weeks_used: number; reason?: string } {
  const used = f ? Math.min(f.weeks.length, f.history_weeks) : 0;
  if (!f || used < FORECAST_MIN_WEEKS) {
    return { hours: null, weeks_used: 0, reason: `A forecast needs ${FORECAST_MIN_WEEKS} weeks of history; there are ${f?.history_weeks ?? 0}.` };
  }
  const hours = Array.from({ length: 24 }, (_, h) => {
    let sum = 0;
    for (const w of f.weeks.slice(0, used)) {
      sum += view === "voice" ? w.voice[h]! : view === "messaging" ? w.messaging[h]! : view === "ai" ? w.voice_ai[h]! + w.messaging_ai[h]! : w.voice[h]! + w.messaging[h]!;
    }
    return Math.round((10 * sum) / used) / 10;
  });
  return { hours, weeks_used: used };
}

export interface BoardInput {
  at: Date;
  view: BoardView;
  time_zone: string;
  date: string;
  hour: number;
  replay: { date: string; weeks: number } | null;
  queues: QueueInfo[];
  rows: DayRow[];
  home: AiHome;
  /** queue id -> language -> contacts in the last 30 days. */
  languages: Map<string, Map<string, number>>;
  forecast: ForecastWeeks | null;
  ai_live: BoardConversation[];
  people_live: BoardConversation[];
  waiting: Array<{ queue_id: string; waiting: number; since: string | null }>;
  sl?: QueueSl[];
  /** Supervisors limited to their own queues: only those queues and what happened on them. */
  scope?: Set<string> | null;
}

/** Puts the day's rows, the live conversations and the forecast together for one view (no I/O). */
export function buildBoard(i: BoardInput): Board {
  const scope = i.scope ?? null;
  const channelOk = (q: QueueInfo) =>
    i.view === "all" || i.view === "ai" || (i.view === "voice" ? q.channels.includes("voice") : q.channels.some((c) => c !== "voice"));
  const queues = new Map<string, BoardQueue>();
  for (const q of i.queues) {
    if (scope && !scope.has(q.id)) continue;
    const langs = [...(i.languages.get(q.id) ?? [])].filter(([l]) => !!l);
    const all = langs.reduce((a, [, n]) => a + n, 0);
    queues.set(q.id, {
      ...q, ...zero(), ai_share_pct: null, first_reply_seconds: null, msg_waiting: 0, msg_waiting_since: null, msg_in_progress: 0,
      sl_answered: 0, sl_within: 0, sl_abandoned: 0,
      // A language shows once it carries a real part of the queue's conversations, the most used first.
      languages: langs.filter(([, n]) => all > 0 && n / all >= 0.03).sort((a, b) => b[1] - a[1]).map(([l]) => l).slice(0, 4),
    });
  }

  const totals = { ...zero(), ai_involved: 0, handed_over: 0 };
  const hours: BoardHour[] = Array.from({ length: 24 }, (_, hour) => ({ hour, ai: 0, people: 0, abandoned: 0, open: 0, menu: 0, forecast: null }));
  const agents = new Map<string, { name: string; live: number; today: number; resolved: number }>();
  const agent = (name: string) => {
    let a = agents.get(name);
    if (!a) agents.set(name, (a = { name, live: 0, today: 0, resolved: 0 }));
    return a;
  };
  let messaging = 0;
  const reply = new Map<string, { n: number; s: number }>();
  const replied = (key: string, r: DayRow) => {
    if (!r.replies) return;
    const x = reply.get(key) ?? { n: 0, s: 0 };
    x.n += r.replies;
    x.s += r.reply_seconds ?? 0;
    reply.set(key, x);
  };
  const firstReply = (key: string) => {
    const x = reply.get(key);
    return x && x.n > 0 ? Math.round(x.s / x.n) : null;
  };
  for (const r of i.rows) {
    if (!inView(i.view, r)) continue;
    const qid = r.queue_id ?? i.home.named(r.queue_name) ?? i.home.queue(r.ai_agent, r.language) ?? i.home.queue(r.home_key, r.language);
    if (scope && (!qid || !scope.has(qid))) continue;
    add(totals, r.cat, r.n);
    if (r.source === "messaging") messaging += r.n;
    if (r.ai_involved) {
      totals.ai_involved += r.n;
      if (r.cat === "people") totals.handed_over += r.n;
      if (r.ai_agent) {
        const a = agent(r.ai_agent);
        a.today += r.n;
        if (r.cat === "ai") a.resolved += r.n;
      }
    }
    const h = hours[r.hour];
    if (h) h[r.cat] += r.n;
    const q = qid ? queues.get(qid) : undefined;
    if (q) add(q, r.cat, r.n);
    replied("", r);
    if (q) replied(q.id, r);
  }
  for (const q of queues.values()) {
    q.ai_share_pct = pct(q.ai, q.answered);
    q.first_reply_seconds = firstReply(q.id);
  }

  const fc = forecastFor(i.view, scope ? null : i.forecast);
  if (fc.hours) for (const h of hours) h.forecast = fc.hours[h.hour]!;

  // A live conversation's queue: its own, else the one its AI agent names or usually hands over to.
  const named = (c: BoardConversation): BoardConversation => {
    const byName = c.queue ? i.queues.find((x) => [x.name, x.display_name, x.number].some((k) => k && k.toLowerCase() === c.queue!.toLowerCase())) : undefined;
    const qid = c.queue_id ?? byName?.id ?? (c.kind === "ai" ? i.home.queue(c.handler, c.language) : null);
    const q = qid ? i.queues.find((x) => x.id === qid) : undefined;
    return { ...c, queue_id: qid, queue: q?.display_name ?? (c.kind === "ai" ? null : c.queue) };
  };
  const visible = (c: BoardConversation) => convInView(i.view, c) && (!scope || (!!c.queue_id && scope.has(c.queue_id)));
  const ai_live = i.ai_live.map(named).filter(visible);
  const people_live = i.people_live.map(named).filter(visible);
  for (const c of ai_live) agent(c.handler).live++;
  for (const c of people_live) {
    const q = c.queue_id ? queues.get(c.queue_id) : undefined;
    if (q) q.msg_in_progress++;
  }
  if (i.view === "all" || i.view === "voice") {
    for (const x of i.sl ?? []) {
      const q = queues.get(x.queue_id);
      if (q) Object.assign(q, { sl_answered: x.answered, sl_within: x.within, sl_abandoned: x.abandoned });
    }
  }
  if (i.view !== "voice") {
    for (const w of i.waiting) {
      const q = queues.get(w.queue_id);
      if (!q) continue;
      q.msg_waiting = w.waiting;
      q.msg_waiting_since = w.since;
    }
  }

  return {
    at: i.at.toISOString(),
    view: i.view,
    time_zone: i.time_zone,
    date: i.date,
    hour: i.hour,
    replay: i.replay,
    noun: i.view === "voice" || (i.view === "all" && messaging === 0 && ![...queues.values()].some((q) => q.msg_waiting || q.msg_in_progress)) ? "calls" : "conversations",
    totals: { ...totals, ai_share_pct: pct(totals.ai, totals.answered), abandon_pct: pct(totals.abandoned, totals.offered), first_reply_seconds: firstReply("") },
    // A queue shows in a channel view when it serves that channel, or has work on it today anyway.
    queues: [...queues.values()].filter((q) => channelOk(q) || q.offered > 0 || q.msg_waiting > 0 || q.msg_in_progress > 0),
    hours,
    forecast: { available: !!fc.hours, weeks_used: fc.weeks_used, total: fc.hours ? Math.round(fc.hours.reduce((a, b) => a + b, 0)) : null, ...(fc.reason ? { reason: fc.reason } : {}) },
    ai_live,
    people_live,
    ai_agents: [...agents.values()].sort((a, b) => b.today - a.today || a.name.localeCompare(b.name)),
  };
}

// ----------------------------------------------------------------------------------------------- reads

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === "string" && v ? new Date(v).toISOString() : null);

/** The company's time zone (else the viewer's, else UTC), when its history ends, and whether it is a demo company. */
export async function boardContext(c: Tx, tid: string, now: Date, viewer?: unknown): Promise<{ tz: string; last: number | null; demo: boolean }> {
  const r = await c.query<{ last: Date | null; demo: boolean | null }>(
    `SELECT (SELECT max(v.started_at) FROM rpt_conversations v WHERE v.tenant_id = $1 AND v.started_at <= $2) AS last,
            (SELECT t.demo FROM tenants t WHERE t.id = $1) AS demo`,
    [tid, now],
  );
  const x = r.rows[0];
  const tz = (await companyZone(c, tid)) ?? validZone(viewer) ?? "UTC";
  return { tz, last: x?.last ? x.last.getTime() : null, demo: !!x?.demo };
}

/** Midnight, date and hour of `at` in a time zone. */
export async function localDay(c: Tx, at: Date, tz: string): Promise<{ from: Date; date: string; hour: number; midnight: string }> {
  const r = await c.query<{ day_from: Date; date: string; hour: number }>(
    `SELECT date_trunc('day', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2 AS day_from,
            to_char($1::timestamptz AT TIME ZONE $2, 'YYYY-MM-DD') AS date,
            extract(hour FROM $1::timestamptz AT TIME ZONE $2)::int AS hour`,
    [at, tz],
  );
  const x = r.rows[0]!;
  return { from: x.day_from, date: x.date, hour: x.hour, midnight: `${x.date} 00:00:00` };
}

export async function loadQueues(c: Tx): Promise<QueueInfo[]> {
  const r = await c.query(
    `SELECT id::text AS id, name, coalesce(nullif(display_name, ''), name) AS display_name, number, channels, sla_seconds,
            service_level_goal_pct::float8 AS goal_pct, abandon_limit_pct::float8 AS limit_pct
       FROM acd_queues WHERE enabled ORDER BY number NULLS LAST, name`,
  );
  return r.rows.map((x) => ({ ...x, channels: x.channels ?? [], sla_seconds: Number(x.sla_seconds ?? 0) })) as QueueInfo[];
}

/**
 * Today's inbound calls from `from` up to `to`, grouped. A call counts for the people as soon as one of them
 * answers; a call still in progress with an AI agent or in a queue is open, not answered and not abandoned.
 */
export async function voiceDay(c: Tx, tid: string, from: Date, to: Date, tz: string): Promise<DayRow[]> {
  const r = await c.query(
    `WITH v AS (
       SELECT v.conversation_id, v.call_id, v.started_at, v.ended_at, v.resolved_by, v.language
         FROM rpt_conversations v
        WHERE v.tenant_id = $1 AND v.started_at >= $2 AND v.started_at < $3 AND v.channel = 'voice' AND v.direction = 'inbound'
     ), seg AS (
       SELECT s.conversation_id,
              (array_agg(s.handler ORDER BY s.seq) FILTER (WHERE s.kind = 'queue'))[1] AS queue_id,
              (array_agg(s.handler ORDER BY s.seq) FILTER (WHERE s.kind = 'ai'))[1] AS ai_agent,
              min(s.started_at) FILTER (WHERE s.kind = 'agent') AS answered_at
         FROM rpt_conversation_segments s
        WHERE s.tenant_id = $1 AND s.conversation_id IN (SELECT conversation_id FROM v)
        GROUP BY 1
     )
     SELECT extract(hour FROM v.started_at AT TIME ZONE $4)::int AS hour, seg.queue_id, seg.ai_agent, v.language,
            CASE WHEN seg.answered_at <= $3 THEN 'people'
                 WHEN v.ended_at IS NULL OR v.ended_at > $3 THEN 'open'
                 WHEN v.resolved_by = 'ai' THEN 'ai'
                 WHEN v.resolved_by = 'agent' THEN 'people'
                 WHEN seg.queue_id IS NULL AND seg.ai_agent IS NULL AND EXISTS (
                   SELECT 1 FROM cdrs c ${OUTCOME_JOIN}
                    WHERE c.tenant_id = $1 AND c.call_uuid = CASE WHEN v.call_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN v.call_id::uuid END
                      AND ${MENU_ONLY}) THEN 'menu'
                 ELSE 'abandoned' END AS cat,
            (seg.ai_agent IS NOT NULL) AS ai_involved, count(*)::int AS n
       FROM v LEFT JOIN seg USING (conversation_id)
      GROUP BY 1, 2, 3, 4, 5, 6`,
    [tid, from, to, tz],
  );
  return r.rows.map((x) => ({ source: "voice" as const, hour: x.hour, queue_id: x.queue_id, ai_agent: x.ai_agent, language: lang(x.language), cat: x.cat, ai_involved: !!x.ai_involved, n: x.n }));
}

/** Today's queue calls from `from` up to `to`: answered, answered within the answer time, abandoned (not the short ones). */
export async function voiceServiceLevel(c: Tx, tid: string, from: Date, to: Date): Promise<QueueSl[]> {
  const r = await c.query<{ queue_id: string; answered: number; within: number; abandoned: number }>(
    `SELECT l.queue_id::text AS queue_id,
            count(*) FILTER (WHERE l.answered_at <= $3)::int AS answered,
            count(*) FILTER (WHERE l.answered_at <= $3 AND l.within_sla)::int AS within,
            count(*) FILTER (WHERE l.answered_at IS NULL AND l.outcome = 'abandoned' AND NOT coalesce(l.short_abandon, false) AND l.ended_at <= $3)::int AS abandoned
       FROM rpt_queue_legs l
      WHERE l.tenant_id = $1 AND l.leg_started_at >= $2 AND l.leg_started_at < $3 AND l.channel = 'voice'
      GROUP BY 1`,
    [tid, from, to],
  );
  return r.rows;
}

/** Today's messaging conversations (chat, WhatsApp, e-mail, ...) from `from` up to `to`, grouped the same way. */
export async function messagingDay(c: Tx, tid: string, from: Date, to: Date, tz: string): Promise<DayRow[]> {
  const r = await c.query(
    `SELECT extract(hour FROM c.created_at AT TIME ZONE $4)::int AS hour, c.queue_id::text AS queue_id, a.agent_name AS ai_agent, c.language,
            c.queue_name, c.account_id::text AS account_id,
            CASE WHEN c.assigned_at <= $3 THEN 'people'
                 WHEN c.closed_at IS NULL OR c.closed_at > $3 THEN 'open'
                 WHEN c.resolved_by = 'ai' OR c.close_reason = 'bot_resolved' THEN 'ai'
                 WHEN c.resolved_by = 'agent' OR c.last_agent_id IS NOT NULL THEN 'people'
                 ELSE 'abandoned' END AS cat,
            (c.bot_turns > 0 OR a.conversation_id IS NOT NULL) AS ai_involved, count(*)::int AS n,
            count(*) FILTER (WHERE c.assigned_at <= $3 AND c.first_response_at <= $3 AND c.channel <> 'email')::int AS replies,
            coalesce(sum(extract(epoch FROM c.first_response_at - c.created_at))
                       FILTER (WHERE c.assigned_at <= $3 AND c.first_response_at <= $3 AND c.channel <> 'email'), 0)::float8 AS reply_seconds
       FROM chn_conversations c
       LEFT JOIN chn_ai_sessions a ON a.tenant_id = c.tenant_id AND a.conversation_id = c.id
      WHERE c.tenant_id = $1 AND c.created_at >= $2 AND c.created_at < $3
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`,
    [tid, from, to, tz],
  );
  return r.rows.map((x) => ({
    source: "messaging" as const, hour: x.hour, queue_id: x.queue_id, ai_agent: x.ai_agent, language: lang(x.language), cat: x.cat, ai_involved: !!x.ai_involved, n: x.n,
    replies: x.replies, reply_seconds: x.reply_seconds, queue_name: x.queue_name || null, home_key: x.account_id ? `account:${x.account_id}` : null,
  }));
}

/** Last 30 days: which queue each AI agent hands over to, and the languages of each queue's conversations. */
export async function loadHabits(c: Tx, tid: string, to: Date, queues: QueueInfo[]): Promise<{ home: AiHome; languages: Map<string, Map<string, number>> }> {
  const from = new Date(to.getTime() - 30 * 24 * 3600 * 1000);
  const r = await c.query<{ k: string; a: string; b: string; q: string | null; n: number }>(
    `SELECT 'home' AS k, s.agent_name AS a, coalesce(s.language, '') AS b, s.handoff_queue AS q, count(*)::int AS n
       FROM rpt_ai_sessions s
      WHERE s.tenant_id = $1 AND s.started_at >= $2 AND s.started_at < $3 AND s.handoff_queue IS NOT NULL AND s.agent_name IS NOT NULL
      GROUP BY 2, 3, 4
     UNION ALL
     SELECT 'home', 'account:' || m.account_id::text, coalesce(m.language, ''), m.queue_id::text, count(*)::int
       FROM chn_conversations m WHERE m.tenant_id = $1 AND m.created_at >= $2 AND m.created_at < $3 AND m.queue_id IS NOT NULL
      GROUP BY 2, 3, 4
     UNION ALL
     SELECT 'lang', l.queue_id::text, coalesce(l.language, ''), NULL, count(*)::int
       FROM rpt_queue_legs l WHERE l.tenant_id = $1 AND l.leg_started_at >= $2 AND l.leg_started_at < $3
      GROUP BY 2, 3
     UNION ALL
     SELECT 'lang', m.queue_id::text, coalesce(m.language, ''), NULL, count(*)::int
       FROM chn_conversations m WHERE m.tenant_id = $1 AND m.created_at >= $2 AND m.created_at < $3 AND m.queue_id IS NOT NULL
      GROUP BY 2, 3`,
    [tid, from, to],
  );
  const languages = new Map<string, Map<string, number>>();
  const home: Array<{ agent: string; language: string; queue: string; n: number }> = [];
  for (const x of r.rows) {
    if (x.k === "home") home.push({ agent: x.a, language: x.b, queue: x.q ?? "", n: x.n });
    else {
      const l = lang(x.b);
      if (!l) continue;
      const m = languages.get(x.a) ?? new Map<string, number>();
      m.set(l, (m.get(l) ?? 0) + x.n);
      languages.set(x.a, m);
    }
  }
  return { home: new AiHome(home, queues), languages };
}

/** Conversations per hour on the same weekday in each of the last FORECAST_WEEKS weeks before `midnight` (local). */
export async function loadForecastWeeks(c: Tx, tid: string, midnight: string, tz: string): Promise<ForecastWeeks> {
  const first = await c.query<{ weeks: number | null }>(
    `SELECT floor(extract(epoch FROM (($2::timestamp AT TIME ZONE $3) - least(
              (SELECT min(v.started_at) FROM rpt_conversations v WHERE v.tenant_id = $1),
              (SELECT min(m.created_at) FROM chn_conversations m WHERE m.tenant_id = $1)))) / 604800)::int AS weeks`,
    [tid, midnight, tz],
  );
  const r = await c.query<{ source: string; week: number; hour: number; n: number; ai_n: number }>(
    `SELECT 'voice' AS source, w.k AS week, extract(hour FROM v.started_at AT TIME ZONE $3)::int AS hour, count(*)::int AS n,
            count(*) FILTER (WHERE v.handled_by IN ('ai', 'ai_then_agent'))::int AS ai_n
       FROM generate_series(1, $4::int) AS w(k)
       JOIN rpt_conversations v ON v.tenant_id = $1 AND v.channel = 'voice' AND v.direction = 'inbound'
        AND v.started_at >= (($2::timestamp - make_interval(days => 7 * w.k)) AT TIME ZONE $3)
        AND v.started_at < (($2::timestamp - make_interval(days => 7 * w.k) + interval '1 day') AT TIME ZONE $3)
      GROUP BY 2, 3
     UNION ALL
     SELECT 'messaging', w.k, extract(hour FROM m.created_at AT TIME ZONE $3)::int, count(*)::int, count(*) FILTER (WHERE m.bot_turns > 0)::int
       FROM generate_series(1, $4::int) AS w(k)
       JOIN chn_conversations m ON m.tenant_id = $1
        AND m.created_at >= (($2::timestamp - make_interval(days => 7 * w.k)) AT TIME ZONE $3)
        AND m.created_at < (($2::timestamp - make_interval(days => 7 * w.k) + interval '1 day') AT TIME ZONE $3)
      GROUP BY 2, 3`,
    [tid, midnight, tz, FORECAST_WEEKS],
  );
  const z = () => Array.from({ length: 24 }, () => 0);
  const weeks = Array.from({ length: FORECAST_WEEKS }, () => ({ voice: z(), voice_ai: z(), messaging: z(), messaging_ai: z() }));
  for (const x of r.rows) {
    const w = weeks[x.week - 1];
    if (!w || x.hour < 0 || x.hour > 23) continue;
    if (x.source === "voice") {
      w.voice[x.hour] = x.n;
      w.voice_ai[x.hour] = x.ai_n;
    } else {
      w.messaging[x.hour] = x.n;
      w.messaging_ai[x.hour] = x.ai_n;
    }
  }
  return { history_weeks: Math.max(0, first.rows[0]?.weeks ?? 0), weeks };
}

/** AI sessions that were in progress at `at` in reporting's history (simulated companies), moved `shiftMs` forward. */
export async function aiLiveFromHistory(c: Tx, tid: string, at: Date, shiftMs: number): Promise<BoardConversation[]> {
  const r = await c.query(
    `SELECT a.session_id, a.agent_name, a.channel, a.language, a.intent, a.started_at, a.outcome
       FROM rpt_ai_sessions a
      WHERE a.tenant_id = $1 AND a.started_at <= $2 AND a.started_at > $2::timestamptz - interval '2 hours'
        AND coalesce(a.ended_at, a.started_at + make_interval(secs => coalesce(a.duration_sec, 0))) > $2
      ORDER BY a.started_at LIMIT 200`,
    [tid, at],
  );
  return r.rows.map((x) => ({
    id: `ai:${x.session_id}`, kind: "ai" as const, channel: x.channel ?? "voice", handler: x.agent_name ?? "AI agent", extension: null,
    queue_id: null, queue: null, topic: topicLabel(x.intent), started_at: new Date((x.started_at as Date).getTime() + shiftMs).toISOString(),
    // The history knows how the conversation went on: one the AI agent finished was going well, a caller who gave up was not.
    mood: x.outcome === "contained" ? "positive" : x.outcome === "handoff" ? "neutral" : "at_risk",
    language: lang(x.language),
  }));
}

/** Messaging conversations AI agents are answering now (channels' own sessions). */
export async function aiLiveMessaging(c: Tx, tid: string, at: Date): Promise<BoardConversation[]> {
  const r = await c.query(
    `SELECT m.id::text AS id, a.agent_name, m.channel, m.language, m.subject, a.started_at, m.queue_id::text AS queue_id
       FROM chn_ai_sessions a
       JOIN chn_conversations m ON m.tenant_id = a.tenant_id AND m.id = a.conversation_id
      WHERE a.tenant_id = $1 AND a.state IN ('active', 'paused') AND m.status = 'bot'
        AND coalesce(a.last_turn_at, a.started_at) > $2::timestamptz - interval '30 minutes'
      ORDER BY a.started_at LIMIT 100`,
    [tid, at],
  );
  return r.rows.map((x) => ({
    id: `msg:${x.id}`, kind: "ai" as const, channel: x.channel, handler: x.agent_name, extension: null, queue_id: x.queue_id, queue: null,
    topic: snippet(x.subject), started_at: iso(x.started_at)!, mood: null, language: lang(x.language),
  }));
}

/**
 * Messaging conversations people are in at `at`: assigned to someone, not closed, with a message in the
 * last 30 minutes. `asOf` reads the history as it stood at `at` (a replayed day) instead of the current status.
 */
export async function peopleLiveMessaging(c: Tx, tid: string, at: Date, asOf: boolean, shiftMs: number): Promise<BoardConversation[]> {
  const r = await c.query(
    `SELECT m.id::text AS id, m.channel, m.language, m.subject, m.created_at, m.queue_id::text AS queue_id, m.queue_name,
            ag.display_name AS agent_name, sub.username AS extension
       FROM chn_conversations m
       LEFT JOIN acd_agents ag ON ag.tenant_id = m.tenant_id AND ag.id = coalesce(m.agent_id, m.last_agent_id)
       LEFT JOIN sip_subscribers sub ON sub.tenant_id = ag.tenant_id AND sub.id = ag.sip_subscriber_id
      WHERE m.tenant_id = $1 AND m.created_at <= $2 AND m.created_at > $2::timestamptz - interval '24 hours'
        AND m.assigned_at <= $2 AND (m.closed_at IS NULL OR m.closed_at > $2) AND ($3 OR m.status = 'assigned')
        AND EXISTS (SELECT 1 FROM chn_messages x WHERE x.tenant_id = m.tenant_id AND x.conversation_id = m.id
                       AND x.created_at <= $2 AND x.created_at > $2::timestamptz - interval '30 minutes')
      ORDER BY m.created_at DESC LIMIT 60`,
    [tid, at, asOf],
  );
  return r.rows.map((x) => ({
    id: `msg:${x.id}`, kind: "agent" as const, channel: x.channel, handler: x.agent_name ?? "Agent", extension: x.extension ?? null,
    queue_id: x.queue_id, queue: x.queue_name ?? null, topic: snippet(x.subject), started_at: new Date((x.created_at as Date).getTime() + shiftMs).toISOString(),
    mood: null, language: lang(x.language),
  }));
}

/** Fills topic and mood of messaging conversations from what the customer wrote up to `at`. */
export async function readMessages(c: Tx, tid: string, convs: BoardConversation[], at: Date): Promise<void> {
  const ids = convs.filter((x) => x.id.startsWith("msg:")).map((x) => x.id.slice(4));
  if (!ids.length) return;
  const r = await c.query<{ id: string; text: string }>(
    `SELECT x.conversation_id::text AS id, left(x.text, 400) AS text
       FROM chn_messages x
      WHERE x.tenant_id = $1 AND x.conversation_id = ANY ($2::uuid[]) AND x.direction = 'in' AND x.created_at <= $3
      ORDER BY x.conversation_id, x.created_at`,
    [tid, ids, at],
  );
  const lines = new Map<string, string[]>();
  for (const x of r.rows) lines.set(x.id, [...(lines.get(x.id) ?? []), x.text]);
  for (const cv of convs) {
    const l = lines.get(cv.id.slice(4));
    if (!l) continue;
    cv.topic ??= snippet(l[0]);
    cv.mood ??= moodFromText(l.slice(-6));
  }
}

/** Messaging conversations waiting for a person at `at`, per queue (e-mail is not a live channel and is left out). */
export async function messagingWaiting(c: Tx, tid: string, at: Date, asOf: boolean, shiftMs: number): Promise<Array<{ queue_id: string; waiting: number; since: string | null }>> {
  const r = await c.query<{ queue_id: string; waiting: number; since: Date | null }>(
    `SELECT m.queue_id::text AS queue_id, count(*)::int AS waiting, min(m.created_at) AS since
       FROM chn_conversations m
      WHERE m.tenant_id = $1 AND m.created_at <= $2 AND m.created_at > $2::timestamptz - interval '24 hours'
        AND m.queue_id IS NOT NULL AND m.channel <> 'email'
        AND (m.assigned_at IS NULL OR m.assigned_at > $2) AND (m.closed_at IS NULL OR m.closed_at > $2)
        AND ($3 OR m.status IN ('queued', 'offered', 'backlog'))
      GROUP BY 1`,
    [tid, at, asOf],
  );
  return r.rows.map((x) => ({ queue_id: x.queue_id, waiting: x.waiting, since: x.since ? new Date(x.since.getTime() + shiftMs).toISOString() : null }));
}

/** Voice agent sessions (GET /voice/sessions) as board conversations. */
export function aiLiveFromVoiceAgent(items: Array<Record<string, unknown>>): BoardConversation[] {
  return items.flatMap((s) => {
    const id = typeof s.session_id === "string" ? s.session_id : null;
    if (!id) return [];
    const started = typeof s.started_at === "string" && !Number.isNaN(Date.parse(s.started_at)) ? new Date(s.started_at).toISOString() : new Date().toISOString();
    return [{
      id: `ai:${id}`, kind: "ai" as const, channel: "voice", handler: typeof s.agent_name === "string" && s.agent_name ? s.agent_name : "AI agent", extension: null,
      queue_id: null, queue: typeof s.queue === "string" && s.queue ? s.queue : null, topic: topicLabel(typeof s.intent === "string" ? s.intent : null),
      started_at: started, mood: moodOf(typeof s.sentiment === "string" ? s.sentiment : null), language: lang(typeof s.language === "string" ? s.language : null),
    }];
  });
}

/** Small time-boxed cache for the reads that change slowly (habits, forecast weeks). */
export class Timed<T> {
  private m = new Map<string, { at: number; v: Promise<T> }>();
  constructor(private ttlMs: number, private max = 200) {}
  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.m.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.v;
    const v = load();
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value as string);
    this.m.set(key, { at: Date.now(), v });
    v.catch(() => this.m.delete(key));
    return v;
  }
}

export type { Db };
