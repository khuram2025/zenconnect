import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { TENANT_ROLES, requireTenant, type Role } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, conflict, notFound } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { CAPABILITIES } from "./access.js";

const version = z.number().int().positive();
const grants = z.object({
  roles: z.array(z.enum(TENANT_ROLES as [Role,...Role[]])).min(1).max(7),
  playback: z.boolean(), controls: z.boolean(), deletion: z.boolean(),
}).strict();
const definition = grants.extend({
  name: z.string().trim().min(1).max(64).regex(/^[^\x00-\x1f\x7f]+$/),
  description: z.string().trim().max(240),
});
const edit = definition.extend({ revision: version, members: z.array(z.string().uuid()) });
const assignment = z.discriminatedUnion("mode", [
  grants.extend({ mode: z.literal("individual"), revision: version }),
  z.object({ mode: z.literal("role"), revision: version, role_id: z.string().uuid(), role_revision: version }).strict(),
]);
type Grants = z.infer<typeof grants>;
type Profile = z.infer<typeof definition> & { id: string; revision: number };
type Params = { Params: { tid: string; id: string } };
const fields = "id, name, description, roles, playback, controls, deletion, revision";
const persons = `SELECT u.id,u.display_name,s.username AS extension,u.disabled,u.roles,
  u.recording_playback_allowed AS playback,u.recording_controls_allowed AS controls,
  u.recording_delete_allowed AS deletion,u.access_role_id AS role_id,u.access_revision AS revision
  FROM web_users u LEFT JOIN sip_subscribers s ON s.id=u.sip_subscriber_id AND s.tenant_id=u.tenant_id
  WHERE u.tenant_id=$1`;
