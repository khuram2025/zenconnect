import type { Db } from "../lib/db.js";
import type { Principal } from "./principal.js";
import type { LiveMonitor } from "../live/projection.js";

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

/** Names and numbers of the queues in scope, for the voice agent: it has no database and knows queues by these. */
export async function queueKeys(db: Db, tid: string, s: SupervisorScope): Promise<string[]> {
  const r = await db.tenant(tid, (c) => c.query("SELECT name, number FROM acd_queues WHERE id = ANY ($1::uuid[])", [[...s.queueIds]]));
  return r.rows.flatMap((q) => [q.name, q.number]);
}

/** Whether a live call is in scope: through one of the queues, or answered by one of the agents. */
export function callInScope(s: SupervisorScope, c: { queue_id?: string | null; agent_extension?: string | null }): boolean {
  return (!!c.queue_id && s.queueIds.has(c.queue_id)) || (!!c.agent_extension && s.extensions.has(c.agent_extension));
}

/** The same rule as SQL, for a call record `c` of `cdrs`. bind() adds a query argument and returns its place. */
export function callInScopeSql(s: SupervisorScope, bind: (v: unknown) => string): string {
  return `EXISTS (SELECT 1 FROM rpt_calls sc WHERE sc.tenant_id = c.tenant_id AND sc.call_id = c.call_uuid::text
    AND (sc.queue_id = ANY (${bind([...s.queueIds])}::uuid[]) OR sc.answered_by_extension = ANY (${bind([...s.extensions])}::text[])))`;
}

type Snap = {
  calls: Array<{ call_uuid: string; queue_id?: string | null; agent_extension: string | null }>;
  agents: Array<{ extension: string }>;
  queues: Array<{ id?: string }>;
  alerts: Array<{ call_uuid?: string; agent_extension?: string }>;
  monitors?: LiveMonitor[];
};

/** Whether a supervisor limited to their queues sees a colleague (or themselves) on a call: only on a call in scope. */
export const monitorInScope = (s: SupervisorScope, m: LiveMonitor, call?: { queue_id?: string | null }) =>
  callInScope(s, { queue_id: call?.queue_id, agent_extension: m.agent_extension });
/** Whether the agent is told that a supervisor is on their call: only when the company tells agents, once they joined. */
export const monitorForAgent = (extension: string | null, m: LiveMonitor) =>
  m.agent_notified && !!extension && m.agent_extension === extension && m.state !== "ringing";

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
    ...(snap.monitors ? { monitors: snap.monitors.filter((m) => ids.has(m.call_id) || s.extensions.has(m.agent_extension)) } : {}),
  };
}

/**
 * What a person who is only an agent sees live: their own calls, the figures of the queues they answer, and
 * colleagues' names and states (to transfer a call), never colleagues' calls or callers.
 */
export interface AgentScope {
  extension: string | null;
  queueIds: Set<string>;
  /** Display names of those queues: simulated queues (demo companies) carry no id. */
  queueNames: Set<string>;
}

/** The agent scope of a person without a wider role; null for supervisors and administrators. */
export async function agentScope(db: Db, tid: string, p: Principal, roles: string[]): Promise<AgentScope | null> {
  if (roles.includes("tenant_admin") || roles.includes("supervisor")) return null;
  const r = await db.tenant(tid, (c) => c.query(
    `SELECT s.username AS ext,
            coalesce(array_agg(q.id::text) FILTER (WHERE q.id IS NOT NULL), '{}') AS queue_ids,
            coalesce(array_agg(q.display_name) FILTER (WHERE q.id IS NOT NULL), '{}') AS queue_names
       FROM sip_subscribers s
       LEFT JOIN acd_agents a ON a.sip_subscriber_id = s.id AND a.enabled
       LEFT JOIN acd_queue_members m ON m.agent_id = a.id
       LEFT JOIN acd_queues q ON q.id = m.queue_id AND q.enabled
      WHERE s.id = $1 GROUP BY s.username`, [p.sip_subscriber_id]));
  const x = r.rows[0];
  return { extension: x?.ext ?? null, queueIds: new Set<string>(x?.queue_ids ?? []), queueNames: new Set<string>(x?.queue_names ?? []) };
}

/** Whether a live call is the agent's own: ringing at or answered by their extension. */
export function ownCall(s: AgentScope, c: { agent_extension?: string | null }): boolean {
  return !!s.extension && c.agent_extension === s.extension;
}

type AgentSnap = {
  calls: Array<{ call_uuid: string; agent_extension: string | null }>;
  agents: Array<{ extension: string; call_uuid: string | null; handled: number; talk_seconds: number; reason?: string | null }>;
  queues: Array<{ id?: string; name: string }>;
  alerts: Array<{ call_uuid?: string; agent_extension?: string }>;
  monitors?: LiveMonitor[];
};

/** The live snapshot cut down to one agent. */
export function agentSnapshot<T extends AgentSnap>(snap: T, s: AgentScope): T {
  // The call the agent is still wrapping up stays theirs, also after they transferred it.
  const mine = s.extension ? snap.agents.find((a) => a.extension === s.extension)?.call_uuid : null;
  const calls = snap.calls.filter((c) => ownCall(s, c) || (!!mine && c.call_uuid === mine));
  const ids = new Set(calls.map((c) => c.call_uuid));
  return {
    ...snap,
    calls,
    agents: snap.agents.map((a) => (a.extension === s.extension ? a : { ...a, call_uuid: null, handled: 0, talk_seconds: 0, reason: null })),
    queues: snap.queues.filter((q) => (q.id ? s.queueIds.has(q.id) : s.queueNames.has(q.name))),
    alerts: snap.alerts.filter((a) => (a.call_uuid && ids.has(a.call_uuid)) || (!!s.extension && a.agent_extension === s.extension)),
    ...(snap.monitors ? { monitors: snap.monitors.filter((m) => monitorForAgent(s.extension, m)) } : {}),
  };
}

/**
 * Services that cannot cut their answers down to a supervisor's queues. A supervisor limited to their own queues
 * would get no supervisor role in tokens for them, so they refuse rather than show other queues (fail closed).
 * None now: reporting, conversation intelligence, recordings and the messaging channels limit their answers
 * themselves (they read access_supervisor_scope for the token's user), and so does the voice agent (by the
 * queues in its token, see queueKeys). A new service that shows queue data and
 * cannot do that belongs here.
 */
export const UNSCOPED_SERVICES: ReadonlySet<string> = new Set<string>();

/** Roles to put in a token for a service, given the caller's scope. */
export function rolesForService(roles: string[], scope: SupervisorScope | null, aud: string): string[] {
  return scope && UNSCOPED_SERVICES.has(aud) ? roles.filter((r) => r !== "supervisor") : roles;
}
