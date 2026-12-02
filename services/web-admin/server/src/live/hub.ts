import type { Bus } from "../events/bus.js";
import type { Envelope } from "../events/envelope.js";
import { makeEvent } from "../events/envelope.js";
import type { Db } from "../lib/db.js";
import { TenantLive } from "./projection.js";
import { Simulator } from "./simulator.js";

export const CONTROL_ACTIONS = ["set_state", "answer", "hold", "resume", "hangup", "transfer"] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

/**
 * Live state for the wallboard and agent desktop. Consumes zc.<tid>.(call|agent|ai).* from
 * the bus into per-tenant projections and fans events out to SSE clients.
 * Call control goes to the simulator in dev, or to the PBX as zc.<tid>.pbx.cmd.<action>.
 */
export class LiveHub {
  private tenants = new Map<string, TenantLive>();
  private listeners = new Map<string, Set<(e: Envelope) => void>>();
  readonly sim: Simulator | null;
  private pruneTimer: NodeJS.Timeout;

  constructor(private bus: Bus, private db: Db, simulate: boolean) {
    this.sim = simulate ? new Simulator(bus) : null;
    for (const domain of ["call", "agent", "ai"]) {
      bus.subscribe(`zc.*.${domain}.>`, (subject, env) => this.onEvent(subject.split(".")[1]!, env));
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

  /** Starts simulated traffic for a tenant the first time someone opens a live view. */
  async ensure(tid: string) {
    if (!this.sim || this.sim.has(tid)) return;
    const r = await this.db.tenant(tid, (c) =>
      c.query("SELECT username AS ext, coalesce(display_name, 'Ext ' || username) AS name FROM sip_subscribers ORDER BY username LIMIT 14"),
    );
    this.sim.start(tid, r.rows);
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
    // Real PBX: publish a command; the telephony bridge executes it and emits call.* events.
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: `cmd.${action}`, correlationId: arg.call_uuid, data: { agent_extension: ext, actor_user_id: actorId, ...arg } });
    await this.bus.publish(ev.subject, ev.envelope);
    return true;
  }

  stop() {
    clearInterval(this.pruneTimer);
    this.sim?.stop();
  }
}
