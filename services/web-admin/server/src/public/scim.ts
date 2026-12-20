import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { hashPassword } from "../auth/password.js";
import { TENANT_ROLES } from "../auth/principal.js";
import { isUuid, type Tx } from "../lib/db.js";
import { fromPg, Problem } from "../lib/problem.js";
import { hasScope, type ApiKeyPrincipal } from "./keys.js";

/**
 * Directory sync over SCIM 2.0 (build plan P6-05, migration 117, ADR 0035 s13), under /api/public/scim/v2.
 * Microsoft Entra ID, Okta or any SCIM client creates, changes and disables a company's people, and its groups can
 * set their roles (the company's directory sync rules, routes/directory.ts). The client authenticates with an API
 * key that holds directory:write.
 *
 * People: userName and the work e-mail give the sign-in e-mail; displayName or name gives the name; active=false
 * disables the person and signs them out everywhere. DELETE disables them too and ends the directory's hold on them
 * (nobody is erased, so the audit trail stays whole). A person who already exists with that e-mail is taken over
 * by the directory at its first change. The directory can never disable or demote the company's last enabled
 * administrator (409).
 * Groups: members are people of the company. When the company lets groups set roles, a managed person's roles are
 * the roles of the rules whose group matches one of their groups (by name, or by the directory's id for it), or the
 * default roles if none does.
 */

const SCHEMA_USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCHEMA_GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCHEMA_LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCHEMA_ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const SCHEMA_PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
export const SCIM_SCOPE = "directory:write";
const EMAIL_RE = /^[^@\s]+@[^@\s]+$/;
const MAX_COUNT = 200;

/** A SCIM error: status, scimType (RFC 7644 s3.12) and a sentence. */
class ScimError extends Error {
  constructor(public status: number, public scimType: string | undefined, detail: string) {
    super(detail);
  }
}
const invalidValue = (detail: string) => new ScimError(400, "invalidValue", detail);

type Role = string;
export interface DirSettings { manage_roles: boolean; role_map: Array<{ group: string; roles: Role[] }>; default_roles: Role[] }
interface UserRow {
  id: string; email: string; display_name: string; first_name: string | null; last_name: string | null; roles: Role[];
  disabled: boolean; created_at: Date; updated_at: Date; external_id: string | null; user_name: string | null; managed: boolean;
}
interface GroupRow { id: string; display_name: string; external_id: string | null; created_at: Date; updated_at: Date }

const USER_SELECT = `SELECT w.id, w.email, w.display_name, w.first_name, w.last_name, w.roles, w.disabled, w.created_at, w.updated_at,
    d.external_id, d.user_name, (d.user_id IS NOT NULL) AS managed
  FROM web_users w LEFT JOIN dir_users d ON d.user_id = w.id`;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
/** SCIM booleans arrive as true/false or, from Entra ID, as "True"/"False". */
function bool(v: unknown, field: string): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && /^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
  throw invalidValue(`${field} must be true or false`);
}

/** The attributes the directory may set on a person; undefined = not sent. */
interface UserIn {
  userName?: string; externalId?: string | null; displayName?: string; givenName?: string; familyName?: string;
  formatted?: string; email?: string; active?: boolean;
}

function workEmail(emails: unknown): string | undefined {
  if (!Array.isArray(emails)) return undefined;
  const list = emails.filter((e) => e && typeof e === "object" && typeof (e as { value?: unknown }).value === "string") as Array<{ value: string; primary?: unknown; type?: unknown }>;
  const pick = list.find((e) => e.primary === true || e.primary === "True" || e.primary === "true") ?? list.find((e) => e.type === "work") ?? list[0];
  return pick?.value;
}

/** Reads a full User resource (POST, PUT). */
function userFromBody(b: unknown): UserIn {
  if (!b || typeof b !== "object") throw invalidValue("A User resource is required");
  const o = b as Record<string, unknown>;
  const name = (o.name && typeof o.name === "object" ? o.name : {}) as Record<string, unknown>;
  const u: UserIn = {
    userName: str(o.userName), externalId: str(o.externalId) ?? null, displayName: str(o.displayName),
    givenName: str(name.givenName), familyName: str(name.familyName), formatted: str(name.formatted), email: workEmail(o.emails),
  };
  if (o.active !== undefined) u.active = bool(o.active, "active");
  if (!u.userName?.trim()) throw invalidValue("userName is required");
  return u;
}

