import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { SECURITY_READERS, requireTenant } from "../auth/principal.js";
import { companyRules, describeRules, type SignInRules } from "../auth/policy.js";
import { audit } from "../lib/audit.js";
import { parse, z } from "../lib/validate.js";

type P = { Params: { tid: string } };

/** A company's password and session rules (migration 113, ADR 0035 s7). Absent fields keep their value. */
const Rules = z
  .object({
    min_length: z.number().int().min(5, "At least 5").max(64, "At most 64"),
    require_mix: z.boolean(),
    block_common: z.boolean(),
    history_count: z.number().int().min(0).max(24, "At most 24"),
    lockout_attempts: z.number().int().refine((n) => n === 0 || (n >= 3 && n <= 50), "Off (0), or 3 to 50"),
    lockout_minutes: z.number().int().min(1, "At least 1 minute").max(1440, "At most 24 hours"),
    idle_minutes: z.number().int().min(5, "At least 5 minutes").max(10080, "At most 7 days").nullable(),
    max_session_hours: z.number().int().min(1, "At least 1 hour").max(720, "At most 30 days").nullable(),
  })
  .partial()
  .strict();

const FIELDS = ["min_length", "require_mix", "block_common", "history_count", "lockout_attempts", "lockout_minutes", "idle_minutes", "max_session_hours"] as const;

export async function signInPolicyRoutes(api: FastifyInstance, ctx: Ctx) {
  /** The rules, the appliance's default session length, and who is locked out right now. */
  const view = async (tid: string) => {
    const rules = await companyRules(ctx.db, tid);
    return ctx.db.tenant(tid, async (c) => {
      const meta = (await c.query("SELECT updated_at FROM auth_sign_in_policy WHERE tenant_id = $1", [tid])).rows[0];
      const locked = (await c.query(
        `SELECT id, email, display_name, locked_until FROM web_users WHERE locked_until > now() ORDER BY locked_until DESC LIMIT 200`)).rows;
      return {
        ...rules,
        updated_at: meta?.updated_at ?? null,
        default_idle_minutes: Math.round(ctx.cfg.sessionTtlSeconds / 60),
        app_token_days: Math.round(ctx.cfg.clientTokenTtlSeconds / 86400),
        summary: describeRules(rules),
        locked,
      };
    });
  };

  api.get<P>("/tenants/:tid/sign-in-policy", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    return view(tid);
  });

  // Stricter rules apply to new passwords and new sessions; existing passwords keep working until changed.
  api.put<P>("/tenants/:tid/sign-in-policy", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const body = parse(Rules, req.body);
    const before = await companyRules(ctx.db, tid);
    const next: SignInRules = { ...before, ...body };
    const changed = Object.fromEntries(FIELDS.filter((k) => before[k] !== next[k]).map((k) => [k, { from: before[k], to: next[k] }]));
    await ctx.db.tenant(tid, async (c) => {
      await c.query(
        `INSERT INTO auth_sign_in_policy (tenant_id, ${FIELDS.join(", ")}, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (tenant_id) DO UPDATE SET ${FIELDS.map((f) => `${f} = EXCLUDED.${f}`).join(", ")},
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [tid, ...FIELDS.map((f) => next[f]), principal.id]);
      if (Object.keys(changed).length) await audit(c, tid, principal.id, "security.sign_in_policy_changed", `tenant/${tid}`, changed);
    });
    return view(tid);
  });
}
