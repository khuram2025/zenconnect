import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { CONTROL_ACTIONS } from "../live/hub.js";
import { badRequest, forbidden, notFound } from "../lib/problem.js";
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
const Monitor = z.object({ call_uuid: z.string().uuid(), mode: z.enum(["listen", "whisper", "barge"]) });

export async function liveRoutes(api: FastifyInstance, ctx: Ctx) {
  const viewers = ["tenant_admin", "supervisor", "agent"] as const;

  api.get<P>("/tenants/:tid/live/snapshot", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, [...viewers]);
    return ctx.live.snapshot(tid);
  });

  // Server-sent events: a snapshot first, then every live event for the tenant.
  api.get<P>("/tenants/:tid/live/stream", async (req, reply) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, [...viewers]);
    const snap = await ctx.live.snapshot(tid);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
    const off = ctx.live.listen(tid, (env) => res.write(`data: ${JSON.stringify(env)}\n\n`));
    const ping = setInterval(() => res.write(`: ping\n\n`), 15_000);
    req.raw.on("close", () => {
      off();
      clearInterval(ping);
    });
  });

  api.get<P>("/tenants/:tid/live/calls/:uuid", async (req) => {
    const { tid, uuid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, [...viewers]);
    if (!isUuid(uuid)) throw notFound("Call");
    const d = ctx.live.callDetail(tid, uuid);
    if (!d) throw notFound("Call");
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

  // Supervisor: listen, whisper or barge.
  api.post<P>("/tenants/:tid/live/monitor", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["supervisor", "tenant_admin"]);
    const b = parse(Monitor, req.body);
    const call = ctx.live.callDetail(tid, b.call_uuid)?.call;
    if (!call || call.state === "ended") throw notFound("Call");
    const ev = makeEvent({
      tenantId: tid,
      domain: ctx.live.simulated ? "ai" : "pbx",
      event: ctx.live.simulated ? "alert_raised" : `cmd.monitor`,
      correlationId: b.call_uuid,
      data: ctx.live.simulated
        ? { severity: "info", call_uuid: b.call_uuid, agent_extension: call.agent_extension, message: `${principal.display_name} started ${b.mode === "listen" ? "listening to" : b.mode === "whisper" ? "whispering on" : "barging into"} the call with ${call.caller_name ?? call.caller_id_number}` }
        : { call_uuid: b.call_uuid, mode: b.mode, supervisor_user_id: principal.id },
    });
    if (ctx.live.simulated) ctx.bus.publishLocal(ev.subject, ev.envelope);
    else await ctx.bus.publish(ev.subject, ev.envelope);
    reply.status(202);
    return { accepted: true, mode: b.mode, simulated: ctx.live.simulated };
  });
}

async function ownExtension(ctx: Ctx, tid: string, subscriberId: string | null): Promise<string | null> {
  if (!subscriberId) return null;
  const r = await ctx.db.tenant(tid, (c) => c.query("SELECT username FROM sip_subscribers WHERE id = $1", [subscriberId]));
  return r.rows[0]?.username ?? null;
}
