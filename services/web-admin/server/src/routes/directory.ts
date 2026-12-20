import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, SECURITY_READERS, TENANT_ROLES } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { parse, z } from "../lib/validate.js";
import { SCIM_SCOPE, syncDirectoryRoles } from "../public/scim.js";

/**
 * Directory sync rules of a company (build plan P6-05, migration 117, ADR 0035 s13):
 *   GET /tenants/:tid/directory-sync   the rules, what the directory manages, and how to connect it
 *   PUT /tenants/:tid/directory-sync   {manage_roles, role_map: [{group, roles}], default_roles}  (administrators)
 * The directory itself talks SCIM 2.0 to /api/public/scim/v2 with an API key holding directory:write.
 */

const RoleEnum = z.enum(TENANT_ROLES as unknown as [string, ...string[]]);
const Rules = z.object({
  manage_roles: z.boolean(),
  role_map: z.array(z.object({
    group: z.string().trim().min(1, "Name the group (its name or the directory's id for it)").max(256),
    roles: z.array(RoleEnum).min(1, "Pick at least one role").max(7),
  }).strict()).max(50),
  default_roles: z.array(RoleEnum).min(1, "Pick at least one role").max(7),
}).strict();

type P = { Params: { tid: string } };

export async function directorySyncRoutes(api: FastifyInstance, ctx: Ctx) {
  const view = (tid: string) => ctx.db.tenant(tid, async (c) => {
    const s = (await c.query("SELECT manage_roles, role_map, default_roles, updated_at FROM dir_settings")).rows[0];
    const counts = (await c.query<{ people: number; disabled: number; groups: number; last: Date | null }>(
      `SELECT (SELECT count(*)::int FROM dir_users) AS people,
              (SELECT count(*)::int FROM dir_users d JOIN web_users w ON w.id = d.user_id WHERE w.disabled) AS disabled,
              (SELECT count(*)::int FROM dir_groups) AS groups,
              (SELECT max(at) FROM audit_log WHERE action LIKE 'directory.%') AS last`)).rows[0]!;
    const keys = (await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM api_keys WHERE $1 = ANY (scopes) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      [SCIM_SCOPE])).rows[0]!.n;
    const groups = (await c.query<{ display_name: string; external_id: string | null; members: number }>(
      `SELECT g.display_name, g.external_id, (SELECT count(*)::int FROM dir_group_members m WHERE m.group_id = g.id) AS members
         FROM dir_groups g ORDER BY g.display_name LIMIT 200`)).rows;
    return {
      manage_roles: s?.manage_roles ?? false,
      role_map: s?.role_map ?? [],
      default_roles: s?.default_roles ?? ["agent"],
      updated_at: s?.updated_at ?? null,
      people: counts.people,
      people_disabled: counts.disabled,
      groups,
      last_change_at: counts.last,
      scim_path: "/api/public/scim/v2",
      scope: SCIM_SCOPE,
      keys_with_scope: keys,
    };
  });

  api.get<P>("/tenants/:tid/directory-sync", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    return view(tid);
  });

  api.put<P>("/tenants/:tid/directory-sync", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Rules, req.body);
    await ctx.db.tenant(tid, async (c) => {
      const before = (await c.query("SELECT manage_roles, role_map, default_roles FROM dir_settings")).rows[0] ?? null;
      await c.query(
        `INSERT INTO dir_settings (tenant_id, manage_roles, role_map, default_roles, updated_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id) DO UPDATE SET manage_roles = EXCLUDED.manage_roles, role_map = EXCLUDED.role_map,
           default_roles = EXCLUDED.default_roles, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [tid, b.manage_roles, JSON.stringify(b.role_map), b.default_roles, principal.id]);
      await audit(c, tid, principal.id, "security.directory_sync_changed", `tenant/${tid}`, {
        manage_roles: { from: before?.manage_roles ?? false, to: b.manage_roles }, rules: b.role_map.length, default_roles: b.default_roles,
      });
      // The rules apply at once to everyone the directory manages (the company's last administrator is kept).
      await syncDirectoryRoles(c, "all", (action, target, detail) => audit(c, tid, principal.id, action, target, detail));
    });
    return view(tid);
  });
}
