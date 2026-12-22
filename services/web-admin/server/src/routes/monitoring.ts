import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, type Principal, type Role } from "../auth/principal.js";
import { callInScope, supervisorScope } from "../auth/scope.js";
import { audit } from "../lib/audit.js";
import { Problem, badRequest, forbidden, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { LiveMonitoring, MONITOR_DEFAULTS, MONITOR_MODES, mayListen, readMonitorSettings, type MonitorSettings } from "../live/monitoring.js";
import { ownExtension } from "./live.js";

/**
 * Listening to live calls (ADR 0060, migration 160; carried out by live/monitoring.ts):
 *
 *   GET  /tenants/:tid/live/monitor/settings   the company's rule, the team page's limits, and what the caller may do
 *   PUT  /tenants/:tid/live/monitor/settings   administrators; people who may no longer listen are taken off at once
 *   POST /tenants/:tid/live/monitor            {call_uuid, mode}: join, or change how you are on the call you joined
 *   POST /tenants/:tid/live/monitor/stop       leave the call
 *   GET  /tenants/:tid/live/monitor/sessions   who listened to what: administrators and auditors all of it,
 *                                              supervisors their own
 */

type P = { Params: { tid: string }; Querystring: Record<string, string | undefined> };
const Join = z.object({ call_uuid: z.string().uuid(), mode: z.enum(MONITOR_MODES) });
const secs = (min: number, max = 14400) => z.number().int().min(min, `At least ${min} seconds`).max(max, "At most four hours");
const Settings = z.object({
  enabled: z.boolean(),
  who: z.enum(["supervisors", "admins"]),
  modes: z.array(z.enum(MONITOR_MODES)).min(1, "Pick at least one"),
  notify_agent: z.boolean(),
  include_direct_calls: z.boolean(),
  long_call_seconds: secs(60),
  long_away_seconds: secs(60),
  long_wrap_seconds: secs(30),
}).partial();

type Why = "off" | "admins_only" | "no_extension" | null;

export async function monitoringRoutes(api: FastifyInstance, ctx: Ctx) {
  const base = "/tenants/:tid/live/monitor";
  const monitoring = new LiveMonitoring(ctx.db, ctx.bus, ctx.live, { warn: (o, m) => api.log.warn(o, m) });
  api.addHook("onReady", async () => monitoring.start());
  api.addHook("onClose", async () => monitoring.stop());

  /** The rule in force: a demo company's simulated calls can be tried without switching anything on. */
  async function rule(tid: string): Promise<{ settings: MonitorSettings; saved: boolean; simulated: boolean }> {
    await ctx.live.ensure(tid);
    const simulated = ctx.live.simulatedFor(tid);
    const { saved, ...settings } = await ctx.db.tenant(tid, (c) => readMonitorSettings(c, tid));
    return { settings: simulated && !saved ? { ...settings, enabled: true } : settings, saved, simulated };
  }
  function why(settings: MonitorSettings, simulated: boolean, roles: Role[], extension: string | null): Why {
    if (!settings.enabled) return "off";
    if (!mayListen(settings, roles)) return "admins_only";
    return !extension && !simulated ? "no_extension" : null;
  }
  async function answer(tid: string, principal: Principal, roles: Role[]) {
    const { settings, saved, simulated } = await rule(tid);
    const w = why(settings, simulated, roles, await ownExtension(ctx, tid, principal.sip_subscriber_id));
    return { ...settings, defaults: !saved, simulated, can_change: roles.includes("tenant_admin"), me: { allowed: w === null, reason: w, session: await monitoring.mine(tid, principal.id) } };
  }

  api.get<P>(`${base}/settings`, async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["supervisor", "tenant_admin"]);
    return answer(tid, principal, roles);
  });

  api.put<P>(`${base}/settings`, async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Settings, req.body);
    await ctx.db.tenant(tid, async (c) => {
      const { saved, ...before } = await readMonitorSettings(c, tid);
      const next: MonitorSettings = { ...before, ...b, modes: MONITOR_MODES.filter((m) => (b.modes ?? before.modes).includes(m)) };
      const keys = Object.keys(MONITOR_DEFAULTS) as Array<keyof MonitorSettings>;
      await c.query(
        `INSERT INTO live_monitor_settings (tenant_id, ${keys.join(", ")}, updated_by) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(", ")}, $${keys.length + 2})
         ON CONFLICT (tenant_id) DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(", ")}, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [tid, ...keys.map((k) => next[k]), principal.id]);
      const changed = Object.fromEntries(keys.filter((k) => String(before[k]) !== String(next[k])).map((k) => [k, { from: before[k], to: next[k] }]));
      if (Object.keys(changed).length || !saved) await audit(c, tid, principal.id, "live.monitor.settings_changed", `tenant/${tid}`, changed);
    });
    await monitoring.reconcile(tid);
    return answer(tid, principal, roles);
  });

  api.post<P>(base, async (req, reply) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["supervisor", "tenant_admin"]);
    const b = parse(Join, req.body);
    const { settings, simulated } = await rule(tid);
    const call = ctx.live.callDetail(tid, b.call_uuid)?.call;
    // Supervisors limited to their own queues join only those calls (migration 115): to them others do not exist.
    const scope = await supervisorScope(ctx.db, tid, principal);
    if (!call || call.state === "ended" || (scope && !callInScope(scope, call))) throw notFound("Call");
    const extension = await ownExtension(ctx, tid, principal.sip_subscriber_id);
    const w = why(settings, simulated, roles, extension);
    if (w === "off") throw new Problem(403, "monitoring_off", "Switched off", "Listening to live calls is switched off for your company. An administrator can switch it on under Live team, Settings.");
    if (w === "admins_only") throw forbidden("Only administrators may listen to live calls in your company.");
    if (w === "no_extension") throw badRequest("Your account has no extension to ring. Ask an administrator to link one in Users.");
    if (!settings.modes.includes(b.mode)) throw new Problem(403, "mode_off", "Not allowed", `Your company does not allow supervisors to ${b.mode === "barge" ? "join calls" : b.mode}.`);
    if (!call.agent_extension || (call.state !== "talking" && call.state !== "held")) throw new Problem(409, "not_talking", "Not yet", "Nobody has answered this call yet.");
    if (call.agent_extension === extension) throw new Problem(422, "own_call", "Not joined", "You are on this call yourself.");
    if (!call.queue_id && !simulated && !settings.include_direct_calls) {
      throw new Problem(403, "direct_call", "Not allowed", "This call did not come through a queue. Your company allows listening to queue calls only.");
    }
    const m = await monitoring.join(tid, {
      callId: b.call_uuid, mode: b.mode, notify: settings.notify_agent,
      supervisor: { id: principal.id, name: principal.display_name, extension },
      agent: { extension: call.agent_extension, name: ctx.live.agent(tid, call.agent_extension)?.name ?? null },
      queue: { id: call.queue_id ?? null, name: call.queue },
    });
    reply.status(202);
    return { ...m, simulated };
  });

  api.post<P>(`${base}/stop`, async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["supervisor", "tenant_admin"]);
    const m = await monitoring.mine(tid, principal.id);
    if (m) await monitoring.leave(tid, m.id, "stopped");
    return { ok: true };
  });

  api.get<P>(`${base}/sessions`, async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["supervisor", "tenant_admin", "auditor"]);
    const all = roles.includes("tenant_admin") || roles.includes("auditor");
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    return ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `SELECT id, call_id, supervisor_name, agent_name, agent_extension, queue_name, modes_used, agent_notified, simulated, state, started_at, joined_at, ended_at, end_reason,
                CASE WHEN joined_at IS NOT NULL THEN round(extract(epoch FROM coalesce(ended_at, now()) - joined_at))::int END AS seconds
           FROM live_monitor_sessions
          WHERE started_at >= now() - make_interval(days => $1) AND ($2 OR supervisor_user_id = $3)
          ORDER BY started_at DESC LIMIT 200`, [days, all, principal.id]);
      return { items: r.rows, days, everyone: all };
    });
  });
}
