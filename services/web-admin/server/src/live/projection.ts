import type { Envelope } from "../events/types.js";

/**
 * In-memory, per-tenant projection of live contact-center state, built only from
 * events. It reads two dialects:
 * - the platform's real events: call.* from pbx-control (ADR 0004: call_id,
 *   answered_by_extension, call.bridged), queue.* and agent.state_changed from the
 *   ACD (ADR 0005), and insight.* from conv-intel (ADR 0010);
 * - the dev simulator's events (call_uuid, queue, agent_extension, call.queued/offered,
 *   ai.*).
 * Internally a call is keyed by its A-leg uuid (`call_uuid` = ADR 0004 `call_id`).
 */

export type AgentState = "available" | "ringing" | "busy" | "wrap_up" | "away" | "offline";

/** ACD states (ADR 0005 §3) as the screens name them. */
const ACD_STATE: Record<string, AgentState> = {
  logged_out: "offline",
  available: "available",
  reserved: "ringing",
  on_call: "busy",
  wrap_up: "wrap_up",
  away: "away",
};
export const agentState = (s: string): AgentState => ACD_STATE[s] ?? (s as AgentState);
const ON_CALL = new Set<AgentState>(["ringing", "busy", "wrap_up"]);
export type CallState = "queued" | "ringing" | "talking" | "held" | "ended";

export interface LiveCall {
  call_uuid: string;
  caller_id_number: string;
  caller_name: string | null;
  /** Queue name shown on screens. */
  queue: string | null;
  /** ACD queue id (ADR 0005); queues are keyed by it when known. */
  queue_id?: string | null;
  /** ACD contact id (ADR 0005), when the call went through a queue. */
  contact_id?: string | null;
  language: string;
  direction: "inbound" | "outbound" | "internal";
  state: CallState;
  agent_extension: string | null;
  started_at: number;
  queued_at: number | null;
  answered_at: number | null;
  ended_at: number | null;
  sentiment: number | null;
  topic: string | null;
  /** When an AI agent handed this call over with a brief (P2-06); the brief is in callDetail. */
  ai_handoff_at?: number | null;
  /** A payment is being taken. hidden: everything that records or hears the call confirmed the pause; unsure: not all did. */
  payment?: "hidden" | "unsure" | null;
  /** Known only from a payment that was transferred with the customer: its end comes with that event, not call.ended. */
  payment_only?: boolean;
}

export interface LiveAgent {
  extension: string;
  name: string;
  state: AgentState;
  since: number;
  call_uuid: string | null;
  handled: number;
  talk_seconds: number;
  simulated_human: boolean;
  /** Away reason from the ACD (break, lunch, no_answer, ...). */
  reason?: string | null;
  /**
   * The state to return to when a call the ACD does not track (a direct extension call)
   * ends: the agent's last state off a call. The ACD stays the source of truth, so a
   * logged-out agent who takes a direct call is logged out again afterwards.
   */
  off_call_state?: AgentState;
}

export interface QueueStat {
  /** ACD queue id; set once the ACD has reported on this queue. */
  id?: string;
  name: string;
  waiting: number;
  longest_wait_since: number | null;
  offered: number;
  answered: number;
  abandoned: number;
  answered_in_sla: number;
  sla_seconds: number;
  handle_seconds: number;
  /** True once the ACD's queue.stats_updated drives the numbers (they are then not counted here). */
  external?: boolean;
  /** ACD's figure: answered within SLA / (answered + abandoned - short abandons). */
  service_level_pct?: number | null;
  /** Targets (P1-10, migration 073): the queue's own goal and abandon limit in %; null = none set. */
  service_level_goal_pct?: number | null;
  abandon_limit_pct?: number | null;
  /** ACD's figure: abandoned (less short abandons) / (answered + abandoned - short abandons). */
  abandon_rate_pct?: number | null;
  /** Targets the queue misses now ("service_level", "abandon"), as the ACD judged them. */
  below_target?: string[];
}

/** Today's contacts a queue needs before its targets are judged (as the ACD's TargetMinContacts). */
export const TARGET_MIN_CONTACTS = 10;
/** Service level shown as a reference when a queue has no goal of its own (never called its goal). */
export const SL_REFERENCE_PCT = 80;

export interface QueueTargets {
  serviceLevel: number | null;
  abandonRate: number | null;
  goal: number | null;
  limit: number | null;
  below: Array<"service_level" | "abandon">;
}

/**
 * A queue against its own targets. ACD queues carry the ACD's judgement; simulated queues (demo
 * companies) are judged here the same way: at least TARGET_MIN_CONTACTS contacts today, service
 * level under the goal, abandon rate over the limit. No goal or limit set: never below target.
 */
