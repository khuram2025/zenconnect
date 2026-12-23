import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, TENANT_ROLES, type Role } from "../auth/principal.js";
import { hashPassword } from "../auth/password.js";
import { companyRules, generateFor, passwordProblemFor, REUSED, reusedPassword } from "../auth/policy.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/problem.js";
import { isUuid, type Tx } from "../lib/db.js";
import { parse, z } from "../lib/validate.js";

type P = { Params: { tid: string; id: string } };

const name = z.string().trim().min(1).max(60).nullable().optional();
function validZone(tz: string): boolean {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
/** Profile fields shared by create and edit; null clears a field. */
export const Profile = {
  first_name: name,
  last_name: name,
  mobile: z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "International format, e.g. +966501234567").nullable().optional(),
  language: z.string().trim().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "A language code such as en or ar").nullable().optional(),
  time_zone: z.string().trim().max(64).refine(validZone, "Unknown time zone").nullable().optional(),
};
const PROFILE_KEYS = ["first_name", "last_name", "mobile", "language", "time_zone"] as const;

export const roles = z.array(z.enum(TENANT_ROLES as [Role, ...Role[]])).min(1, "Pick at least one role").max(7);
const NewUser = z.object({
  email: z.email().max(254).transform((s) => s.toLowerCase()),
  display_name: z.string().trim().min(1).max(120),
  roles,
  sip_subscriber_id: z.string().regex(/^\d+$/).nullable().optional(),
  password: z.string().optional(),
  ...Profile,
});
const ResetPassword = z.object({ password: z.string().max(256).optional() });
const EditUser = z.object({
  display_name: z.string().trim().min(1).max(120).optional(),
  roles: roles.optional(),
  sip_subscriber_id: z.string().regex(/^\d+$/).nullable().optional(),
  disabled: z.boolean().optional(),
  ...Profile,
});

/** The extension must exist in this tenant (RLS hides other tenants' rows). */
async function checkExtension(c: Tx, id: string | null | undefined) {
  if (!id) return;
  const r = await c.query("SELECT 1 FROM sip_subscribers WHERE id = $1", [id]);
  if (!r.rowCount) throw badRequest("Extension not found", [{ field: "sip_subscriber_id", message: "Extension not found" }]);
}

const COLS = `u.id, u.email, u.display_name, u.roles, u.disabled,
              u.recording_playback_allowed, u.recording_delete_allowed, u.recording_controls_allowed,
              (SELECT ar.name FROM company_access_roles ar WHERE ar.tenant_id=u.tenant_id AND ar.id=u.access_role_id) AS access_role_name, u.last_login_at, u.created_at,
              u.sip_subscriber_id::text, s.username AS extension,
              u.first_name, u.last_name, u.mobile, u.language, u.time_zone,
              EXISTS (SELECT 1 FROM auth_mfa m WHERE m.user_id = u.id AND m.confirmed_at IS NOT NULL) AS mfa_enabled,
              CASE WHEN u.locked_until > now() THEN u.locked_until END AS locked_until`;

