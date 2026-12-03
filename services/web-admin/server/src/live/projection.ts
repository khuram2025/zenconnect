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
}

export interface Segment { at: number; speaker: "customer" | "agent" | "ai"; text: string; lang: string }
export interface Suggestion { id: string; at: number; kind: string; title: string; text: string }
export interface Alert { id: string; at: number; severity: "info" | "warning" | "critical"; message: string; call_uuid?: string; agent_extension?: string }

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
  return { callId, seg: { at: Date.parse(env.time) || Date.now(), speaker, text: String(d.text ?? ""), lang: d.lang ?? "en" } };
}

/** A copilot suggestion carried by an event (insight.suggestion_made or the simulator's ai.suggestion_made). */
export function suggestionFrom(env: Envelope): { callId: string; sug: Suggestion } | null {
  if (env.type !== "zc.insight.suggestion_made" && env.type !== "zc.ai.suggestion_made") return null;
  const d = env.data as Record<string, any>;
  const callId = callIdOf(env);
  if (!callId) return null;
  return { callId, sug: { id: d.suggestion_id ?? env.id, at: Date.parse(env.time) || Date.now(), kind: d.kind, title: d.title, text: d.text } };
}

const SLA_SECONDS = 20;
const KEEP_ENDED_MS = 90_000;

export class TenantLive {
  calls = new Map<string, LiveCall>();
  agents = new Map<string, LiveAgent>();
  queues = new Map<string, QueueStat>();
  alerts: Alert[] = [];
  transcripts = new Map<string, Segment[]>();
  suggestions = new Map<string, Suggestion[]>();
  /** ACD queue id -> queue name shown on screens. */
  queueNames = new Map<string, string>();
  /** ACD contact id -> call id, to place agents on the right call. */
  contacts = new Map<string, string>();
  day = new Date().toDateString();
  last_event_at = 0;

  /** Queue row by key: the ACD queue id when known, else the name (simulator). */
  private queue(key: string, name?: string | null): QueueStat {
    let q = this.queues.get(key);
    if (q && name) q.name = name;
    if (!q) {
      q = { name: name ?? key, waiting: 0, longest_wait_since: null, offered: 0, answered: 0, abandoned: 0, answered_in_sla: 0, sla_seconds: SLA_SECONDS, handle_seconds: 0 };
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

      // ---- calls (pbx-control, ADR 0004; the simulator uses the same types) ----
      case "zc.call.started": {
        if (!id) break;
        const prev = this.calls.get(id);
        const c = this.newCall(id, Date.parse(d.started_at) || at, d);
        if (prev) Object.assign(c, { queue: prev.queue, queue_id: prev.queue_id, contact_id: prev.contact_id, state: prev.state, queued_at: prev.queued_at, agent_extension: prev.agent_extension, answered_at: prev.answered_at });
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
      case "zc.call.ended": {
        const c = id ? this.calls.get(id) : undefined;
        if (!c || c.state === "ended") break;
        const wasWaiting = c.state === "queued" || c.state === "ringing";
        const endedAt = Date.parse(d.ended_at) || at;
        c.state = "ended";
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
      case "zc.insight.alert_raised":
      case "zc.ai.alert_raised": {
        const alertId = d.alert_id ?? env.id;
        this.alerts = this.alerts.filter((x) => x.id !== alertId);
        this.alerts.unshift({ id: alertId, at, severity: d.severity ?? "warning", message: String(d.message), call_uuid: id ?? undefined, agent_extension: d.agent_extension ?? undefined });
        if (this.alerts.length > 30) this.alerts.pop();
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
        if (c.contact_id) this.contacts.delete(c.contact_id);
      }
    }
  }

  snapshot() {
    this.prune();
    return {
      server_time: Date.now(),
      calls: [...this.calls.values()],
      agents: [...this.agents.values()].sort((a, b) => a.extension.localeCompare(b.extension)),
      queues: [...this.queues.values()].sort((a, b) => a.name.localeCompare(b.name)),
      alerts: this.alerts,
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
    });
    t.alerts = [...s.alerts];
    t.last_event_at = s.server_time;
    return t;
  }

  callDetail(uuid: string) {
    const call = this.calls.get(uuid);
    if (!call) return null;
    return { call, transcript: this.transcripts.get(uuid) ?? [], suggestions: this.suggestions.get(uuid) ?? [] };
  }
}
