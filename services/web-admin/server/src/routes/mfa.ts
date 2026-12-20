import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { Mfa } from "../auth/mfa.js";
import { verifyPassword } from "../auth/password.js";
import { SECURITY_READERS, requireTenant, requireUser } from "../auth/principal.js";
import { isUuid } from "../lib/db.js";
import { audit } from "../lib/audit.js";
import { Problem, badRequest, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

// Two-step sign-in for the signed-in person and the company's rule (build plan P6-05, ADR 0035, migration 111).
// The sign-in side (code step after the password) is in routes/auth.ts.

const Code = z.string().trim().regex(/^\d{3} ?\d{3}$/, "Enter the 6-digit code from your authenticator app");
const Setup = z.object({ password: z.string().min(1).max(256) });
const Confirm = z.object({ code: Code });
const Disable = z
  .object({ password: z.string().min(1).max(256), code: Code.optional(), recovery_code: z.string().trim().min(10).max(20).optional() })
  .refine((b) => !!b.code !== !!b.recovery_code, { path: ["code"], message: "Enter the 6-digit code or a recovery code" });
const Policy = z.object({ mfa_required_for_admins: z.boolean() });

type P = { Params: { tid: string; uid: string } };

export async function mfaRoutes(api: FastifyInstance, ctx: Ctx) {
  const mfa = new Mfa(ctx.db, ctx.cfg.mfa);
  const strict = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

  const checkPassword = async (email: string, password: string) => {
    const r = await ctx.db.platform((c) => c.query("SELECT password_hash FROM auth_find_user($1)", [email]));
    if (!(await verifyPassword(r.rows[0]?.password_hash ?? null, password))) {
      throw badRequest("Password is not correct", [{ field: "password", message: "Not correct" }]);
    }
  };
  const wrongCode = () => badRequest("The code was not accepted", [{ field: "code", message: "Check the code in your authenticator app. Each code works once." }]);

  // Whether the signed-in person has it, must have it, and how many recovery codes are left.
  api.get("/auth/mfa", async (req) => mfa.state(requireUser(req).id));

  // Step 1 of setting it up: confirm the password, get the key (and the otpauth link) for the app.
  api.post("/auth/mfa/setup", strict, async (req, reply) => {
    const p = requireUser(req);
    const body = parse(Setup, req.body);
    await checkPassword(p.email, body.password);
    reply.header("Cache-Control", "no-store");
    return mfa.begin(p.id, p.email);
  });

  // Step 2: the first code from the app turns it on; the answer carries the ten recovery codes, shown once.
  api.post("/auth/mfa/confirm", strict, async (req, reply) => {
    const p = requireUser(req);
    const body = parse(Confirm, req.body);
    const codes = await mfa.confirm(p.id, body.code);
    if (!codes) throw wrongCode();
    reply.header("Cache-Control", "no-store");
    return { recovery_codes: codes };
  });

  // New recovery codes (needs a current code; the old ones stop working).
  api.post("/auth/mfa/recovery-codes", strict, async (req, reply) => {
    const p = requireUser(req);
    const body = parse(Confirm, req.body);
    if ((await mfa.check(p.id, { code: body.code })) !== "code") throw wrongCode();
    reply.header("Cache-Control", "no-store");
    return { recovery_codes: await mfa.renewRecovery(p.id) };
  });

  // Turn it off: password and a code. Refused while the person's company (or the appliance) requires it.
  api.post("/auth/mfa/disable", strict, async (req, reply) => {
    const p = requireUser(req);
    const body = parse(Disable, req.body);
    const st = await mfa.state(p.id);
    if (!st.enrolled && !st.setup_started) throw notFound("Two-step sign-in");
    if (st.required) throw new Problem(409, "mfa_required", "Required", "Two-step sign-in is required for your account, so it cannot be turned off. An administrator can reset it if you lose your phone.");
    await checkPassword(p.email, body.password);
    if (st.enrolled && !(await mfa.check(p.id, body))) throw wrongCode();
    await mfa.remove(p.id, p.id);
    return reply.status(204).send();
  });

  // The company's rule and who of its administrators has it.
  api.get<P>("/tenants/:tid/security", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    return ctx.db.tenant(tid, async (c) => {
      const pol = (await c.query("SELECT require_for_admins, updated_at FROM auth_mfa_policy WHERE tenant_id = $1", [tid])).rows[0];
      const admins = (await c.query(
        `SELECT u.id, u.email, u.display_name, u.disabled,
                EXISTS (SELECT 1 FROM auth_mfa m WHERE m.user_id = u.id AND m.confirmed_at IS NOT NULL) AS mfa_enabled
           FROM web_users u WHERE 'tenant_admin' = ANY (u.roles) ORDER BY u.display_name`)).rows;
      return {
        mfa_required_for_admins: pol?.require_for_admins === true,
        updated_at: pol?.updated_at ?? null,
        platform_admins_required: ctx.cfg.mfa.requirePlatformAdmin,
        secrets_encrypted: !!ctx.cfg.mfa.encryptionKey,
        admins,
      };
    });
  });

  api.put<P>("/tenants/:tid/security", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const body = parse(Policy, req.body);
    await ctx.db.tenant(tid, async (c) => {
      await c.query(
        `INSERT INTO auth_mfa_policy (tenant_id, require_for_admins, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET require_for_admins = EXCLUDED.require_for_admins, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [tid, body.mfa_required_for_admins, principal.id]);
      await audit(c, tid, principal.id, "security.mfa_policy_changed", `tenant/${tid}`, { required_for_admins: body.mfa_required_for_admins });
    });
    return { mfa_required_for_admins: body.mfa_required_for_admins };
  });

  // An administrator removes someone's second step (lost phone). They set it up again at their next sign-in if
  // it is required for them.
  api.post<P>("/tenants/:tid/users/:uid/mfa/reset", async (req, reply) => {
    const { tid, uid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(uid)) throw notFound("User");
    const found = await ctx.db.tenant(tid, (c) => c.query("SELECT 1 FROM web_users WHERE id = $1", [uid]));
    if (!found.rowCount) throw notFound("User");
    if (!(await mfa.remove(uid, principal.id))) throw notFound("Two-step sign-in");
    return reply.status(204).send();
  });
}