/** Applies one PATCH operation to the changes for a person (RFC 7644 s3.5.2; Entra ID's capitalised ops too). */
function userPatch(ops: unknown): UserIn {
  const u: UserIn = {};
  const set = (path: string, v: unknown, remove: boolean) => {
    const p = path.toLowerCase();
    if (p === "active") u.active = remove ? true : bool(v, "active");
    else if (p === "username") u.userName = str(v);
    else if (p === "externalid") u.externalId = remove ? null : str(v) ?? null;
    else if (p === "displayname") u.displayName = str(v);
    else if (p === "name.givenname") u.givenName = str(v);
    else if (p === "name.familyname") u.familyName = str(v);
    else if (p === "name.formatted") u.formatted = str(v);
    else if (p === "name" && v && typeof v === "object") {
      const n = v as Record<string, unknown>;
      u.givenName = str(n.givenName) ?? u.givenName; u.familyName = str(n.familyName) ?? u.familyName; u.formatted = str(n.formatted) ?? u.formatted;
    } else if (/^emails(\[.*\])?(\.value)?$/.test(p)) {
      const e = typeof v === "string" ? v : workEmail(Array.isArray(v) ? v : [v]);
      if (e && !remove) u.email = e;
    }
    // Other attributes (title, phone numbers, the enterprise extension...) are not kept: ignored.
  };
  for (const op of patchOps(ops)) {
    const kind = op.op;
    if (op.path) set(op.path, op.value, kind === "remove");
    else if (op.value && typeof op.value === "object" && kind !== "remove") {
      for (const [k, v] of Object.entries(op.value as Record<string, unknown>)) set(k, v, false);
    }
  }
  return u;
}

function patchOps(body: unknown): Array<{ op: "add" | "replace" | "remove"; path?: string; value?: unknown }> {
  const o = body as { schemas?: unknown; Operations?: unknown } | null;
  if (!o || !Array.isArray(o.Operations) || (Array.isArray(o.schemas) && !o.schemas.includes(SCHEMA_PATCH))) {
    throw invalidValue("A PatchOp with Operations is required");
  }
  if (o.Operations.length > 100) throw new ScimError(400, "tooMany", "At most 100 operations");
  return o.Operations.map((x) => {
    const op = String((x as { op?: unknown })?.op ?? "").toLowerCase();
    if (op !== "add" && op !== "replace" && op !== "remove") throw invalidValue("op must be add, replace or remove");
    const path = str((x as { path?: unknown }).path);
    return { op, ...(path ? { path } : {}), value: (x as { value?: unknown }).value };
  });
}

