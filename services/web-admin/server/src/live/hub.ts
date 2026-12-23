import type { Bus } from "../events/bus.js";
import type { Envelope } from "../events/envelope.js";
import { makeEvent } from "../events/envelope.js";
import type { Db } from "../lib/db.js";
import type { TokenIssuer } from "../auth/jwt.js";
import { Problem } from "../lib/problem.js";
import { TenantLive } from "./projection.js";
import { Simulator } from "./simulator.js";

export const CONTROL_ACTIONS = ["set_state", "answer", "hold", "resume", "hangup", "transfer", "payment_start", "payment_end"] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

/** What the agent reads when the phone system refuses a command: pbx-control's reply codes (ADR 0004). */
const REFUSED: Record<string, [status: number, detail: string]> = {
  not_your_call: [403, "This call is not on your extension."],
  call_gone: [409, "This call has already ended."],
  no_acd: [503, "The queue service did not answer. Your status has not changed. Try again in a moment."],
  unsupported: [422, "Answer this call on your phone."],
  invalid: [422, "That action is not possible right now."],
  not_hidden: [502, "The call may still be recorded or heard. Do not ask for card details. Try again."],
  monitored: [502, "A supervisor may still hear this call. Do not ask for card details. Try again."],
  still_paused: [502, "The call is still hidden for the payment. Try again."],
};

/** Throws unless the phone system said it did what was asked. */
export function commandDone(res: Record<string, unknown>): void {
  if (res.ok === true) return;
  const code = String(res.code ?? "failed");
  const [status, detail] = REFUSED[code] ?? [502, "The phone system could not do this. Try again in a moment."];
  throw new Problem(status, code, "Not done", detail);
}

/** Domains the live screens read: pbx-control (call), ACD (queue, agent), conv-intel (insight), simulator (ai). */
const LIVE_DOMAINS = ["call", "queue", "agent", "insight", "ai"];

export interface LiveOptions {
  /** true: simulate every company; "demo": only demo companies (tenants.demo); false: none. */
  simulate: boolean | "demo";
  /** ACD base URL for the wallboard snapshot at start (ADR 0005 §9); null to skip. */
  acdUrl?: string | null;
  issuer?: TokenIssuer;
  log?: { warn: (obj: object, msg: string) => void };
}

/**
 * Live state for the wallboard and agent desktop. Consumes the live domains from the bus
 * into per-tenant projections and fans events out to SSE clients.
 * Call control goes to the simulator in dev, or to the PBX as a zc.<tid>.pbx.cmd.<action> request.
 */
export class LiveHub {
  private tenants = new Map<string, TenantLive>();
  private listeners = new Map<string, Set<(e: Envelope) => void>>();
  /** Tenant -> time of the last ACD snapshot attempt, or "ok". */
  private seeded = new Map<string, number | "ok">();
  readonly sim: Simulator | null;
  private pruneTimer: NodeJS.Timeout;

  constructor(private bus: Bus, private db: Db, private opts: LiveOptions) {
    this.sim = opts.simulate ? new Simulator(bus) : null;
    for (const domain of LIVE_DOMAINS) {
      bus.subscribe(`zc.*.${domain}.>`, (subject, env) => {
        const parts = subject.split(".");
        // Commands (request/reply) and per-word partial transcripts are not facts for the screens.
        if (parts[3] === "cmd" || subject.endsWith(".live.segment_partial")) return;
        // A company on simulated traffic (a demo company) shows only the simulation: real ACD and
        // phone events for its seeded queues and agents would appear next to the simulated ones.
        if (this.sim?.has(parts[1]!) && !String((env as { source?: string }).source ?? "").startsWith("service/web-admin")) return;
        this.onEvent(parts[1]!, env);
      });
    }
    // AI handover briefs (P2-06): the projection keeps the brief; the live stream, which every
    // viewer of the company gets, carries only which call has one (the brief is read via call detail).
    bus.subscribe("zc.*.voice.handoff_requested", (subject, env) => {
      const tid = subject.split(".")[1]!;
      if (this.sim?.has(tid) && !String((env as { source?: string }).source ?? "").startsWith("service/web-admin")) return;
      this.tenant(tid).apply(env);
      const d = (env.data ?? {}) as Record<string, unknown>;
      const slim = { ...env, data: { call_id: d.call_id ?? null, session_id: d.session_id ?? null, handed_over_at: d.handed_over_at ?? env.time } } as Envelope;
      this.listeners.get(tid)?.forEach((fn) => fn(slim));
    });
    // Supervisors on calls (ADR 0060): only what live/monitoring.ts has recorded, never pbx-control's raw events.
    bus.subscribe("zc.*.monitor.updated", (subject, env) => this.onEvent(subject.split(".")[1]!, env));
    this.pruneTimer = setInterval(() => this.tenants.forEach((t) => t.prune()), 10_000);
  }

  /** Demo companies seen so far (LIVE_SIMULATOR=demo). */
  private demo = new Map<string, boolean>();

  /** Whether this company's live views run on simulated calls. */
  simulatedFor(tid: string) {
    return this.sim !== null && (this.opts.simulate === true || this.sim.has(tid));
  }

  private tenant(tid: string) {
    let t = this.tenants.get(tid);
    if (!t) {
      t = new TenantLive();
      this.tenants.set(tid, t);
    }
    return t;
  }

