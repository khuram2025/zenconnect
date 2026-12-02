import type { Envelope } from "../events/types.js";

/**
 * In-memory, per-tenant projection of live contact-center state, built only from
 * events (zc.<tid>.call.*, agent.*, ai.*). The same code consumes simulated events
 * today and the telephony bridge's events later.
 */

export type AgentState = "available" | "ringing" | "busy" | "wrap_up" | "away" | "offline";
export type CallState = "queued" | "ringing" | "talking" | "held" | "ended";

export interface LiveCall {
  call_uuid: string;
  caller_id_number: string;
  caller_name: string | null;
  queue: string | null;
  language: string;
  direction: "inbound" | "outbound";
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
}

export interface QueueStat {
  name: string;
  waiting: number;
  longest_wait_since: number | null;
  offered: number;
  answered: number;
  abandoned: number;
  answered_in_sla: number;
  sla_seconds: number;
  handle_seconds: number;
}

export interface Segment { at: number; speaker: "customer" | "agent" | "ai"; text: string; lang: string }
export interface Suggestion { id: string; at: number; kind: string; title: string; text: string }
export interface Alert { id: string; at: number; severity: "info" | "warning" | "critical"; message: string; call_uuid?: string; agent_extension?: string }

const SLA_SECONDS = 20;
const KEEP_ENDED_MS = 90_000;

export class TenantLive {
  calls = new Map<string, LiveCall>();
  agents = new Map<string, LiveAgent>();
  queues = new Map<string, QueueStat>();
  alerts: Alert[] = [];
  transcripts = new Map<string, Segment[]>();
  suggestions = new Map<string, Suggestion[]>();
  day = new Date().toDateString();
  last_event_at = 0;

  private queue(name: string): QueueStat {
    let q = this.queues.get(name);
    if (!q) {
      q = { name, waiting: 0, longest_wait_since: null, offered: 0, answered: 0, abandoned: 0, answered_in_sla: 0, sla_seconds: SLA_SECONDS, handle_seconds: 0 };
      this.queues.set(name, q);
    }
    return q;
  }

  private agent(ext: string, name?: string): LiveAgent {
    let a = this.agents.get(ext);
    if (!a) {
      a = { extension: ext, name: name ?? `Ext ${ext}`, state: "offline", since: Date.now(), call_uuid: null, handled: 0, talk_seconds: 0, simulated_human: false };
      this.agents.set(ext, a);
    } else if (name) a.name = name;
    return a;
  }

  private recomputeWaiting() {
    for (const q of this.queues.values()) {
      q.waiting = 0;
      q.longest_wait_since = null;
    }
    for (const c of this.calls.values()) {
      if (c.state === "queued" && c.queue) {
        const q = this.queue(c.queue);
        q.waiting++;
        const since = c.queued_at ?? c.started_at;
        q.longest_wait_since = q.longest_wait_since === null ? since : Math.min(q.longest_wait_since, since);
      }
    }
  }

