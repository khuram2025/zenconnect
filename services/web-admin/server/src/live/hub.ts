import type { Bus } from "../events/bus.js";
import type { Envelope } from "../events/envelope.js";
import { makeEvent } from "../events/envelope.js";
import type { Db } from "../lib/db.js";
import type { TokenIssuer } from "../auth/jwt.js";
import { TenantLive } from "./projection.js";
import { Simulator } from "./simulator.js";

export const CONTROL_ACTIONS = ["set_state", "answer", "hold", "resume", "hangup", "transfer"] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

/** Domains the live screens read: pbx-control (call), ACD (queue, agent), conv-intel (insight), simulator (ai). */
const LIVE_DOMAINS = ["call", "queue", "agent", "insight", "ai"];

export interface LiveOptions {
  simulate: boolean;
  /** ACD base URL for the wallboard snapshot at start (ADR 0005 §9); null to skip. */
  acdUrl?: string | null;
  issuer?: TokenIssuer;
  log?: { warn: (obj: object, msg: string) => void };
}

/**
 * Live state for the wallboard and agent desktop. Consumes the live domains from the bus
 * into per-tenant projections and fans events out to SSE clients.
 * Call control goes to the simulator in dev, or to the PBX as zc.<tid>.pbx.cmd.<action>.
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
        this.onEvent(parts[1]!, env);
      });
    }
    this.pruneTimer = setInterval(() => this.tenants.forEach((t) => t.prune()), 10_000);
  }

  get simulated() {
    return this.sim !== null;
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
    const r = await this.db.tenant(tid, (c) =>
      c.query("SELECT username AS ext, coalesce(display_name, 'Ext ' || username) AS name FROM sip_subscribers ORDER BY username LIMIT 14"),
    );
    this.sim.start(tid, r.rows);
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
    return { simulated: this.simulated, ...this.tenant(tid).snapshot() };
  }

  callDetail(tid: string, uuid: string) {
    return this.tenant(tid).callDetail(uuid);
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

  async control(tid: string, ext: string, name: string, actorId: string, action: ControlAction, arg: Record<string, string | undefined>): Promise<boolean> {
    if (this.sim) return this.sim.control(tid, ext, name, action, arg);
    // Real PBX: publish a command (ADR 0004 "Agent desktop commands"); pbx-control executes it.
    const data = { agent_extension: ext, actor_user_id: actorId, ...arg, ...(arg.call_uuid ? { call_id: arg.call_uuid } : {}) };
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: `cmd.${action}`, correlationId: arg.call_uuid, data });
    await this.bus.publish(ev.subject, ev.envelope);
    // pbx-control publishes no hold/resume facts yet, so show the change on this console's screens.
    if ((action === "hold" || action === "resume") && arg.call_uuid) {
      const fact = makeEvent({ tenantId: tid, domain: "call", event: action === "hold" ? "held" : "resumed", correlationId: arg.call_uuid, data: { call_id: arg.call_uuid, extension: ext } });
      this.bus.publishLocal(fact.subject, fact.envelope);
    }
    return true;
  }

  stop() {
    clearInterval(this.pruneTimer);
    this.sim?.stop();
  }
}
