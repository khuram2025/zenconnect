import type { Db } from "../lib/db.js";
import type { Principal } from "./principal.js";

/**
 * What a supervisor limited to their own queues may see (migration 115, ADR 0035 s8). null: the whole company
 * (the company's rule is "company", the person is an administrator, or not a supervisor).
 */
export interface SupervisorScope {
  queueIds: Set<string>;
  /** Agents who answer those queues, and the supervisor's own extension. */
  extensions: Set<string>;
}

export async function supervisorScope(db: Db, tid: string, p: Principal): Promise<SupervisorScope | null> {
  if (!p.tenant_id || !p.roles.includes("supervisor") || p.roles.includes("tenant_admin")) return null;
  const r = await db.tenant(tid, (c) => c.query("SELECT * FROM access_supervisor_scope($1)", [p.id]));
  const x = r.rows[0];
  if (!x?.scoped) return null;
  return { queueIds: new Set<string>(x.queue_ids ?? []), extensions: new Set<string>(x.extensions ?? []) };
}

/** Whether a live call is in scope: through one of the queues, or answered by one of the agents. */
export function callInScope(s: SupervisorScope, c: { queue_id?: string | null; agent_extension?: string | null }): boolean {
  return (!!c.queue_id && s.queueIds.has(c.queue_id)) || (!!c.agent_extension && s.extensions.has(c.agent_extension));
}

type Snap = {
  calls: Array<{ call_uuid: string; queue_id?: string | null; agent_extension: string | null }>;
  agents: Array<{ extension: string }>;
  queues: Array<{ id?: string }>;
  alerts: Array<{ call_uuid?: string; agent_extension?: string }>;
};

/** The live snapshot cut down to the scope: its queues, their agents, their calls and the alerts about those. */
export function scopeSnapshot<T extends Snap>(snap: T, s: SupervisorScope): T {
  const calls = snap.calls.filter((c) => callInScope(s, c));
  const ids = new Set(calls.map((c) => c.call_uuid));
  return {
    ...snap,
    calls,
    agents: snap.agents.filter((a) => s.extensions.has(a.extension)),
    queues: snap.queues.filter((q) => !!q.id && s.queueIds.has(q.id)),
    alerts: snap.alerts.filter((a) => (a.call_uuid && ids.has(a.call_uuid)) || (a.agent_extension && s.extensions.has(a.agent_extension))),
  };
}

/**
 * Services that cannot cut their answers down to a supervisor's queues. A supervisor limited to their own queues
 * would get no supervisor role in tokens for them, so they refuse rather than show other queues (fail closed).
 * None now: reporting, conversation intelligence, recordings and the messaging channels limit their answers
 * themselves (they read access_supervisor_scope for the token's user). A new service that shows queue data and
 * cannot do that belongs here.
 */
export const UNSCOPED_SERVICES: ReadonlySet<string> = new Set<string>();

/** Roles to put in a token for a service, given the caller's scope. */
export function rolesForService(roles: string[], scope: SupervisorScope | null, aud: string): string[] {
  return scope && UNSCOPED_SERVICES.has(aud) ? roles.filter((r) => r !== "supervisor") : roles;
}