  apply(env: Envelope): void {
    const at = Date.parse(env.time) || Date.now();
    this.last_event_at = Math.max(this.last_event_at, at);
    const today = new Date(at).toDateString();
    if (today !== this.day) {
      this.day = today;
      for (const q of this.queues.values()) Object.assign(q, { offered: 0, answered: 0, abandoned: 0, answered_in_sla: 0, handle_seconds: 0 });
      for (const a of this.agents.values()) Object.assign(a, { handled: 0, talk_seconds: 0 });
    }
    const d = env.data as Record<string, any>;
    switch (env.type) {
      case "zc.agent.state_changed": {
        const a = this.agent(String(d.extension), d.name);
        if (a.state !== d.state) a.since = at;
        a.state = d.state;
        a.call_uuid = d.call_uuid ?? (d.state === "available" || d.state === "away" || d.state === "offline" ? null : a.call_uuid);
        if (typeof d.simulated_human === "boolean") a.simulated_human = d.simulated_human;
        break;
      }
      case "zc.call.started": {
        this.calls.set(d.call_uuid, {
          call_uuid: d.call_uuid,
          caller_id_number: d.caller_id_number ?? "unknown",
          caller_name: d.caller_name ?? null,
          queue: d.queue ?? null,
          language: d.language ?? "en",
          direction: d.direction ?? "inbound",
          state: "queued",
          agent_extension: null,
          started_at: at,
          queued_at: null,
          answered_at: null,
          ended_at: null,
          sentiment: null,
          topic: d.topic ?? null,
        });
        break;
      }
      case "zc.call.queued": {
        const c = this.calls.get(d.call_uuid);
        if (!c) break;
        const first = c.queued_at === null;
        c.queue = d.queue ?? c.queue;
        c.state = "queued";
        c.queued_at ??= at;
        c.agent_extension = null;
        if (first && c.queue) this.queue(c.queue).offered++;
        this.recomputeWaiting();
        break;
      }
      case "zc.call.offered": {
        const c = this.calls.get(d.call_uuid);
        if (!c) break;
        c.state = "ringing";
        c.agent_extension = String(d.agent_extension);
        const a = this.agent(c.agent_extension);
        a.state = "ringing";
        a.since = at;
        a.call_uuid = c.call_uuid;
        this.recomputeWaiting();
        break;
      }
      case "zc.call.answered": {
        const c = this.calls.get(d.call_uuid);
        if (!c) break;
        c.state = "talking";
        c.answered_at = at;
        c.agent_extension = String(d.agent_extension);
        const a = this.agent(c.agent_extension);
        a.state = "busy";
        a.since = at;
        a.call_uuid = c.call_uuid;
        if (c.queue) {
          const q = this.queue(c.queue);
          q.answered++;
          if ((at - (c.queued_at ?? c.started_at)) / 1000 <= q.sla_seconds) q.answered_in_sla++;
        }
        this.recomputeWaiting();
        break;
      }
      case "zc.call.held":
      case "zc.call.resumed": {
        const c = this.calls.get(d.call_uuid);
        if (c) c.state = env.type === "zc.call.held" ? "held" : "talking";
        break;
      }
      case "zc.call.ended": {
        const c = this.calls.get(d.call_uuid);
        if (!c) break;
        const wasQueued = c.state === "queued" || c.state === "ringing";
        c.state = "ended";
        c.ended_at = at;
        if (c.answered_at) {
          const secs = Math.round((at - c.answered_at) / 1000);
          if (c.queue) this.queue(c.queue).handle_seconds += secs;
          if (c.agent_extension) {
            const a = this.agent(c.agent_extension);
            a.handled++;
            a.talk_seconds += secs;
          }
        } else if (wasQueued && c.queue) {
          this.queue(c.queue).abandoned++;
          if (c.agent_extension) {
            const a = this.agent(c.agent_extension);
            if (a.call_uuid === c.call_uuid && a.state === "ringing") {
              a.state = "available";
              a.since = at;
              a.call_uuid = null;
            }
          }
        }
        this.recomputeWaiting();
        break;
      }
      case "zc.call.transcript_segment": {
        const list = this.transcripts.get(d.call_uuid) ?? [];
        list.push({ at, speaker: d.speaker, text: String(d.text), lang: d.lang ?? "en" });
        if (list.length > 60) list.shift();
        this.transcripts.set(d.call_uuid, list);
        break;
      }
      case "zc.ai.sentiment_scored": {
        const c = this.calls.get(d.call_uuid);
        if (c) c.sentiment = Number(d.score);
        break;
      }
      case "zc.ai.suggestion_made": {
        const list = this.suggestions.get(d.call_uuid) ?? [];
        list.unshift({ id: env.id, at, kind: d.kind, title: d.title, text: d.text });
        if (list.length > 8) list.pop();
        this.suggestions.set(d.call_uuid, list);
        break;
      }
      case "zc.ai.alert_raised": {
        this.alerts.unshift({ id: env.id, at, severity: d.severity ?? "warning", message: String(d.message), call_uuid: d.call_uuid, agent_extension: d.agent_extension });
        if (this.alerts.length > 30) this.alerts.pop();
        break;
      }
    }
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
    s.calls.forEach((c) => t.calls.set(c.call_uuid, { ...c }));
    s.agents.forEach((a) => t.agents.set(a.extension, { ...a }));
    s.queues.forEach((q) => t.queues.set(q.name, { ...q }));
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