export async function userRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<P>("/tenants/:tid/users", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "auditor"]);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(`SELECT ${COLS} FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id ORDER BY u.display_name`),
    );
    return { items: r.rows, next_cursor: null };
  });

  api.get<P>("/tenants/:tid/users/:id", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "auditor"]);
    if (!isUuid(id)) throw notFound("User");
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(`SELECT ${COLS} FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id WHERE u.id = $1`, [id]),
    );
    if (!r.rows[0]) throw notFound("User");
    return r.rows[0];
  });

  api.post<P>("/tenants/:tid/users", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(NewUser, req.body);
    // A typed password meets the company's rules (migration 113); a generated one is made to.
    const rules = await companyRules(ctx.db, tid);
    const password = b.password || generateFor(rules);
    const why = passwordProblemFor(password, rules, { email: b.email, display_name: b.display_name });
    if (why) throw badRequest(why, [{ field: "password", message: why }]);
    const h = await hashPassword(password);
    const row = await ctx.db.tenant(tid, async (c) => {
      await checkExtension(c, b.sip_subscriber_id);
      const r = await c.query(
        `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id,
                                first_name, last_name, mobile, language, time_zone)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [tid, b.email, b.display_name, h, b.roles, b.sip_subscriber_id ?? null,
         b.first_name ?? null, b.last_name ?? null, b.mobile ?? null, b.language ?? null, b.time_zone ?? null],
      );
      const id = r.rows[0].id;
      await audit(c, tid, principal.id, "admin.user_created", `web_user/${id}`, { email: b.email, roles: b.roles });
      const full = await c.query(`SELECT ${COLS} FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id WHERE u.id = $1`, [id]);
      return full.rows[0];
    });
    reply.status(201);
    return { ...row, ...(b.password ? {} : { initial_password: password }) };
  });

  api.patch<P>("/tenants/:tid/users/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("User");
    const b = parse(EditUser, req.body);
    if (id === principal.id && (b.disabled === true || (b.roles && !b.roles.includes("tenant_admin")))) {
      throw badRequest("You cannot disable yourself or remove your own admin role");
    }
    return ctx.db.tenant(tid, async (c) => {
      await checkExtension(c, b.sip_subscriber_id);
      if (b.roles) {
        const current = (await c.query("SELECT access_role_id, roles FROM web_users WHERE id=$1 FOR UPDATE",[id])).rows[0];
        if (current?.access_role_id && current.roles.join() !== b.roles.join())
          throw badRequest("Use Roles & permissions to switch this user to individual access first.");
      }
      const r = await c.query(
        `UPDATE web_users SET
            display_name = coalesce($2, display_name),
            roles = coalesce($3, roles),
            sip_subscriber_id = CASE WHEN $4 THEN $5::bigint ELSE sip_subscriber_id END,
            disabled = coalesce($6, disabled),
            updated_at = now()
          WHERE id = $1 RETURNING id`,
        [id, b.display_name ?? null, b.roles ?? null, b.sip_subscriber_id !== undefined, b.sip_subscriber_id ?? null, b.disabled ?? null],
      );
      if (!r.rows[0]) throw notFound("User");
      // Profile fields: only the keys sent change; null clears one.
      const sent = PROFILE_KEYS.filter((k) => b[k] !== undefined);
      if (sent.length) {
        await c.query(
          `UPDATE web_users SET ${sent.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`,
          [id, ...sent.map((k) => b[k] ?? null)],
        );
      }
      await audit(c, tid, principal.id, "admin.user_updated", `web_user/${id}`, b);
      const full = await c.query(`SELECT ${COLS} FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id WHERE u.id = $1`, [id]);
      return full.rows[0];
    });
  });

  api.post<P>("/tenants/:tid/users/:id/reset_password", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("User");
    // An admin may type the new password (shown to nobody else); otherwise one is generated.
    const b = parse(ResetPassword, req.body);
    const custom = b.password ? b.password : null;
    const rules = await companyRules(ctx.db, tid);
    if (custom) {
      const who = (await ctx.db.tenant(tid, (c) => c.query("SELECT email, display_name FROM web_users WHERE id = $1", [id]))).rows[0];
      if (!who) throw notFound("User");
      const why = passwordProblemFor(custom, rules, who);
      if (why) throw badRequest(why, [{ field: "password", message: why }]);
      if (await reusedPassword(ctx.db, id, custom, rules)) throw badRequest(REUSED, [{ field: "password", message: REUSED }]);
    }
    const password = custom ?? generateFor(rules);
    const h = await hashPassword(password);
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("UPDATE web_users SET password_hash = $2, updated_at = now() WHERE id = $1 RETURNING id", [id, h]);
      if (!r.rows[0]) throw notFound("User");
      await audit(c, tid, principal.id, "admin.user_password_reset", `web_user/${id}`, { custom: !!custom });
    });
    return custom ? { custom: true } : { initial_password: password };
  });

  // Lifts a lock left by too many wrong passwords (migration 113).
  api.post<P>("/tenants/:tid/users/:id/unlock", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("User");
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("UPDATE web_users SET locked_until = NULL, failed_logins = 0 WHERE id = $1 RETURNING id", [id]);
      if (!r.rows[0]) throw notFound("User");
      await audit(c, tid, principal.id, "admin.user_unlocked", `web_user/${id}`, {});
    });
    return reply.status(204).send();
  });

  // Signs a person out of every browser and phone app (a lost phone, someone leaving).
  api.post<P>("/tenants/:tid/users/:id/sign-out", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("User");
    if (id === principal.id) throw badRequest("Use Sign out everywhere on your Account page to sign yourself out");
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("UPDATE web_users SET session_epoch = session_epoch + 1 WHERE id = $1 RETURNING id", [id]);
      if (!r.rows[0]) throw notFound("User");
      await audit(c, tid, principal.id, "admin.user_signed_out", `web_user/${id}`, {});
    });
    return reply.status(204).send();
  });

  api.delete<P>("/tenants/:tid/users/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("User");
    if (id === principal.id) throw badRequest("You cannot delete your own account");
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("DELETE FROM web_users WHERE id = $1 RETURNING email", [id]);
      if (!r.rows[0]) throw notFound("User");
      await audit(c, tid, principal.id, "admin.user_deleted", `web_user/${id}`, { email: r.rows[0].email });
    });
    return reply.status(204).send();
  });
}