/** `attr eq "value"` filters only (what Entra ID and Okta send). */
function parseFilter(f: string | undefined, attrs: string[]): { attr: string; value: string } | null {
  if (!f) return null;
  const m = /^\s*([A-Za-z.]+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(f);
  const attr = m && attrs.find((a) => a.toLowerCase() === m[1]!.toLowerCase());
  if (!m || !attr) throw new ScimError(400, "invalidFilter", `Only filters like ${attrs[0]} eq "value" are supported`);
  return { attr, value: m[2]!.replace(/\\(.)/g, "$1") };
}

function paging(q: Record<string, string | undefined>) {
  const start = Math.max(1, Number.parseInt(q.startIndex ?? "1", 10) || 1);
  const count = Math.min(MAX_COUNT, Math.max(0, Number.parseInt(q.count ?? "100", 10) || 0));
  return { start, count };
}

const list = (items: unknown[], total: number, start: number) =>
  ({ schemas: [SCHEMA_LIST], totalResults: total, startIndex: start, itemsPerPage: items.length, Resources: items });

export async function scimRoutes(app: FastifyInstance, ctx: Ctx, auth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) {
  app.addContentTypeParser(["application/scim+json"], { parseAs: "string" }, (_req, body, done) => {
    try {
      done(null, body === "" ? {} : JSON.parse(body as string));
    } catch {
      done(new ScimError(400, "invalidSyntax", "The body is not valid JSON"), undefined);
    }
  });
  app.setErrorHandler((err, req, reply) => {
    let status = 500;
    let scimType: string | undefined;
    let detail = `Reference ${req.id}`;
    if (err instanceof ScimError) ({ status, scimType, message: detail } = err);
    else {
      const p = err instanceof Problem ? err : fromPg(err);
      if (p) {
        status = p.status === 422 ? 400 : p.status;
        scimType = p.status === 409 ? "uniqueness" : p.status === 422 ? "invalidValue" : undefined;
        detail = p.detail ?? p.title;
      } else if ((err as { statusCode?: number }).statusCode && (err as { statusCode: number }).statusCode < 500) {
        status = (err as { statusCode: number }).statusCode;
        detail = (err as Error).message;
      } else req.log.error(err);
    }
    reply.status(status).type("application/scim+json")
      .send({ schemas: [SCHEMA_ERROR], status: String(status), ...(scimType ? { scimType } : {}), detail });
  });
  app.addHook("onRequest", auth);
  app.addHook("onSend", async (_req, reply, payload) => {
    if (String(reply.getHeader("content-type") ?? "").startsWith("application/json")) reply.type("application/scim+json");
    return payload;
  });

  const key = (req: FastifyRequest): ApiKeyPrincipal => {
    const k = req.apiKey!;
    if (!hasScope(k.scopes, SCIM_SCOPE)) throw new ScimError(403, undefined, `This key needs the ${SCIM_SCOPE} scope`);
    return k;
  };
  const base = (req: FastifyRequest) => `${req.protocol}://${req.hostname}/api/public/scim/v2`;
  const auditKey = (c: Tx, k: ApiKeyPrincipal, action: string, target: string, detail: Record<string, unknown> = {}) =>
    c.query("INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, NULL, $2, $3, $4)",
      [k.tenant_id, action, target, JSON.stringify({ api_key_id: k.key_id, ...detail })]);

  const settings = async (c: Tx): Promise<DirSettings> => {
    const r = await c.query<DirSettings>("SELECT manage_roles, role_map, default_roles FROM dir_settings");
    return r.rows[0] ?? { manage_roles: false, role_map: [], default_roles: ["agent"] };
  };

  const userOut = async (c: Tx, req: FastifyRequest, u: UserRow) => {
    const g = await c.query<{ id: string; display_name: string }>(
      "SELECT g.id, g.display_name FROM dir_group_members m JOIN dir_groups g ON g.id = m.group_id WHERE m.user_id = $1 ORDER BY g.display_name", [u.id]);
    return {
      schemas: [SCHEMA_USER], id: u.id, ...(u.external_id ? { externalId: u.external_id } : {}),
      userName: u.user_name ?? u.email, displayName: u.display_name,
      name: { ...(u.first_name ? { givenName: u.first_name } : {}), ...(u.last_name ? { familyName: u.last_name } : {}), formatted: u.display_name },
      emails: [{ value: u.email, type: "work", primary: true }], active: !u.disabled,
      groups: g.rows.map((x) => ({ value: x.id, display: x.display_name, $ref: `${base(req)}/Groups/${x.id}` })),
      meta: { resourceType: "User", created: u.created_at.toISOString(), lastModified: u.updated_at.toISOString(), location: `${base(req)}/Users/${u.id}` },
    };
  };
  const groupOut = async (c: Tx, req: FastifyRequest, g: GroupRow, members = true) => {
    const m = members ? (await c.query<{ id: string; display_name: string }>(
      "SELECT w.id, w.display_name FROM dir_group_members m JOIN web_users w ON w.id = m.user_id WHERE m.group_id = $1 ORDER BY w.display_name", [g.id])).rows : null;
    return {
      schemas: [SCHEMA_GROUP], id: g.id, displayName: g.display_name, ...(g.external_id ? { externalId: g.external_id } : {}),
      ...(m ? { members: m.map((x) => ({ value: x.id, display: x.display_name, $ref: `${base(req)}/Users/${x.id}` })) } : {}),
      meta: { resourceType: "Group", created: g.created_at.toISOString(), lastModified: g.updated_at.toISOString(), location: `${base(req)}/Groups/${g.id}` },
    };
  };

  /** A person the directory may see: managed, or (to be matched and taken over) any enabled person of the company. */
  const findUser = async (c: Tx, id: string): Promise<UserRow> => {
    if (!isUuid(id)) throw new ScimError(404, undefined, "No such user");
    const r = await c.query<UserRow>(`${USER_SELECT} WHERE w.id = $1 AND (d.user_id IS NOT NULL OR NOT w.disabled)`, [id]);
    if (!r.rows[0]) throw new ScimError(404, undefined, "No such user");
    return r.rows[0];
  };

  const syncRoles = (c: Tx, k: ApiKeyPrincipal, userIds: string[]) =>
    syncDirectoryRoles(c, userIds, (action, target, detail) => auditKey(c, k, action, target, detail));

  /** Writes the directory's view of a person (create or change); returns the person's id. */
  const applyUser = async (c: Tx, k: ApiKeyPrincipal, cur: UserRow | null, u: UserIn, full: boolean): Promise<string> => {
    const userName = u.userName?.trim();
    const emailIn = (u.email && EMAIL_RE.test(u.email.trim()) ? u.email : userName && EMAIL_RE.test(userName) ? userName : undefined)?.trim().toLowerCase();
    if (!cur && !emailIn) throw invalidValue("userName or a work e-mail must be an e-mail address");
    if (userName !== undefined && (userName.length < 1 || userName.length > 254)) throw invalidValue("userName: 1 to 254 characters");
    if (u.externalId && u.externalId.length > 200) throw invalidValue("externalId: at most 200 characters");
    const clip = (s: string | undefined, n: number) => (s?.trim() ? s.trim().slice(0, n) : undefined);
    const given = clip(u.givenName, 60);
    const family = clip(u.familyName, 60);
    const display = clip(u.displayName, 120) ?? clip(u.formatted, 120) ?? (given || family ? clip([given, family].filter(Boolean).join(" "), 120) : undefined);

    if (!cur) {
      const s = await settings(c);
      const roles = TENANT_ROLES.filter((r) => s.default_roles.includes(r));
      const hash = await hashPassword(randomBytes(32).toString("base64url")); // signs in through single sign-on
      const ins = await c.query<{ id: string }>(
        `INSERT INTO web_users (tenant_id, email, display_name, first_name, last_name, password_hash, roles, disabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [k.tenant_id, emailIn, display ?? emailIn!.split("@")[0]!.slice(0, 120), given ?? null, family ?? null, hash, roles.length ? roles : ["agent"], u.active === false]);
      const id = ins.rows[0]!.id;
      await c.query("INSERT INTO dir_users (user_id, tenant_id, external_id, user_name) VALUES ($1, $2, $3, $4)", [id, k.tenant_id, u.externalId ?? null, userName]);
      await auditKey(c, k, "directory.user_created", `user:${id}`, { email: emailIn, active: u.active !== false });
      return id;
    }

    const id = cur.id;
    const changed: string[] = [];
    if (!cur.managed) {
      await c.query("INSERT INTO dir_users (user_id, tenant_id, external_id, user_name) VALUES ($1, $2, $3, $4)",
        [id, k.tenant_id, u.externalId ?? null, userName ?? cur.email]);
      await auditKey(c, k, "directory.user_taken_over", `user:${id}`, { email: cur.email });
    } else if (userName !== undefined || u.externalId !== undefined) {
      await c.query("UPDATE dir_users SET user_name = coalesce($2, user_name), external_id = CASE WHEN $3 THEN $4 ELSE external_id END, updated_at = now() WHERE user_id = $1",
        [id, userName ?? null, u.externalId !== undefined, u.externalId ?? null]);
    }
    const sets: string[] = [];
    const args: unknown[] = [id];
    const put = (col: string, v: unknown, label: string) => { args.push(v); sets.push(`${col} = $${args.length}`); changed.push(label); };
    if (emailIn && emailIn !== cur.email) put("email", emailIn, "email");
    if (display && display !== cur.display_name) put("display_name", display, "name");
    if ((given !== undefined || full) && (given ?? null) !== cur.first_name) put("first_name", given ?? null, "first name");
    if ((family !== undefined || full) && (family ?? null) !== cur.last_name) put("last_name", family ?? null, "last name");
    const active = u.active ?? (full ? true : undefined);
    if (active !== undefined && active === cur.disabled) {
      if (!active && cur.roles.includes("tenant_admin") && (await lastAdmin(c, id))) {
        throw new ScimError(409, undefined, "This is the company's last administrator: the directory cannot disable them");
      }
      put("disabled", !active, active ? "enabled" : "disabled");
      if (!active) sets.push("session_epoch = session_epoch + 1"); // signs them out everywhere
    }
    if (sets.length) {
      await c.query(`UPDATE web_users SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, args);
      const action = changed.includes("disabled") ? "directory.user_disabled" : changed.includes("enabled") ? "directory.user_enabled" : "directory.user_updated";
      await auditKey(c, k, action, `user:${id}`, { changed });
    }
    return id;
  };

  // ---- discovery ---------------------------------------------------------------------------------------------
  app.get("/ServiceProviderConfig", async (req) => {
    key(req);
    return {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_COUNT }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
      authenticationSchemes: [{ type: "oauthbearertoken", name: "API key", description: `A ZenConnect API key with the ${SCIM_SCOPE} scope`, primary: true }],
    };
  });
  app.get("/ResourceTypes", async (req) => {
    key(req);
    const rt = (name: string, schema: string) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: name, name, endpoint: `/${name}s`, schema });
    return list([rt("User", SCHEMA_USER), rt("Group", SCHEMA_GROUP)], 2, 1);
  });
  app.get("/Schemas", async (req) => {
    key(req);
    const attr = (name: string, type = "string", extra: Record<string, unknown> = {}) => ({ name, type, multiValued: false, required: false, mutability: "readWrite", returned: "default", ...extra });
    return list([
      { id: SCHEMA_USER, name: "User", attributes: [attr("userName", "string", { required: true, uniqueness: "server" }), attr("displayName"), attr("externalId"), attr("active", "boolean"),
        attr("name", "complex"), attr("emails", "complex", { multiValued: true })] },
      { id: SCHEMA_GROUP, name: "Group", attributes: [attr("displayName", "string", { required: true }), attr("externalId"), attr("members", "complex", { multiValued: true })] },
    ], 2, 1);
  });

  // ---- users ---------------------------------------------------------------------------------------------------
  type Q = { Querystring: Record<string, string | undefined>; Params: { id: string } };

  app.get<Q>("/Users", async (req) => {
    const k = key(req);
    const f = parseFilter(req.query.filter, ["userName", "externalId", "emails.value", "id"]);
    const { start, count } = paging(req.query);
    return ctx.db.tenant(k.tenant_id, async (c) => {
      let where = "d.user_id IS NOT NULL";
      const args: unknown[] = [];
      if (f) {
        args.push(f.attr === "id" ? (isUuid(f.value) ? f.value : "00000000-0000-0000-0000-000000000000") : f.value);
        where = f.attr === "externalId" ? "d.external_id = $1"
          : f.attr === "id" ? "w.id = $1 AND (d.user_id IS NOT NULL OR NOT w.disabled)"
          // userName / e-mail: the directory's name for them, or (to match people who already exist) their e-mail.
          : "(lower(d.user_name) = lower($1) OR (w.email = lower($1) AND (d.user_id IS NOT NULL OR NOT w.disabled)))";
      }
      const total = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM web_users w LEFT JOIN dir_users d ON d.user_id = w.id WHERE ${where}`, args)).rows[0]!.n;
      const rows = count === 0 ? [] : (await c.query<UserRow>(`${USER_SELECT} WHERE ${where} ORDER BY w.created_at, w.id OFFSET ${start - 1} LIMIT ${count}`, args)).rows;
      const items = [];
      for (const u of rows) items.push(await userOut(c, req, u));
      return list(items, total, start);
    });
  });

  app.get<Q>("/Users/:id", async (req) => {
    const k = key(req);
    return ctx.db.tenant(k.tenant_id, async (c) => userOut(c, req, await findUser(c, req.params.id)));
  });

  app.post<Q>("/Users", async (req, reply) => {
    const k = key(req);
    const u = userFromBody(req.body);
    const out = await ctx.db.tenant(k.tenant_id, async (c) => {
      const email = (u.email && EMAIL_RE.test(u.email) ? u.email : u.userName!).trim().toLowerCase();
      const existing = (await c.query<UserRow>(`${USER_SELECT} WHERE w.email = $1 OR lower(d.user_name) = lower($2)`, [email, u.userName!.trim()])).rows[0];
      if (existing?.managed) throw new ScimError(409, "uniqueness", "The directory already manages a person with this userName or e-mail");
      const id = await applyUser(c, k, existing ?? null, u, true);
      return userOut(c, req, await findUser(c, id));
    });
    return reply.code(201).header("Location", out.meta.location).send(out);
  });

  app.put<Q>("/Users/:id", async (req) => {
    const k = key(req);
    const u = userFromBody(req.body);
    return ctx.db.tenant(k.tenant_id, async (c) => {
      const id = await applyUser(c, k, await findUser(c, req.params.id), u, true);
      return userOut(c, req, await findUser(c, id));
    });
  });

  app.patch<Q>("/Users/:id", async (req) => {
    const k = key(req);
    const u = userPatch(req.body);
    return ctx.db.tenant(k.tenant_id, async (c) => {
      const id = await applyUser(c, k, await findUser(c, req.params.id), u, false);
      return userOut(c, req, await findUser(c, id));
    });
  });

  app.delete<Q>("/Users/:id", async (req, reply) => {
    const k = key(req);
    await ctx.db.tenant(k.tenant_id, async (c) => {
      const cur = await findUser(c, req.params.id);
      if (!cur.managed) throw new ScimError(404, undefined, "No such user");
      if (!cur.disabled && cur.roles.includes("tenant_admin") && (await lastAdmin(c, cur.id))) {
        throw new ScimError(409, undefined, "This is the company's last administrator: the directory cannot remove them");
      }
      await c.query("UPDATE web_users SET disabled = true, session_epoch = session_epoch + 1, updated_at = now() WHERE id = $1", [cur.id]);
      await c.query("DELETE FROM dir_group_members WHERE user_id = $1", [cur.id]);
      await c.query("DELETE FROM dir_users WHERE user_id = $1", [cur.id]);
      await auditKey(c, k, "directory.user_removed", `user:${cur.id}`, { email: cur.email });
    });
    return reply.code(204).send();
  });

  // ---- groups --------------------------------------------------------------------------------------------------
  const findGroup = async (c: Tx, id: string): Promise<GroupRow> => {
    const r = isUuid(id) ? await c.query<GroupRow>("SELECT id, display_name, external_id, created_at, updated_at FROM dir_groups WHERE id = $1", [id]) : null;
    if (!r?.rows[0]) throw new ScimError(404, undefined, "No such group");
    return r.rows[0];
  };
  const memberIds = (v: unknown): string[] => {
    const arr = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
    return arr.map((m) => (typeof m === "string" ? m : str((m as { value?: unknown })?.value) ?? ""));
  };
  /** Sets (or adds to, or removes from) a group's members; returns the people whose groups changed. */
  const setMembers = async (c: Tx, k: ApiKeyPrincipal, gid: string, ids: string[], mode: "set" | "add" | "remove"): Promise<string[]> => {
    if (ids.length > 1000) throw new ScimError(400, "tooMany", "At most 1000 members in one request");
    const bad = ids.filter((x) => !isUuid(x));
    if (bad.length) throw invalidValue("members: unknown user id");
    const known = ids.length ? (await c.query<{ id: string }>("SELECT id FROM web_users WHERE id = ANY($1::uuid[])", [ids])).rows.map((r) => r.id) : [];
    if (mode !== "remove" && known.length !== new Set(ids).size) throw invalidValue("members: unknown user id");
    const before = (await c.query<{ user_id: string }>("SELECT user_id FROM dir_group_members WHERE group_id = $1", [gid])).rows.map((r) => r.user_id);
    if (mode === "set") await c.query("DELETE FROM dir_group_members WHERE group_id = $1 AND NOT (user_id = ANY($2::uuid[]))", [gid, known]);
    if (mode === "remove") await c.query("DELETE FROM dir_group_members WHERE group_id = $1 AND user_id = ANY($2::uuid[])", [gid, known]);
    else for (const u of known) {
      await c.query("INSERT INTO dir_group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [k.tenant_id, gid, u]);
    }
    const after = (await c.query<{ user_id: string }>("SELECT user_id FROM dir_group_members WHERE group_id = $1", [gid])).rows.map((r) => r.user_id);
    const b = new Set(before);
    const a = new Set(after);
    return [...before.filter((x) => !a.has(x)), ...after.filter((x) => !b.has(x))];
  };

  app.get<Q>("/Groups", async (req) => {
    const k = key(req);
    const f = parseFilter(req.query.filter, ["displayName", "externalId", "id"]);
    const { start, count } = paging(req.query);
    const members = !/(^|,)\s*members\s*(,|$)/i.test(req.query.excludedAttributes ?? "");
    return ctx.db.tenant(k.tenant_id, async (c) => {
      const where = !f ? "true" : f.attr === "displayName" ? "lower(display_name) = lower($1)" : f.attr === "externalId" ? "external_id = $1" : "id::text = $1";
      const args = f ? [f.value] : [];
      const total = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM dir_groups WHERE ${where}`, args)).rows[0]!.n;
      const rows = count === 0 ? [] : (await c.query<GroupRow>(
        `SELECT id, display_name, external_id, created_at, updated_at FROM dir_groups WHERE ${where} ORDER BY created_at, id OFFSET ${start - 1} LIMIT ${count}`, args)).rows;
      const items = [];
      for (const g of rows) items.push(await groupOut(c, req, g, members));
      return list(items, total, start);
    });
  });

  app.get<Q>("/Groups/:id", async (req) => {
    const k = key(req);
    return ctx.db.tenant(k.tenant_id, async (c) => groupOut(c, req, await findGroup(c, req.params.id)));
  });

  const groupBody = (b: unknown) => {
    const o = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
    const name = str(o.displayName)?.trim();
    if (!name || name.length > 256) throw invalidValue("displayName: 1 to 256 characters");
    const ext = str(o.externalId);
    if (ext && ext.length > 200) throw invalidValue("externalId: at most 200 characters");
    return { name, ext: ext ?? null, members: memberIds(o.members) };
  };

  app.post<Q>("/Groups", async (req, reply) => {
    const k = key(req);
    const b = groupBody(req.body);
    const out = await ctx.db.tenant(k.tenant_id, async (c) => {
      if ((await c.query("SELECT 1 FROM dir_groups WHERE lower(display_name) = lower($1)", [b.name])).rowCount) {
        throw new ScimError(409, "uniqueness", "A group with this displayName already exists");
      }
      const g = (await c.query<GroupRow>(
        "INSERT INTO dir_groups (tenant_id, display_name, external_id) VALUES ($1, $2, $3) RETURNING id, display_name, external_id, created_at, updated_at",
        [k.tenant_id, b.name, b.ext])).rows[0]!;
      const touched = await setMembers(c, k, g.id, b.members, "set");
      await auditKey(c, k, "directory.group_created", `directory_group:${g.id}`, { name: b.name, members: b.members.length });
      await syncRoles(c, k, touched);
      return groupOut(c, req, g);
    });
    return reply.code(201).header("Location", out.meta.location).send(out);
  });

  app.put<Q>("/Groups/:id", async (req) => {
    const k = key(req);
    const b = groupBody(req.body);
    return ctx.db.tenant(k.tenant_id, async (c) => {
      const g = await findGroup(c, req.params.id);
      await c.query("UPDATE dir_groups SET display_name = $2, external_id = $3, updated_at = now() WHERE id = $1", [g.id, b.name, b.ext]);
      const touched = await setMembers(c, k, g.id, b.members, "set");
      await auditKey(c, k, "directory.group_updated", `directory_group:${g.id}`, { name: b.name, members_changed: touched.length });
      // A renamed group may now match (or no longer match) a role rule: every member's roles are worked out again.
      const all = (await c.query<{ user_id: string }>("SELECT user_id FROM dir_group_members WHERE group_id = $1", [g.id])).rows.map((r) => r.user_id);
      await syncRoles(c, k, [...touched, ...all]);
      return groupOut(c, req, await findGroup(c, g.id));
    });
  });

  app.patch<Q>("/Groups/:id", async (req, reply) => {
    const k = key(req);
    const ops = patchOps(req.body);
    await ctx.db.tenant(k.tenant_id, async (c) => {
      const g = await findGroup(c, req.params.id);
      const touched: string[] = [];
      let renamed = false;
      for (const op of ops) {
        const path = op.path?.toLowerCase() ?? "";
        const one = /^members\[value eq "([^"]+)"\]$/i.exec(op.path ?? "");
        if (one) touched.push(...(await setMembers(c, k, g.id, [one[1]!], op.op === "remove" ? "remove" : "add")));
        else if (path === "members") {
          touched.push(...(await setMembers(c, k, g.id, memberIds(op.value), op.op === "remove" ? "remove" : op.op === "add" ? "add" : "set")));
        } else if (path === "displayname" || path === "externalid" || (!path && op.value && typeof op.value === "object")) {
          const v = (path ? { [path === "displayname" ? "displayName" : "externalId"]: op.value } : op.value) as Record<string, unknown>;
          const name = str(v.displayName)?.trim();
          if (name !== undefined) {
            if (!name || name.length > 256) throw invalidValue("displayName: 1 to 256 characters");
            await c.query("UPDATE dir_groups SET display_name = $2, updated_at = now() WHERE id = $1", [g.id, name]);
            renamed = true;
          }
          if (v.externalId !== undefined) await c.query("UPDATE dir_groups SET external_id = $2, updated_at = now() WHERE id = $1", [g.id, op.op === "remove" ? null : str(v.externalId) ?? null]);
          if (v.members !== undefined) touched.push(...(await setMembers(c, k, g.id, memberIds(v.members), op.op === "add" ? "add" : "set")));
        }
      }
      await c.query("UPDATE dir_groups SET updated_at = now() WHERE id = $1", [g.id]);
      await auditKey(c, k, "directory.group_updated", `directory_group:${g.id}`, { members_changed: touched.length, renamed });
      const all = renamed ? (await c.query<{ user_id: string }>("SELECT user_id FROM dir_group_members WHERE group_id = $1", [g.id])).rows.map((r) => r.user_id) : [];
      await syncRoles(c, k, [...touched, ...all]);
    });
    // Entra ID and Okta accept 204 for a group PATCH (members lists can be large).
    return reply.code(204).send();
  });

  app.delete<Q>("/Groups/:id", async (req, reply) => {
    const k = key(req);
    await ctx.db.tenant(k.tenant_id, async (c) => {
      const g = await findGroup(c, req.params.id);
      const members = (await c.query<{ user_id: string }>("SELECT user_id FROM dir_group_members WHERE group_id = $1", [g.id])).rows.map((r) => r.user_id);
      await c.query("DELETE FROM dir_groups WHERE id = $1", [g.id]);
      await auditKey(c, k, "directory.group_deleted", `directory_group:${g.id}`, { name: g.display_name, members: members.length });
      await syncRoles(c, k, members);
    });
    return reply.code(204).send();
  });
}

