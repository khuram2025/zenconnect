import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { callInScope, scopeSnapshot, supervisorScope } from "../auth/scope.js";
import { CONTROL_ACTIONS } from "../live/hub.js";
import { Problem, badRequest, forbidden, notFound } from "../lib/problem.js";
import { isUuid } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

type P = { Params: { tid: string; uuid: string; ext: string } };

const Control = z.object({
  action: z.enum(CONTROL_ACTIONS),
  call_uuid: z.string().uuid().optional(),
  state: z.enum(["available", "away", "wrap_up", "offline"]).optional(),
  disposition: z.string().max(60).optional(),
  notes: z.string().max(2000).optional(),
  target: z.string().regex(/^[0-9]{3,6}$/).optional(),
  extension: z.string().regex(/^[0-9]{3,6}$/).optional(),
});
const Dial = z.object({ to: z.string().trim().regex(/^\+?[0-9*#]{2,20}$/, "Enter a number or extension (digits, * and # only)") });
const Monitor = z.object({ call_uuid: z.string().uuid(), mode: z.enum(["listen", "whisper", "barge"]) });

export async function liveRoutes(api: FastifyInstance, ctx: Ctx) {
  const viewers = ["tenant_admin", "supervisor", "agent"] as const;

  // A supervisor limited to their own queues (migration 115) gets only those queues, their agents and calls.
  api.get<P>("/tenants/:tid/live/snapshot", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...viewers]);
    const scope = await supervisorScope(ctx.db, tid, principal);
    const snap = await ctx.live.snapshot(tid);
    return scope ? scopeSnapshot(snap, scope) : snap;
  });

  // Server-sent events: a snapshot first, then every live event for the tenant. For a supervisor limited to
  // their own queues: events about their calls only, and a fresh cut-down snapshot (at most one a second)
  // whenever anything changes, so agent and queue figures stay current without showing other queues.
  api.get<P>("/tenants/:tid/live/stream", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, [...viewers]);
    const scope = await supervisorScope(ctx.db, tid, principal);
    const full = await ctx.live.snapshot(tid);
    const snap = scope ? scopeSnapshot(full, scope) : full;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
    let pending: NodeJS.Timeout | null = null;
    let closed = false;
    const off = ctx.live.listen(tid, (env) => {
      if (!scope) return void res.write(`data: ${JSON.stringify(env)}\n\n`);
      const uuid = (env.data as { call_uuid?: unknown } | undefined)?.call_uuid;
      const call = typeof uuid === "string" ? ctx.live.callDetail(tid, uuid)?.call : null;
      if (call && callInScope(scope, call)) res.write(`data: ${JSON.stringify(env)}\n\n`);
      pending ??= setTimeout(async () => {
        pending = null;
        if (!closed) res.write(`event: snapshot\ndata: ${JSON.stringify(scopeSnapshot(await ctx.live.snapshot(tid), scope))}\n\n`);
      }, 1000);
    });
    const ping = setInterval(() => res.write(`: ping\n\n`), 15_000);
    req.raw.on("close", () => {
      closed = true;
      off();
      clearInterval(ping);
      if (pending) clearTimeout(pending);
    });
  });

  api.get<P>("/tenants/:tid/live/calls/:uuid", async (req) => {
    const { tid, uuid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, [...viewers]);
    if (!isUuid(uuid)) throw notFound("Call");
    const d = ctx.live.callDetail(tid, uuid);
    if (!d) throw notFound("Call");
    const scope = await supervisorScope(ctx.db, tid, principal);
    if (scope && !callInScope(scope, d.call)) throw notFound("Call");
    // Agents may read only calls on their own extension.
    if (!roles.includes("supervisor") && !roles.includes("tenant_admin")) {
      const ext = await ownExtension(ctx, tid, principal.sip_subscriber_id);
      if (d.call.agent_extension !== ext) throw forbidden();
    }
    return d;
  });

  // Agent desktop actions (state, answer, hold, resume, hang up, transfer).
  api.post<P>("/tenants/:tid/agent/control", async (req, reply) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["agent", "supervisor", "tenant_admin"]);
    const b = parse(Control, req.body);
    let ext = await ownExtension(ctx, tid, principal.sip_subscriber_id);
    if (b.extension && b.extension !== ext) {
      if (!roles.includes("tenant_admin")) throw forbidden("You can only act as your own extension");
      ext = b.extension;
    }
    if (!ext) throw badRequest("Your account has no extension. Ask an admin to link one in Users.");
    if (b.action === "set_state" && !b.state) throw badRequest("state is required");
    if (b.action !== "set_state" && !b.call_uuid) throw badRequest("call_uuid is required");
    await ctx.live.ensure(tid);
    const ok = await ctx.live.control(tid, ext, principal.display_name, principal.id, b.action, b);
    if (!ok) throw badRequest("That action is not possible right now");
    reply.status(202);
    return { accepted: true, extension: ext };
  });

  // Softphone: SIP login for the caller's OWN extension. HA1 (md5 of user:realm:password)
  // lets JsSIP answer digest challenges without the plain password; it is sent only to the
  // extension's owner, over the session-authenticated console, and never stored by the browser.
  api.get<P>("/tenants/:tid/agent/sip", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["agent", "supervisor", "tenant_admin"]);
    if (!principal.sip_subscriber_id) throw badRequest("Your account has no extension. Ask an admin to link one in Users.");
    const r = await ctx.db.tenant(tid, (c) =>
      c.query("SELECT username, domain, ha1, display_name FROM sip_subscribers WHERE id = $1", [principal.sip_subscriber_id]),
    );
    const row = r.rows[0];
    if (!row) throw notFound("Extension");
    reply.header("Cache-Control", "no-store");
    req.log.info({ tid, extension: row.username, user: principal.id }, "softphone credentials issued");
    return {
      extension: row.username,
      sip_domain: row.domain,
      ha1: String(row.ha1).trim(),
      display_name: row.display_name ?? principal.display_name,
      wss_url: ctx.cfg.sipWssUrl,
    };
  });

  // Click-to-call from the agent's desk phone: pbx-control rings the extension, then dials (ADR 0004 call.cmd.originate).
  api.post<P>("/tenants/:tid/agent/dial", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["agent", "supervisor", "tenant_admin"]);
    const b = parse(Dial, req.body);
    const ext = await ownExtension(ctx, tid, principal.sip_subscriber_id);
    if (!ext) throw badRequest("Your account has no extension. Ask an admin to link one in Users.");
    if (!ctx.bus.hasNats) throw new Problem(503, "phone_system_unavailable", "Phone system not connected", "Calling from your desk phone needs the phone system.");
    const ev = makeEvent({
      tenantId: tid,
      domain: "call",
      event: "cmd.originate",
      data: { from_extension: ext, to_number: b.to, origin: { connector: "web-admin", record_id: principal.id }, ring_timeout_seconds: 30 },
    });
    let res: Record<string, unknown>;
    try {
      res = await ctx.bus.request(ev.subject, ev.envelope, 4000);
    } catch {
      throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", "The phone system did not answer. Try again in a moment.");
    }
    if (res.ok !== true) {
      const code = String(res.code ?? "dial_failed");
      const detail =
        code === "no_route" ? `${b.to} can't be reached from this system yet.` : code === "unknown_extension" ? "Your extension is not known to the phone system." : String(res.message ?? "The call could not be placed.");
      throw new Problem(code === "no_route" || code === "unknown_extension" || code === "invalid" ? 422 : 502, code, "Call not placed", detail);
    }
    reply.status(202);
    return { accepted: true, call_id: res.call_id ?? null, extension: ext };
  });

  // Supervisor: listen, whisper or barge.
  api.post<P>("/tenants/:tid/live/monitor", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["supervisor", "tenant_admin"]);
    const b = parse(Monitor, req.body);
    const call = ctx.live.callDetail(tid, b.call_uuid)?.call;
    if (!call || call.state === "ended") throw notFound("Call");
    // Supervisors limited to their own queues listen only to those calls (migration 115).
    const scope = await supervisorScope(ctx.db, tid, principal);
    if (scope && !callInScope(scope, call)) throw notFound("Call");
    const ev = makeEvent({
      tenantId: tid,
      domain: ctx.live.simulatedFor(tid) ? "ai" : "pbx",
      event: ctx.live.simulatedFor(tid) ? "alert_raised" : `cmd.monitor`,
      correlationId: b.call_uuid,
      data: ctx.live.simulatedFor(tid)
        ? { severity: "info", call_uuid: b.call_uuid, agent_extension: call.agent_extension, message: `${principal.display_name} started ${b.mode === "listen" ? "listening to" : b.mode === "whisper" ? "whispering on" : "barging into"} the call with ${call.caller_name ?? call.caller_id_number}` }
        : { call_uuid: b.call_uuid, mode: b.mode, supervisor_user_id: principal.id },
    });
    if (ctx.live.simulatedFor(tid)) ctx.bus.publishLocal(ev.subject, ev.envelope);
    else await ctx.bus.publish(ev.subject, ev.envelope);
    reply.status(202);
    return { accepted: true, mode: b.mode, simulated: ctx.live.simulatedFor(tid) };
  });
}

async function ownExtension(ctx: Ctx, tid: string, subscriberId: string | null): Promise<string | null> {
  if (!subscriberId) return null;
  const r = await ctx.db.tenant(tid, (c) => c.query("SELECT username FROM sip_subscribers WHERE id = $1", [subscriberId]));
  return r.rows[0]?.username ?? null;
}