export function queueTargets(q: QueueStat): QueueTargets {
  const den = q.answered + q.abandoned;
  const serviceLevel = q.service_level_pct ?? (q.sla_seconds > 0 && den ? Math.round((1000 * q.answered_in_sla) / den) / 10 : null);
  const abandonRate = q.abandon_rate_pct ?? (den ? Math.round((1000 * q.abandoned) / den) / 10 : null);
  const goal = q.service_level_goal_pct ?? null;
  const limit = q.abandon_limit_pct ?? null;
  let below: QueueTargets["below"];
  if (q.external && q.below_target) below = q.below_target.filter((x): x is "service_level" | "abandon" => x === "service_level" || x === "abandon");
  else {
    below = [];
    if (den >= TARGET_MIN_CONTACTS) {
      if (goal != null && serviceLevel != null && serviceLevel < goal) below.push("service_level");
      if (limit != null && abandonRate != null && abandonRate > limit) below.push("abandon");
    }
  }
  return { serviceLevel, abandonRate, goal, limit, below };
}

export interface Segment {
  at: number; speaker: "customer" | "agent" | "ai"; text: string; lang: string;
  /** conv-intel's sequence number, and the live translation of the line when one arrived (P2-10). */
  seq?: number; translation?: string; translation_lang?: string;
}
export interface Suggestion {
  id: string; at: number; kind: string; title: string; text: string;
  /** P2-09 replies: rule, knowledge or model; the customer's language; the reply in English when that is not en. */
  source?: string; language?: string; english?: string; rephrase_of?: string;
  citations?: Array<{ article_id: string; title: string }>;
}
/** A "detected so far" chip on a live call (P2-09, insight.detected_updated). */
export interface DetectedChip { kind: string; label: string; value: string }
/** What an AI agent tells the person taking over its call (P2-06, voice.handoff_requested). */
export interface AiBrief {
  at: number;
  agent: { id: string | null; name: string | null };
  /** One line, said or shown before the call connects. */
  brief: string;
  summary: string;
  sentiment: "negative" | "neutral" | "positive" | null;
  intent: string | null;
  reason: string | null;
  language: string | null;
  /** Only whether and how the caller was verified, never other facts. */
  identity: { verified: boolean; otp_verified?: boolean; method?: string };
  actions: Array<{ tool: string; label: string; outcome: string }>;
  queue: string | null;
}

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** The brief from a voice.handoff_requested event, keeping only what the agent's screen needs. */
export function briefFrom(env: Envelope): { callId: string; brief: AiBrief } | null {
  if (env.type !== "zc.voice.handoff_requested") return null;
  const d = (env.data ?? {}) as Record<string, any>;
  const callId = callIdOf(env);
  if (!callId) return null;
  const ident = (d.identity && typeof d.identity === "object" ? d.identity : {}) as Record<string, unknown>;
  const identity: AiBrief["identity"] = { verified: ident.verified === true };
  if (ident.otp_verified === true) identity.otp_verified = true;
  const method = str(ident.method, 40);
  if (method) identity.method = method;
  const sentiment = d.sentiment === "negative" || d.sentiment === "neutral" || d.sentiment === "positive" ? d.sentiment : null;
  const actions = (Array.isArray(d.actions) ? d.actions : []).slice(-10).flatMap((a: any) => {
    const tool = str(a?.tool, 64);
    return tool ? [{ tool, label: str(a?.label, 80) ?? tool, outcome: str(a?.outcome, 40) ?? "done" }] : [];
  });
  return {
    callId,
    brief: {
      at: Date.parse(d.handed_over_at ?? env.time) || Date.parse(env.time) || Date.now(),
      agent: { id: str(d.agent?.id, 64), name: str(d.agent?.name, 120) },
      brief: str(d.brief, 300) ?? "",
      summary: str(d.summary, 1200) ?? "",
      sentiment,
      intent: str(d.intent, 80),
      reason: str(d.reason, 40),
      language: str(d.language, 16),
      identity,
      actions,
      queue: str(d.queue, 120),
    },
  };
}

export interface Alert { id: string; at: number; severity: "info" | "warning" | "critical"; message: string; call_uuid?: string; agent_extension?: string;
  /** "emergency": someone dialled an emergency number. Others come from the supervisor AI. */
  kind?: "emergency" }

export type MonitorMode = "listen" | "whisper" | "barge";
/** A supervisor on a live call (ADR 0060). `since`: when they joined, or while their phone rings, when they asked. */
export interface LiveMonitor {
  id: string;
  call_id: string;
  mode: MonitorMode;
  /** paused: a payment is being taken, the supervisor hears nothing. */
  state: "ringing" | "active" | "paused" | "ended";
  supervisor_user_id: string;
  supervisor_name: string;
  agent_extension: string;
  /** Whether the company tells the agent. False: nothing of this may reach the agent's screen. */
  agent_notified: boolean;
  since: number;
}

