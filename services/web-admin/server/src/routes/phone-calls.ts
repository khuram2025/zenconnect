import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, type Principal, type Role } from "../auth/principal.js";
import { Problem, badRequest } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

/**
 * What the browser phone asks the phone system besides SIP (services/pbx-control/phonecalls.py):
 *  - phone-calls: this page leaves answered calls behind for the page that replaces it (a refresh), or is back;
 *  - park and parked: put a caller in a park orbit, and the company's parked calls.
 * The extension always comes from the session, and pbx-control finds the call among that extension's own calls.
 */
type P = { Params: { tid: string } };
const CALLERS: Role[] = ["agent", "supervisor", "tenant_admin"];

const SipCallId = z.string().regex(/^[\x21-\x7e]{1,200}$/);
const PhoneCalls = z.object({ action: z.enum(["leaving", "back"]), sip_call_ids: z.array(SipCallId).min(1).max(8), at: z.number().int().positive() });
const Park = z.object({ sip_call_id: SipCallId, peer: z.string().max(64).optional(), peer_name: z.string().max(120).nullish() });

/** Refusals of pbx-control, in words for the person at the phone. */
const REFUSED: Record<string, [number, string]> = {
  park_off: [409, "Parking calls is turned off for your company."],
  park_full: [409, "Every park slot is in use."],
  not_connected: [409, "Only a call with another person can be parked."],
  call_gone: [409, "The call has ended."],
};

export async function phoneCallRoutes(api: FastifyInstance, ctx: Ctx) {
  const ownExtension = async (tid: string, p: Principal): Promise<string> => {
    const r = p.sip_subscriber_id
      ? await ctx.db.tenant(tid, (c) => c.query<{ username: string }>("SELECT username FROM sip_subscribers WHERE id = $1", [p.sip_subscriber_id]))
      : null;
    if (!r?.rows[0]) throw badRequest("Your account has no extension. Ask an admin to link one in Users.");
    return r.rows[0].username;
  };
  const ask = async (tid: string, cmd: string, data: Record<string, unknown>) => {
    if (!ctx.bus.hasNats) throw new Problem(503, "phone_system_unavailable", "Phone system not connected", "This console is not connected to the phone system.");
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: `cmd.${cmd}`, data });
    let res: Record<string, unknown>;
    try {
      res = await ctx.bus.request(ev.subject, ev.envelope, 4000);
    } catch {
      throw new Problem(503, "phone_system_unavailable", "Phone system did not answer", "The phone system did not answer. Try again in a moment.");
    }
    if (res.ok === true) return res;
    const code = String(res.code ?? "failed");
    const [status, text] = REFUSED[code] ?? [502, "The phone system could not do that."];
    throw new Problem(status, code, "Not done", text);
  };

  api.post<P>("/tenants/:tid/agent/phone-calls", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, CALLERS);
    const b = parse(PhoneCalls, req.body);
    await ask(tid, "phone_calls", { extension: await ownExtension(tid, principal), ...b });
    return reply.status(204).send();
  });

  api.post<P>("/tenants/:tid/agent/park", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, CALLERS);
    const b = parse(Park, req.body);
    const r = await ask(tid, "park", { extension: await ownExtension(tid, principal), ...b });
    return { slot: String(r.slot), code: String(r.code) };
  });

  api.get<P>("/tenants/:tid/agent/parked", async (req, reply) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, CALLERS);
    reply.header("Cache-Control", "no-store");
    const r = await ask(tid, "parked", {});
    const calls = Array.isArray(r.calls) ? (r.calls as Array<Record<string, unknown>>) : [];
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    return {
      enabled: r.enabled === true,
      items: calls.map((c) => ({
        slot: String(c.slot), code: String(c.code), number: str(c.number), name: str(c.name),
        parked_at: typeof c.parked_at === "number" ? new Date(c.parked_at * 1000).toISOString() : null, parked_by: str(c.parked_by),
      })),
    };
  });
}