/** For the settings route and tests: the roles a set of groups gives under the company's rules. */
export function rolesForGroups(s: DirSettings, groups: Array<{ display_name: string; external_id: string | null }>): Role[] {
  const names = new Set(groups.map((x) => x.display_name.toLowerCase()));
  const ids = new Set(groups.flatMap((x) => (x.external_id ? [x.external_id] : [])));
  const roles = new Set<Role>();
  for (const rule of s.role_map) if (names.has(rule.group.toLowerCase()) || ids.has(rule.group)) for (const r of rule.roles) roles.add(r);
  const out = roles.size ? [...roles] : s.default_roles;
  return TENANT_ROLES.filter((r) => out.includes(r));
}

/** Whether taking tenant_admin from (or disabling) this person would leave the company without an administrator. */
async function lastAdmin(c: Tx, userId: string): Promise<boolean> {
  const r = await c.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM web_users WHERE 'tenant_admin' = ANY (roles) AND NOT disabled AND id <> $1", [userId]);
  return r.rows[0]!.n === 0;
}

/**
 * Gives managed people the roles their groups give under the company's rules (nothing when the rules are off),
 * keeping the company's last enabled administrator. `userIds` "all": every person the directory manages.
 */
export async function syncDirectoryRoles(c: Tx, userIds: string[] | "all",
  log: (action: string, target: string, detail: Record<string, unknown>) => Promise<unknown>): Promise<number> {
  const s = (await c.query<DirSettings>("SELECT manage_roles, role_map, default_roles FROM dir_settings")).rows[0];
  if (!s?.manage_roles) return 0;
  const ids = userIds === "all" ? (await c.query<{ user_id: string }>("SELECT user_id FROM dir_users ORDER BY created_at")).rows.map((r) => r.user_id) : [...new Set(userIds)];
  let changed = 0;
  for (const id of ids) {
    const u = (await c.query<{ roles: Role[]; managed: boolean }>(
      "SELECT w.roles, EXISTS (SELECT 1 FROM dir_users d WHERE d.user_id = w.id) AS managed FROM web_users w WHERE w.id = $1", [id])).rows[0];
    if (!u?.managed) continue;
    const g = await c.query<{ display_name: string; external_id: string | null }>(
      "SELECT g.display_name, g.external_id FROM dir_group_members m JOIN dir_groups g ON g.id = m.group_id WHERE m.user_id = $1", [id]);
    const want = rolesForGroups(s, g.rows);
    if ([...want].sort().join() === [...u.roles].sort().join()) continue;
    if (u.roles.includes("tenant_admin") && !want.includes("tenant_admin") && (await lastAdmin(c, id))) {
      await log("directory.roles_kept", `user:${id}`, { reason: "last_administrator", wanted: want });
      continue;
    }
    await c.query("UPDATE web_users SET roles = $2, updated_at = now() WHERE id = $1", [id, want]);
    await log("directory.roles_changed", `user:${id}`, { from: u.roles, to: want });
    changed++;
  }
  return changed;
}