/** How long an emergency call stays on the supervisors' screens. */
export const EMERGENCY_ALERT_MS = 30 * 60_000;
export const emergencyAlerts = (alerts: Alert[], now = Date.now()) => alerts.filter((a) => a.kind === "emergency" && now - a.at < EMERGENCY_ALERT_MS);

/** The call an event is about: ADR 0004 `call_id`, or the simulator's `call_uuid`. */
export function callIdOf(env: Envelope): string | null {
  const d = env.data as Record<string, any> | null;
  return (d?.call_id ?? d?.call_uuid ?? null) as string | null;
}

/** A transcript line carried by an event (insight.segment_transcribed or the simulator's call.transcript_segment). */
export function segmentFrom(env: Envelope): { callId: string; seg: Segment } | null {
  if (env.type !== "zc.insight.segment_transcribed" && env.type !== "zc.call.transcript_segment") return null;
  const d = env.data as Record<string, any>;
  const callId = callIdOf(env);
  if (!callId) return null;
  const speaker = d.speaker === "agent" ? "agent" : d.speaker === "system" || d.speaker === "ai" ? "ai" : "customer";
  const seg: Segment = { at: Date.parse(env.time) || Date.now(), speaker, text: String(d.text ?? ""), lang: d.lang ?? "en" };
  if (typeof d.seq === "number") seg.seq = d.seq;
  return { callId, seg };
}

/** A live translation of one transcript line (insight.segment_translated, P2-10). */
export function translationFrom(env: Envelope): { callId: string; seq: number; translation: string; lang: string } | null {
  if (env.type !== "zc.insight.segment_translated") return null;
  const d = env.data as Record<string, any>;
  const callId = callIdOf(env);
  if (!callId || typeof d.seq !== "number" || typeof d.translation !== "string" || !d.translation) return null;
  return { callId, seq: d.seq, translation: d.translation.slice(0, 2000), lang: String(d.target_lang ?? "") };
}

/** The transcript with one line's translation added (a new array when it changed). */
export function withTranslation(segs: Segment[], t: { seq: number; translation: string; lang: string }): Segment[] {
  const i = segs.findIndex((x) => x.seq === t.seq);
  if (i < 0) return segs;
  const out = segs.slice();
  out[i] = { ...segs[i]!, translation: t.translation, translation_lang: t.lang };
  return out;
}

/** A copilot suggestion carried by an event (insight.suggestion_made or the simulator's ai.suggestion_made). */
export function suggestionFrom(env: Envelope): { callId: string; sug: Suggestion } | null {
  if (env.type !== "zc.insight.suggestion_made" && env.type !== "zc.ai.suggestion_made") return null;
  const d = env.data as Record<string, any>;
  const callId = callIdOf(env);
  if (!callId) return null;
  const sug: Suggestion = { id: d.suggestion_id ?? env.id, at: Date.parse(env.time) || Date.now(), kind: d.kind, title: d.title, text: d.text };
  if (typeof d.source === "string") sug.source = d.source;
  if (typeof d.language === "string" && d.language) sug.language = d.language;
  if (typeof d.english === "string" && d.english) sug.english = d.english;
  if (typeof d.rephrase_of === "string" && d.rephrase_of) sug.rephrase_of = d.rephrase_of;
  if (Array.isArray(d.citations) && d.citations.length) sug.citations = d.citations.map((c: any) => ({ article_id: String(c?.article_id ?? ""), title: String(c?.title ?? "") }));
  return { callId, sug };
}

/** The "detected so far" chips carried by insight.detected_updated (P2-09). */
export function detectedFrom(env: Envelope): { callId: string; chips: DetectedChip[] } | null {
  if (env.type !== "zc.insight.detected_updated") return null;
  const d = env.data as Record<string, any>;
  const callId = callIdOf(env);
  if (!callId || !Array.isArray(d.chips)) return null;
  return { callId, chips: d.chips.slice(0, 12).map((c: any) => ({ kind: String(c?.kind ?? ""), label: String(c?.label ?? ""), value: String(c?.value ?? "") })) };
}

const SLA_SECONDS = 20;
const KEEP_ENDED_MS = 90_000;