  private onEvent(tid: string, env: Envelope) {
    this.tenant(tid).apply(env);
    this.listeners.get(tid)?.forEach((fn) => fn(env));
  }

  /**
   * The first time someone opens a live view: starts simulated traffic in dev, or loads
   * the ACD's wallboard snapshot so queues and agents show before the next event.
   */
  async ensure(tid: string) {
    if (!this.sim) return this.seedFromAcd(tid);
    if (this.sim.has(tid)) return;
    let demo = this.demo.get(tid);
    if (demo === undefined) {
      const t = await this.db.tenant(tid, (c) => c.query("SELECT demo FROM tenants WHERE id = $1", [tid]));
      demo = !!t.rows[0]?.demo;
      this.demo.set(tid, demo);
    }
    if (this.opts.simulate === "demo" && !demo) return this.seedFromAcd(tid);
    // A demo company: all its people and its own queues; otherwise the first 14 extensions and generic queues.
    const max = demo ? 60 : 14;
    const r = await this.db.tenant(tid, (c) =>
      c.query("SELECT username AS ext, coalesce(display_name, 'Ext ' || username) AS name FROM sip_subscribers ORDER BY username LIMIT $1", [max]),
    );
    const rows = demo
      ? (await this.db.tenant(tid, (c) => c.query<{ display_name: string; goal: number | null; lim: number | null }>(
        `SELECT display_name, service_level_goal_pct::float8 AS goal, abandon_limit_pct::float8 AS lim
           FROM acd_queues WHERE enabled AND 'voice' = ANY (channels) ORDER BY number`))).rows
      : [];
    const queues = rows.map((x) => x.display_name);
    // Another viewer may have started it while this one read the database.
    if (this.sim.has(tid)) return;
    // Real ACD and phone events that arrived before the simulation started (after a restart, before
    // anyone opened a live view) are keyed by ACD queue id; the simulation keys queues by name, so the
    // wallboard would show every queue twice. The simulated company starts from a clean state.
    const fresh = new TenantLive();
    fresh.monitors = this.tenant(tid).monitors;
    this.tenants.set(tid, fresh);
    // Simulated queues are judged against the company's own targets (P1-10), as the ACD does for real ones.
    for (const x of rows) this.tenant(tid).setTargets(x.display_name, x.goal, x.lim);
    // A demo company runs a little below the dev load, so its wallboard shows a well-staffed floor.
    this.sim.start(tid, r.rows, { queues, maxAgents: max, load: demo ? 0.85 : 1 });
  }

  private async seedFromAcd(tid: string) {
    const { acdUrl, issuer } = this.opts;
    const last = this.seeded.get(tid);
    if (!acdUrl || !issuer || last === "ok" || (typeof last === "number" && Date.now() - last < 30_000)) return;
    this.seeded.set(tid, Date.now());
    try {
      const token = await issuer.mint({ sub: "service:web-admin", aud: "acd", tid, roles: ["supervisor"], ttlSeconds: 60 });
      const res = await fetch(`${acdUrl.replace(/\/$/, "")}/api/v1/tenants/${tid}/wallboard`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) throw new Error(`ACD wallboard answered ${res.status}`);
      this.tenant(tid).loadAcdWallboard((await res.json()) as Parameters<TenantLive["loadAcdWallboard"]>[0]);
      this.seeded.set(tid, "ok");
    } catch (err) {
      this.opts.log?.warn({ tid, err: String(err) }, "live: ACD wallboard snapshot unavailable; following events only");
    }
  }

  async snapshot(tid: string) {
    await this.ensure(tid);
    return { simulated: this.simulatedFor(tid), ...this.tenant(tid).snapshot() };
  }

  callDetail(tid: string, uuid: string) {
    return this.tenant(tid).callDetail(uuid);
  }

  monitors(tid: string) {
    return [...this.tenant(tid).monitors.values()];
  }

  agent(tid: string, ext: string) {
    return this.tenant(tid).agents.get(ext) ?? null;
  }

  listen(tid: string, fn: (e: Envelope) => void): () => void {
    let set = this.listeners.get(tid);
    if (!set) this.listeners.set(tid, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  async control(tid: string, ext: string, name: string, actorId: string, action: ControlAction, arg: Record<string, string | undefined>): Promise<void> {
    if (this.simulatedFor(tid)) {
      if (!this.sim!.control(tid, ext, name, action, arg)) throw new Problem(422, "invalid", "Not done", "That action is not possible right now");
      return;
    }
    // Real PBX: a request (ADR 0004 "Agent desktop commands"). pbx-control checks the call is on this
    // extension, acts and answers; only its "ok" is reported as done.
    const data = { agent_extension: ext, actor_user_id: actorId, ...arg, ...(arg.call_uuid ? { call_id: arg.call_uuid } : {}) };
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: `cmd.${action}`, correlationId: arg.call_uuid, data });
    let res: Record<string, unknown>;
    try {
      // A payment waits until everything that hears the call has confirmed it.
      res = await this.bus.request(ev.subject, ev.envelope, action.startsWith("payment_") ? 20_000 : 5000);
    } catch {
      if (action.startsWith("payment_")) throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", REFUSED.not_hidden![1]);
      throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", "The phone system did not answer. Check your phone before trying again.");
    }
    commandDone(res);
  }

  stop() {
    clearInterval(this.pruneTimer);
    this.sim?.stop();
  }
}