const stale = () => conflict("access_changed", "Access changed while you were editing. Reload and check the new permissions.");
function check(g: Grants & {name?: string}, self = false) {
  const reserved = ["admin","system admin","supervisor","agent","developer","quality reviewer","integration admin","auditor","individual access","platform_admin",...TENANT_ROLES];
  if (g.name && reserved.includes(g.name.trim().toLowerCase())) throw badRequest("Choose a distinct name for the custom role.");
  const admin = g.roles.includes("tenant_admin");
  if (self && !admin) throw badRequest("You cannot remove your own admin access.");
  if (new Set(g.roles).size !== g.roles.length) throw badRequest("Choose each permission group only once.");
  if (g.deletion && (!admin || !g.playback)) throw badRequest("Deleting recordings requires both admin access and playback.");
  if (g.playback && !g.roles.some(r => ["tenant_admin","supervisor","quality","agent"].includes(r)))
    throw badRequest("Select a group with call access to allow playback.");
  if (g.controls && !g.roles.some(r => ["tenant_admin","supervisor","agent"].includes(r)))
    throw badRequest("Select a live calling group to allow recording controls.");
}
async function lock(c: Tx, tid: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["company-access/" + tid]);
}
async function existing(c: Tx, tid: string, id: string, revision: number) {
  if (!isUuid(id)) throw notFound("Role");
  const role = (await c.query<Profile>("SELECT " + fields + " FROM company_access_roles WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [tid,id])).rows[0];
  if (!role) throw notFound("Role");
  if (revision !== role.revision) throw stale();
  return role;
}
async function apply(c: Tx, tid: string, ids: string[], g: Grants, role: Profile | null) {
  if (!ids.length) return;
  const r = await c.query(`UPDATE web_users SET roles=$3,recording_playback_allowed=$4,recording_controls_allowed=$5,
    recording_delete_allowed=$6,access_role_id=$7,access_role_revision=$8,access_revision=access_revision+1,updated_at=now()
    WHERE tenant_id=$1 AND id=ANY($2::uuid[]) RETURNING id`,
    [tid,ids,g.roles,g.playback,g.controls,g.deletion,role?.id ?? null,role?.revision ?? null]);
  if (r.rowCount !== ids.length) throw stale();
}
export async function companyRoleRoutes(api: FastifyInstance, ctx: Ctx) {
  const base = "/tenants/:tid/company-roles";
  api.get<Params>(base, async req => {
    const {tid} = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    return ctx.db.tenant(tid, async c => ({
      profiles: (await c.query("SELECT " + fields + " FROM company_access_roles WHERE tenant_id=$1 ORDER BY lower(name)",[tid])).rows,
      people: (await c.query(persons + " ORDER BY u.display_name,u.id",[tid])).rows,
      capabilities: CAPABILITIES.map(({key,label,roles}) => ({key,label,roles})),
    }));
  });
  api.post<Params>(base, async (req,reply) => {
    const {tid} = req.params;
    const {principal} = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(definition,req.body);
    check(b);
    const saved = await ctx.db.tenant(tid, async c => {
      await lock(c,tid);
      const p = (await c.query<Profile>(`INSERT INTO company_access_roles
        (tenant_id,name,description,roles,playback,controls,deletion) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${fields}`,
        [tid,b.name,b.description,b.roles,b.playback,b.controls,b.deletion])).rows[0]!;
      await audit(c,tid,principal.id,"admin.role_created","company_role/"+p.id,b);
      return p;
    });
    reply.code(201);
    return saved;
  });
  api.patch<Params>(base+"/:id", async req => {
    const {tid,id} = req.params;
    const {principal} = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(edit,req.body);
    return ctx.db.tenant(tid, async c => {
      await lock(c,tid);
      const before = await existing(c,tid,id,b.revision);
      const ids = (await c.query<{id:string}>("SELECT id FROM web_users WHERE tenant_id=$1 AND access_role_id=$2 ORDER BY id FOR UPDATE",[tid,id])).rows.map(x=>x.id);
      if (ids.join() !== [...b.members].sort().join()) throw stale();
      check(b,ids.includes(principal.id));
      const p = (await c.query<Profile>(`UPDATE company_access_roles SET name=$3,description=$4,roles=$5,playback=$6,
        controls=$7,deletion=$8,revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING ${fields}`,
        [tid,id,b.name,b.description,b.roles,b.playback,b.controls,b.deletion])).rows[0]!;
      await apply(c,tid,ids,p,p);
      await audit(c,tid,principal.id,"admin.role_updated","company_role/"+id,{before,after:p,users:ids});
      return p;
    });
  });
  api.delete<Params>(base+"/:id", async (req,reply) => {
    const {tid,id} = req.params;
    const {principal} = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const {revision} = parse(z.object({revision:z.coerce.number().int().positive()}),req.query);
    await ctx.db.tenant(tid, async c => {
      await lock(c,tid);
      const p = await existing(c,tid,id,revision);
      if ((await c.query("SELECT 1 FROM web_users WHERE tenant_id=$1 AND access_role_id=$2 LIMIT 1",[tid,id])).rowCount)
        throw conflict("role_in_use","Reassign every member before deleting this role.");
      await c.query("DELETE FROM company_access_roles WHERE tenant_id=$1 AND id=$2",[tid,id]);
      await audit(c,tid,principal.id,"admin.role_deleted","company_role/"+id,p);
    });
    reply.code(204);
  });
  api.put<Params>(base+"/users/:id", async req => {
    const {tid,id} = req.params;
    const {principal} = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("User");
    const b = parse(assignment,req.body);
    return ctx.db.tenant(tid, async c => {
      await lock(c,tid);
      const profile = b.mode === "role" ? await existing(c,tid,b.role_id,b.role_revision) : null;
      const before = (await c.query(persons+" AND u.id=$2 FOR UPDATE OF u",[tid,id])).rows[0];
      if (!before) throw notFound("User");
      if (before.revision !== b.revision) throw stale();
      const g = b.mode === "individual" ? b : profile!;
      check(g,before.id === principal.id);
      await apply(c,tid,[id],g,profile);
      const {roles,playback,controls,deletion,role_id} = before;
      await audit(c,tid,principal.id,"admin.user_access_updated","web_user/"+id,{before:{roles,playback,controls,deletion,role_id},after:g});
      return { saved:true };
    });
  });
}