export class TenantLive {
  calls = new Map<string, LiveCall>();
  agents = new Map<string, LiveAgent>();
  queues = new Map<string, QueueStat>();
  alerts: Alert[] = [];
  /** Supervisors on calls now, by session id. */
  monitors = new Map<string, LiveMonitor>();
  transcripts = new Map<string, Segment[]>();
  suggestions = new Map<string, Suggestion[]>();
  /** "Detected so far" chips by call id (P2-09). */
  detected = new Map<string, DetectedChip[]>();
  /** AI handover briefs by call id (P2-06); kept with the call, served only through callDetail. */
  briefs = new Map<string, AiBrief>();
  /** ACD queue id -> queue name shown on screens. */
  queueNames = new Map<string, string>();
  /** ACD contact id -> call id, to place agents on the right call. */
  contacts = new Map<string, string>();
  day = new Date().toDateString();
  last_event_at = 0;

  /** Targets of simulated queues (demo companies), by display name; ACD queues carry their own. */
  targets = new Map<string, { goal: number | null; limit: number | null }>();

  setTargets(name: string, goal: number | null, limit: number | null) {
    this.targets.set(name, { goal, limit });
    const q = this.queues.get(name);
    if (q && !q.external) Object.assign(q, { service_level_goal_pct: goal, abandon_limit_pct: limit });
  }

  /** Queue row by key: the ACD queue id when known, else the name (simulator). */
  private queue(key: string, name?: string | null): QueueStat {
    let q = this.queues.get(key);
    if (q && name) q.name = name;
    if (!q) {
      const t = this.targets.get(name ?? key);
      q = { name: name ?? key, waiting: 0, longest_wait_since: null, offered: 0, answered: 0, abandoned: 0, answered_in_sla: 0, sla_seconds: SLA_SECONDS, handle_seconds: 0,
        service_level_goal_pct: t?.goal ?? null, abandon_limit_pct: t?.limit ?? null };
      this.queues.set(key, q);
    }
    return q;
  }

  /**
   * Display name for an ACD queue id. The ACD's display name (from queue.stats_updated) wins
   * over the internal name that contact events carry.
   */
  private queueName(id: string | null | undefined, fallback?: string | null): string | null {
    if (!id) return fallback ?? null;
    if (fallback && !this.queueNames.has(id)) this.queueNames.set(id, fallback);
    return this.queueNames.get(id) ?? fallback ?? "Queue";
  }

  /** Counters for a call's queue when we count them ourselves (the simulator); null when the ACD reports it. */
  private counted(c: LiveCall): QueueStat | null {
    const key = c.queue_id ?? c.queue;
    if (!key) return null;
    const q = this.queue(key, c.queue);
    return q.external ? null : q;
  }

  private agent(ext: string, name?: string): LiveAgent {
    let a = this.agents.get(ext);
    if (!a) {
      a = { extension: ext, name: name ?? `Ext ${ext}`, state: "offline", since: Date.now(), call_uuid: null, handled: 0, talk_seconds: 0, simulated_human: false };
      this.agents.set(ext, a);
    } else if (name) a.name = name;
    return a;
  }

  private newCall(id: string, at: number, d: Record<string, any>): LiveCall {
    return {
      call_uuid: id,
      caller_id_number: d.caller_id_number ?? d.caller_number ?? "unknown",
      caller_name: d.caller_id_name ?? d.caller_name ?? null,
      queue: null,
      queue_id: null,
      contact_id: null,
      language: d.language ?? "en",
      direction: d.direction ?? "inbound",
      state: "ringing",
      agent_extension: null,
      started_at: at,
      queued_at: null,
      answered_at: null,
      ended_at: null,
      sentiment: null,
      topic: d.topic ?? d.intent ?? null,
      ai_handoff_at: this.briefs.get(id)?.at ?? null,
    };
  }

  /** The call, created from what this event knows if call.started was missed (e.g. web-admin restarted). */
  private callFor(id: string | null, at: number, d: Record<string, any>): LiveCall | null {
    if (!id) return null;
    let c = this.calls.get(id);
    if (!c) {
      c = this.newCall(id, at, d);
      this.calls.set(id, c);
    }
    return c;
  }

  private recomputeWaiting() {
    for (const q of this.queues.values()) {
      if (q.external) continue;
      q.waiting = 0;
      q.longest_wait_since = null;
    }
    for (const c of this.calls.values()) {
      const key = c.queue_id ?? c.queue;
      if (c.state === "queued" && key) {
        const q = this.queue(key, c.queue);
        if (q.external) continue;
        q.waiting++;
        const since = c.queued_at ?? c.started_at;
        q.longest_wait_since = q.longest_wait_since === null ? since : Math.min(q.longest_wait_since, since);
      }
    }
  }

  /** Puts an agent on a call (ringing or talking), releasing nobody else. */
  private seat(c: LiveCall, ext: string, state: AgentState, at: number) {
    c.agent_extension = ext;
    const a = this.agent(ext);
    if (!ON_CALL.has(a.state)) a.off_call_state = a.state;
    if (a.state !== state) a.since = at;
    a.state = state;
    a.call_uuid = c.call_uuid;
  }

  private release(a: LiveAgent, at: number) {
    a.state = a.off_call_state ?? "offline";
    a.since = at;
    a.call_uuid = null;
  }
  private answered(c: LiveCall, ext: string, at: number) {
    const first = c.answered_at === null;
    c.state = "talking";
    c.answered_at ??= at;
    this.seat(c, ext, "busy", at);
    const q = first ? this.counted(c) : null;
    if (q) {
      q.answered++;
      if ((at - (c.queued_at ?? c.started_at)) / 1000 <= q.sla_seconds) q.answered_in_sla++;
    }
  }

  private stats(d: Record<string, any>, at: number) {
    const name = String(d.display_name || d.name || "Queue");
    if (d.queue_id) {
      this.queueNames.set(d.queue_id, name);
      for (const c of this.calls.values()) if (c.queue_id === d.queue_id) c.queue = name;
    }
    const q = this.queue(d.queue_id ?? name, name);
    const t = d.today ?? {};
    Object.assign(q, {
      id: d.queue_id,
      external: true,
      waiting: Number(d.waiting ?? 0),
      longest_wait_since: d.waiting ? (Date.parse(d.at) || at) - Number(d.longest_wait_seconds ?? 0) * 1000 : null,
      offered: Number(t.offered ?? 0),
      answered: Number(t.answered ?? 0),
      abandoned: Number(t.abandoned ?? 0),
      answered_in_sla: Number(t.answered_within_sla ?? 0),
      sla_seconds: Number(d.sla_seconds ?? SLA_SECONDS),
      handle_seconds: Math.round(Number(d.avg_talk_seconds ?? 0) * Number(t.answered ?? 0)),
      service_level_pct: d.service_level_pct ?? null,
      service_level_goal_pct: d.service_level_goal_pct ?? null,
      abandon_limit_pct: d.abandon_limit_pct ?? null,
      abandon_rate_pct: d.abandon_rate_pct ?? null,
      below_target: Array.isArray(d.below_target) ? d.below_target.map(String) : [],
    });
  }

  private agentChanged(d: Record<string, any>, at: number) {
    if (d.extension == null) return; // digital-only agent: no phone, not on these screens
    const a = this.agent(String(d.extension), d.display_name ?? d.name);
    const state = agentState(String(d.state));
    const since = d.since ? Date.parse(d.since) || at : at;
    if (a.state !== state) a.since = since;
    a.state = state;
    if (!ON_CALL.has(state)) a.off_call_state = state;
    a.reason = d.reason ?? null;
    const viaContact = d.contact_id ? this.contacts.get(d.contact_id) ?? null : null;
    const onCall = state === "ringing" || state === "busy" || state === "wrap_up";
    a.call_uuid = d.call_uuid ?? viaContact ?? (onCall ? a.call_uuid : null);
    if (typeof d.simulated_human === "boolean") a.simulated_human = d.simulated_human;
  }

  apply(env: Envelope): void {
    const at = Date.parse(env.time) || Date.now();
    this.last_event_at = Math.max(this.last_event_at, at);
    const today = new Date(at).toDateString();
    if (today !== this.day) {
      this.day = today;
      for (const q of this.queues.values()) if (!q.external) Object.assign(q, { offered: 0, answered: 0, abandoned: 0, answered_in_sla: 0, handle_seconds: 0 });
      for (const a of this.agents.values()) Object.assign(a, { handled: 0, talk_seconds: 0 });
    }
    const d = (env.data ?? {}) as Record<string, any>;
    const id = callIdOf(env);
    switch (env.type) {
      case "zc.agent.state_changed":
        this.agentChanged(d, at);
        break;

      case "zc.monitor.updated":
        if (d.state === "ended") this.monitors.delete(String(d.id));
        else this.monitors.set(String(d.id), d as LiveMonitor);
        break;

      // Someone dialled an emergency number: shown until it is EMERGENCY_ALERT_MS old, also after the call ends.
      case "zc.call.emergency": {
        const alertId = `emergency-${id ?? env.id}`;
        if (this.alerts.some((x) => x.id === alertId)) break;
        this.alerts.unshift({ id: alertId, at, severity: "critical", kind: "emergency", message: `Emergency call: extension ${d.extension ?? "unknown"} dialled ${d.number ?? "an emergency number"}`, call_uuid: id ?? undefined, agent_extension: d.extension ?? undefined });
        break;
      }

      // ---- calls (pbx-control, ADR 0004; the simulator uses the same types) ----
      case "zc.call.started": {
        if (!id) break;
        const prev = this.calls.get(id);
        const c = this.newCall(id, Date.parse(d.started_at) || at, d);
        if (prev) Object.assign(c, { queue: prev.queue, queue_id: prev.queue_id, contact_id: prev.contact_id, state: prev.state, queued_at: prev.queued_at, agent_extension: prev.agent_extension, answered_at: prev.answered_at, payment: prev.payment });
        // The simulator names the queue on call.started; real calls get it from the ACD's contact events.
        if (d.queue && !d.call_id) {
          c.queue = d.queue;
          if (!prev) c.state = "queued";
        }
        this.calls.set(id, c);
        break;
      }
      case "zc.call.queued": {
        // simulator only; the ACD's queue.contact.enqueued below is the real counterpart
        const c = id ? this.calls.get(id) : undefined;
        if (!c) break;
        const first = c.queued_at === null;
        c.queue = d.queue ?? c.queue;
        c.state = "queued";
        c.queued_at ??= at;
        c.agent_extension = null;
        const q = first ? this.counted(c) : null;
        if (q) q.offered++;
        this.recomputeWaiting();
        break;
      }
      case "zc.call.offered": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c) break;
        c.state = "ringing";
        this.seat(c, String(d.agent_extension), "ringing", at);
        this.recomputeWaiting();
        break;
      }
      case "zc.call.answered": {
        const c = this.callFor(id, at, d);
        if (!c) break;
        // Real: null when an application (IVR, queue music) answered; the agent comes later with call.bridged.
        const ext = d.answered_by_extension ?? d.agent_extension ?? null;
        if (ext == null) break;
        this.answered(c, String(ext), Date.parse(d.answered_at) || at);
        this.recomputeWaiting();
        break;
      }
      case "zc.call.bridged": {
        const c = this.callFor(id, at, d);
        if (!c || d.extension == null) break;
        if (d.contact_id) {
          c.contact_id = d.contact_id;
          this.contacts.set(d.contact_id, c.call_uuid);
        }
        if (d.queue_id) {
          c.queue_id ??= d.queue_id;
          c.queue ??= this.queueName(d.queue_id);
        }
        this.answered(c, String(d.extension), at);
        this.recomputeWaiting();
        break;
      }
      case "zc.call.bridge_failed": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c || c.state !== "ringing") break;
        c.state = "queued";
        c.agent_extension = null;
        this.recomputeWaiting();
        break;
      }
      case "zc.call.held":
      case "zc.call.resumed": {
        const c = id ? this.calls.get(id) : undefined;
        if (c && c.state !== "ended") c.state = env.type === "zc.call.held" ? "held" : "talking";
        break;
      }
      case "zc.call.payment_pause": {
        let c = id ? this.calls.get(id) : undefined;
        if (d.paused === true && d.extension != null && c?.state !== "ended") {
          // Transferred during the payment: this agent has the customer now, and must see the pause to end it.
          const ext = String(d.extension);
          const known = !!c;
          c = this.callFor(id, at, d) ?? undefined;
          if (!c) break;
          if (!known) c.payment_only = true; // a leg that went on by itself: no call.ended comes for it
          const before = c.agent_extension && c.agent_extension !== ext ? this.agent(c.agent_extension) : null;
          if (before && !c.contact_id && before.call_uuid === c.call_uuid) this.release(before, at); // else the ACD says
          c.state = "talking";
          c.answered_at ??= at;
          this.seat(c, ext, "busy", at);
        }
        if (c?.payment_only && d.ended === true) {
          c.state = "ended";
          c.payment = null;
          c.ended_at = at;
          const a = c.agent_extension ? this.agent(c.agent_extension) : null;
          if (a && a.call_uuid === c.call_uuid) this.release(a, at);
        }
        if (c && c.state !== "ended") c.payment = d.paused !== true ? null : d.confirmed === true ? "hidden" : "unsure";
        break;
      }
      case "zc.call.ended": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c || c.state === "ended") break;
        const wasWaiting = c.state === "queued" || c.state === "ringing";
        const endedAt = Date.parse(d.ended_at) || at;
        c.state = "ended";
        c.payment = null;
        c.ended_at = endedAt;
        if (c.answered_at) {
          const secs = Math.max(0, Math.round((endedAt - c.answered_at) / 1000));
          const q = this.counted(c);
          if (q) q.handle_seconds += secs;
          if (c.agent_extension) {
            const a = this.agent(c.agent_extension);
            a.handled++;
            a.talk_seconds += secs;
            // A direct call (no queue): nobody else will move the agent off it.
            if (!c.contact_id && a.call_uuid === c.call_uuid && a.state === "busy" && !c.queue && !c.queue_id) {
              a.state = a.off_call_state ?? "offline";
              a.since = endedAt;
              a.call_uuid = null;
            }
          }
        } else if (wasWaiting) {
          const q = this.counted(c);
          if (q) q.abandoned++;
          if (c.agent_extension) {
            const a = this.agent(c.agent_extension);
            if (a.call_uuid === c.call_uuid && a.state === "ringing") {
              a.state = a.off_call_state ?? "offline";
              a.since = endedAt;
              a.call_uuid = null;
            }
          }
        }
        this.recomputeWaiting();
        break;
      }

      // ---- queues (ACD, ADR 0005) ----
      case "zc.queue.contact.enqueued": {
        if (!id) break; // chat, WhatsApp and email contacts are not calls
        const c = this.callFor(id, at, d);
        if (!c || c.state === "ended") break;
        c.contact_id = d.contact_id ?? c.contact_id;
        if (d.contact_id) this.contacts.set(d.contact_id, c.call_uuid);
        c.queue_id = d.queue_id ?? c.queue_id;
        c.queue = this.queueName(d.queue_id, d.queue_name);
        c.state = "queued";
        c.queued_at ??= Date.parse(d.enqueued_at) || at;
        c.agent_extension = null;
        if (d.language) c.language = d.language;
        if (d.intent) c.topic ??= d.intent;
        this.recomputeWaiting();
        break;
      }
      case "zc.queue.contact.offered": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c || c.state === "ended" || d.extension == null) break;
        c.state = "ringing";
        this.seat(c, String(d.extension), "ringing", at);
        this.recomputeWaiting();
        break;
      }
      case "zc.queue.contact.offer_failed": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c || c.state !== "ringing") break;
        c.state = "queued";
        c.agent_extension = null;
        this.recomputeWaiting();
        break;
      }
      case "zc.queue.contact.answered": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c || c.state === "ended" || d.extension == null) break;
        this.answered(c, String(d.extension), at);
        this.recomputeWaiting();
        break;
      }
      case "zc.queue.contact.overflowed": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c) break;
        if (d.target?.type === "queue") {
          c.queue_id = d.target.value;
          c.queue = this.queueName(d.target.value);
          c.state = "queued";
          c.agent_extension = null;
        }
        this.recomputeWaiting();
        break;
      }
      case "zc.queue.contact.abandoned": {
        const c = id ? this.calls.get(id) : undefined;
        if (c && c.state !== "ended") {
          c.state = "ended";
          c.ended_at = at;
        }
        this.recomputeWaiting();
        break;
      }
      case "zc.queue.stats_updated":
        this.stats(d, at);
        break;
      case "zc.queue.below_target":
      case "zc.queue.on_target": {
        // The ACD's crossing events: keep the flag even when the next stats snapshot is a while away.
        const key = d.queue_id ? String(d.queue_id) : null;
        const q = key ? this.queues.get(key) : undefined;
        if (q) q.below_target = Array.isArray(d.below_target) ? d.below_target.map(String) : [];
        break;
      }

      // ---- transcripts, sentiment, copilot (conv-intel, ADR 0010; the simulator's call/ai events) ----
      case "zc.insight.segment_transcribed":
      case "zc.call.transcript_segment": {
        const s = segmentFrom(env);
        if (!s) break;
        const list = this.transcripts.get(s.callId) ?? [];
        list.push(s.seg);
        if (list.length > 60) list.shift();
        this.transcripts.set(s.callId, list);
        break;
      }
      case "zc.insight.sentiment_scored":
      case "zc.ai.sentiment_scored": {
        const c = id ? this.calls.get(id) : undefined;
        if (c) c.sentiment = Number(d.score);
        break;
      }
      case "zc.insight.suggestion_made":
      case "zc.ai.suggestion_made": {
        const s = suggestionFrom(env);
        if (!s) break;
        const list = (this.suggestions.get(s.callId) ?? []).filter((x) => x.id !== s.sug.id);
        list.unshift(s.sug);
        if (list.length > 8) list.pop();
        this.suggestions.set(s.callId, list);
        break;
      }
      case "zc.insight.segment_translated": {
        const x = translationFrom(env);
        const list = x ? this.transcripts.get(x.callId) : undefined;
        if (x && list) this.transcripts.set(x.callId, withTranslation(list, x));
        break;
      }
      case "zc.insight.detected_updated": {
        const x = detectedFrom(env);
        if (x) this.detected.set(x.callId, x.chips);
        break;
      }
      case "zc.insight.alert_raised":
      case "zc.ai.alert_raised": {
        const alertId = d.alert_id ?? env.id;
        this.alerts = this.alerts.filter((x) => x.id !== alertId);
        this.alerts.unshift({ id: alertId, at, severity: d.severity ?? "warning", message: String(d.message), call_uuid: id ?? undefined, agent_extension: d.agent_extension ?? undefined });
        if (this.alerts.length > 30) this.alerts.pop();
        break;
      }
      // ---- AI agent handover (voice-agent, ADR 0011 §5, P2-06) ----
      case "zc.voice.handoff_requested": {
        if (!id) break;
        const b = briefFrom(env);
        if (b) this.briefs.set(id, b.brief);
        const c = this.calls.get(id);
        if (c) {
          c.ai_handoff_at = b?.brief.at ?? at;
          if (b?.brief.intent) c.topic ??= b.brief.intent;
        }
        break;
      }
      case "zc.insight.alert_resolved":
        this.alerts = this.alerts.filter((x) => x.id !== d.alert_id);
        break;
    }
  }

  /**
   * Seeds the projection from the ACD's GET /wallboard snapshot (ADR 0005 §9), so
   * queues, agents and waiting callers show at once instead of after the next event.
   */
  loadAcdWallboard(w: { queues?: any[]; agents?: any[]; contacts?: any[]; at?: string }) {
    const at = (w.at && Date.parse(w.at)) || Date.now();
    for (const q of w.queues ?? []) this.stats(q, at);
    for (const ct of w.contacts ?? []) {
      if (!ct.call_id) continue;
      const c = this.callFor(ct.call_id, at, ct);
      if (!c) continue;
      c.contact_id = ct.contact_id;
      this.contacts.set(ct.contact_id, c.call_uuid);
      c.queue_id = ct.queue_id;
      c.queue = this.queueName(ct.queue_id);
      c.queued_at = Date.parse(ct.enqueued_at) || at;
      c.started_at = Math.min(c.started_at, c.queued_at);
      if (ct.language) c.language = ct.language;
      if (ct.intent) c.topic ??= ct.intent;
      if (ct.status === "waiting") c.state = "queued";
      else if (ct.status === "connected") {
        c.state = "talking";
        c.answered_at ??= at;
      } else c.state = "ringing";
    }
    for (const a of w.agents ?? []) this.agentChanged(a, at);
    for (const a of this.agents.values()) {
      const c = a.call_uuid ? this.calls.get(a.call_uuid) : undefined;
      if (c && (a.state === "ringing" || a.state === "busy")) c.agent_extension = a.extension;
    }
    this.recomputeWaiting();
  }

  /** Drops ended calls after a short grace period so they can still be shown as "just ended". */
  prune(now = Date.now()) {
    const held = new Set([...this.agents.values()].map((a) => a.call_uuid));
    for (const [id, c] of this.calls) {
      // Keep ended calls an agent is still wrapping up.
      if (c.ended_at && now - c.ended_at > KEEP_ENDED_MS && !held.has(id)) {
        this.calls.delete(id);
        this.transcripts.delete(id);
        this.suggestions.delete(id);
        this.detected.delete(id);
        this.briefs.delete(id);
        if (c.contact_id) this.contacts.delete(c.contact_id);
      }
    }
    // A brief for a call this projection never saw (e.g. started before a restart): drop it after a while.
    for (const [id, b] of this.briefs) if (!this.calls.has(id) && now - b.at > 30 * 60_000) this.briefs.delete(id);
  }

  snapshot() {
    this.prune();
    return {
      server_time: Date.now(),
      calls: [...this.calls.values()],
      agents: [...this.agents.values()].sort((a, b) => a.extension.localeCompare(b.extension)),
      queues: [...this.queues.values()].sort((a, b) => a.name.localeCompare(b.name)),
      alerts: this.alerts,
      monitors: [...this.monitors.values()],
    };
  }

  /** Rebuilds a projection from snapshot() output (used by the browser). */
  static fromSnapshot(s: ReturnType<TenantLive["snapshot"]>): TenantLive {
    const t = new TenantLive();
    s.calls.forEach((c) => {
      t.calls.set(c.call_uuid, { ...c });
      if (c.contact_id) t.contacts.set(c.contact_id, c.call_uuid);
    });
    s.agents.forEach((a) => t.agents.set(a.extension, { ...a }));
    s.queues.forEach((q) => {
      t.queues.set(q.id ?? q.name, { ...q });
      if (q.id) t.queueNames.set(q.id, q.name);
      if (!q.external) t.targets.set(q.name, { goal: q.service_level_goal_pct ?? null, limit: q.abandon_limit_pct ?? null });
    });
    t.alerts = [...s.alerts];
    (s.monitors ?? []).forEach((m) => t.monitors.set(m.id, { ...m }));
    t.last_event_at = s.server_time;
    return t;
  }

  callDetail(uuid: string) {
    const call = this.calls.get(uuid);
    if (!call) return null;
    return { call, transcript: this.transcripts.get(uuid) ?? [], suggestions: this.suggestions.get(uuid) ?? [], detected: this.detected.get(uuid) ?? [], brief: this.briefs.get(uuid) ?? null };
  }
}
