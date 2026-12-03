import type { FastifyInstance } from "fastify";
import { isIP } from "node:net";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, notFound, Problem, type FieldError } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

// SIP trunks (carrier connections) and DID numbers, ADR 0014. Rows are written here under RLS as
// zen_app; the trunk password only goes in through set_trunk_secret() and never comes back out.

type P = { Params: { tid: string; id: string } };

const E164 = /^\+[1-9][0-9]{6,14}$/;
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export const CODECS = ["PCMA", "PCMU", "G722", "G729", "OPUS"] as const;

/** An IPv4 or IPv6 network in CIDR form, or a bare address (= one host). */
export function cidrError(v: string): string | null {
  const [addr = "", bits, ...rest] = v.split("/");
  if (rest.length) return "Use an address or a network like 203.0.113.0/24";
  const fam = isIP(addr);
  if (!fam) return `${v} is not an IP address`;
  if (bits === undefined) return null;
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > (fam === 4 ? 32 : 128)) return `${v} has an invalid prefix length`;
  if (fam === 4) {
    const n = addr.split(".").reduce((a, o) => a * 256 + Number(o), 0);
    const hostBits = 32 - Number(bits);
    if (hostBits > 0 && n % 2 ** hostBits !== 0) return `${v} has host bits set; use the network address`;
  }
  return null;
}

const cidrs = z.array(z.string().trim().min(1)).max(50).superRefine((list, ctx) => {
  list.forEach((v, i) => {
    const m = cidrError(v);
    if (m) ctx.addIssue({ code: "custom", message: m, path: [i] });
  });
});

const TrunkFields = {
  name: z.string().trim().min(1, "Required").max(120),
  host: z.string().trim().regex(HOST, "A host name or IPv4 address, without sip: or a port"),
  port: z.number().int().min(1).max(65535),
  transport: z.enum(["udp", "tcp", "tls"]),
  auth_mode: z.enum(["register", "ip"]),
  username: z.string().trim().min(1).max(128).nullable(),
  register: z.boolean(),
  inbound_cidrs: cidrs,
  codecs: z.array(z.enum(CODECS)).min(1, "Pick at least one codec").max(6),
  caller_id_mode: z.enum(["extension", "trunk_number", "passthrough"]),
  caller_id_number: z.string().trim().regex(E164, "Use E.164, like +97142345678").nullable(),
  is_default_outbound: z.boolean(),
  outbound_prefix: z.string().trim().regex(/^[0-9]{1,4}$/, "1 to 4 digits").nullable(),
  max_channels: z.number().int().min(1).max(10000).nullable(),
  enabled: z.boolean(),
  // Write-only. A string sets it, null or "" clears it, absent leaves it as it is.
  password: z.string().max(256).nullable(),
};
const NewTrunk = z.object({
  ...TrunkFields,
  port: TrunkFields.port.default(5060),
  transport: TrunkFields.transport.default("udp"),
  auth_mode: TrunkFields.auth_mode.default("register"),
  username: TrunkFields.username.optional(),
  register: TrunkFields.register.default(true),
  inbound_cidrs: TrunkFields.inbound_cidrs.default([]),
  codecs: TrunkFields.codecs.default(["PCMA", "PCMU"]),
  caller_id_mode: TrunkFields.caller_id_mode.default("trunk_number"),
  caller_id_number: TrunkFields.caller_id_number.optional(),
  is_default_outbound: TrunkFields.is_default_outbound.default(false),
  outbound_prefix: TrunkFields.outbound_prefix.optional(),
  max_channels: TrunkFields.max_channels.optional(),
  enabled: TrunkFields.enabled.default(true),
  password: TrunkFields.password.optional(),
});
const EditTrunk = z.object(TrunkFields).partial();

const DidFields = {
  e164: z.string().trim().regex(E164, "Use E.164, like +97142345678"),
  trunk_id: z.string().refine(isUuid, "Unknown trunk").nullable(),
  target_type: z.enum(["extension", "queue", "ivr", "voicemail"]),
  target_value: z.string().trim().min(1, "Required").max(64),
  description: z.string().trim().max(200).nullable(),
  enabled: z.boolean(),
};
const NewDid = z.object({
  ...DidFields,
  trunk_id: DidFields.trunk_id.optional(),
  description: DidFields.description.optional(),
  enabled: DidFields.enabled.default(true),
});
const EditDid = z.object(DidFields).partial();

const TRUNK_COLS = [
  "name", "host", "port", "transport", "auth_mode", "username", "register", "inbound_cidrs", "codecs",
  "caller_id_mode", "caller_id_number", "is_default_outbound", "outbound_prefix", "max_channels", "enabled",
] as const;
const DID_COLS = ["e164", "trunk_id", "target_type", "target_value", "description", "enabled"] as const;

const TRUNK_SELECT = `
  SELECT t.id, t.name, t.host, t.port, t.transport, t.auth_mode, t.username, t.register,
         t.inbound_cidrs::text[] AS inbound_cidrs, t.codecs, t.caller_id_mode, t.caller_id_number,
         t.is_default_outbound, t.outbound_prefix, t.max_channels, t.enabled, t.created_at, t.updated_at,
         (t.id IN (SELECT * FROM sip_trunks_with_secret())) AS has_password,
         CASE WHEN s.trunk_id IS NULL THEN NULL
              ELSE json_build_object('state', s.state, 'last_error', s.last_error, 'updated_at', s.updated_at) END AS status,
         (SELECT count(*)::int FROM did_numbers d WHERE d.trunk_id = t.id) AS did_count
    FROM sip_trunks t LEFT JOIN sip_trunk_status s ON s.trunk_id = t.id`;

const DID_SELECT = `
  SELECT d.id, d.e164, d.trunk_id, t.name AS trunk_name, d.target_type, d.target_value, d.description,
         d.enabled, d.created_at, d.updated_at
    FROM did_numbers d LEFT JOIN sip_trunks t ON t.id = d.trunk_id`;

/** Database rule violations on these tables, as field errors the forms can show. */
const CONSTRAINT_FIELDS: Record<string, FieldError> = {
  sip_trunks_username_required: { field: "username", message: "Enter the username the carrier gave you" },
  sip_trunks_inbound_cidrs_required: { field: "inbound_cidrs", message: "Add at least one carrier address; calls from any other address are refused" },
  sip_trunks_ip_not_registered: { field: "register", message: "IP-authenticated trunks don't register" },
  sip_trunks_caller_id_number_required: { field: "caller_id_number", message: "Enter the number to send as caller ID" },
  sip_trunks_tenant_id_name_key: { field: "name", message: "Another trunk already has this name" },
  sip_trunks_tenant_id_outbound_prefix_key: { field: "outbound_prefix", message: "Another trunk already uses this prefix" },
  sip_trunks_default_outbound_key: { field: "is_default_outbound", message: "Another trunk is already the default" },
  did_numbers_e164_key: { field: "e164", message: "This number is already in use on this system" },
};

export function trunkProblem(e: unknown): Problem | null {
  const err = e as { code?: string; constraint?: string };
  const f = err?.constraint ? CONSTRAINT_FIELDS[err.constraint] : undefined;
  if (f) {
    return err.code === "23505"
      ? new Problem(409, `${f.field}_in_use`, "Conflict", f.message, [f])
      : badRequest(f.message, [f]);
  }
  if (err?.code === "22P02") return badRequest("Check the carrier addresses", [{ field: "inbound_cidrs", message: "Use network addresses, like 203.0.113.0/24" }]);
  return null;
}

type TrunkShape = { auth_mode: string; username?: string | null; register: boolean; inbound_cidrs: string[]; caller_id_mode: string; caller_id_number?: string | null };

/** The table's cross-field rules, all at once (the database reports only the first it hits). */
export function trunkRuleErrors(t: TrunkShape): FieldError[] {
  const out: FieldError[] = [];
  const add = (c: string) => out.push(CONSTRAINT_FIELDS[c]!);
  if (t.auth_mode === "register" && !t.username) add("sip_trunks_username_required");
  if (t.auth_mode === "ip" && t.register) add("sip_trunks_ip_not_registered");
  if (t.auth_mode === "ip" && !t.inbound_cidrs.length) add("sip_trunks_inbound_cidrs_required");
  if (t.caller_id_mode === "trunk_number" && !t.caller_id_number) add("sip_trunks_caller_id_number_required");
  return out;
}

function checkTrunkRules(t: TrunkShape) {
  const errors = trunkRuleErrors(t);
  if (errors.length) throw badRequest("Check the highlighted fields", errors);
}

async function mapped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw trunkProblem(e) ?? e;
  }
}

/** Checks that a DID's target exists where the console can tell (extensions and mailboxes). */
async function checkTarget(c: Tx, type: string, value: string) {
  if (type === "extension" || type === "voicemail") {
    const r = await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [value]);
    if (!r.rowCount) throw badRequest(`There is no extension ${value}`, [{ field: "target_value", message: `There is no extension ${value}` }]);
  } else if (type === "queue" && !/^[0-9]{2,6}$/.test(value)) {
    throw badRequest("Use the queue number", [{ field: "target_value", message: "Use the queue number, like 8001" }]);
  }
}

async function setPassword(c: Tx, trunkId: string, password: string | null, actor: string) {
  await c.query("SELECT set_trunk_secret($1, $2, $3)", [trunkId, password ?? null, actor]);
}

function assignments(b: Record<string, unknown>, cols: readonly string[], first = 2) {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const k of cols) {
    if (b[k] === undefined) continue;
    vals.push(b[k]);
    sets.push(`${k} = $${first + vals.length - 1}`);
  }
  return { sets, vals };
}

export async function trunkRoutes(api: FastifyInstance, ctx: Ctx) {
  const publish = async (tid: string, event: string, data: Record<string, unknown>) => {
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event, subject: `${event.split(".")[0]}/${data.trunk_id ?? data.did_id}`, data });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };
  const oneTrunk = async (c: Tx, id: string) => {
    const r = await c.query(`${TRUNK_SELECT} WHERE t.id = $1`, [id]);
    if (!r.rows[0]) throw notFound("Trunk");
    return r.rows[0];
  };
  const oneDid = async (c: Tx, id: string) => {
    const r = await c.query(`${DID_SELECT} WHERE d.id = $1`, [id]);
    if (!r.rows[0]) throw notFound("Number");
    return r.rows[0];
  };
  const clearOtherDefault = (c: Tx, id: string | null) =>
    c.query("UPDATE sip_trunks SET is_default_outbound = false, updated_at = now() WHERE is_default_outbound AND id IS DISTINCT FROM $1", [id]);

  // ---- Trunks ------------------------------------------------------------------------------

  api.get<P>("/tenants/:tid/trunks", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const r = await ctx.db.tenant(tid, (c) => c.query(`${TRUNK_SELECT} ORDER BY t.is_default_outbound DESC, t.name`));
    return { items: r.rows, next_cursor: null };
  });

  api.get<P>("/tenants/:tid/trunks/:id", async (req) => {
    const { tid, id } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    if (!isUuid(id)) throw notFound("Trunk");
    return ctx.db.tenant(tid, (c) => oneTrunk(c, id));
  });

  api.post<P>("/tenants/:tid/trunks", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(NewTrunk, req.body);
    if (b.auth_mode === "ip") b.register = false;
    checkTrunkRules(b);
    const row = await mapped(() => ctx.db.tenant(tid, async (c) => {
      if (b.is_default_outbound) await clearOtherDefault(c, null);
      const cols = TRUNK_COLS.filter((k) => b[k] !== undefined);
      const r = await c.query(
        `INSERT INTO sip_trunks (tenant_id, ${cols.join(", ")}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(", ")}) RETURNING id`,
        [tid, ...cols.map((k) => b[k])],
      );
      const id = r.rows[0].id as string;
      await audit(c, tid, principal.id, "pbx.trunk_created", `sip_trunk/${id}`, { name: b.name, host: b.host });
      if (b.password) await setPassword(c, id, b.password, principal.id);
      return oneTrunk(c, id);
    }));
    await publish(tid, "trunk.created", { trunk_id: row.id });
    reply.status(201);
    return row;
  });

  api.patch<P>("/tenants/:tid/trunks/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Trunk");
    const b = parse(EditTrunk, req.body);
    if (b.auth_mode === "ip") b.register = false;
    const row = await mapped(() => ctx.db.tenant(tid, async (c) => {
      const cur = await oneTrunk(c, id);
      checkTrunkRules({ ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) });
      if (b.is_default_outbound) await clearOtherDefault(c, id);
      const { sets, vals } = assignments(b, TRUNK_COLS);
      if (sets.length) {
        await c.query(`UPDATE sip_trunks SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, [id, ...vals]);
      }
      const changed = TRUNK_COLS.filter((k) => b[k] !== undefined);
      if (changed.length) await audit(c, tid, principal.id, "pbx.trunk_updated", `sip_trunk/${id}`, { fields: changed });
      if (b.password !== undefined) await setPassword(c, id, b.password, principal.id);
      return oneTrunk(c, id);
    }));
    await publish(tid, "trunk.updated", { trunk_id: id });
    return row;
  });

  api.delete<P>("/tenants/:tid/trunks/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Trunk");
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("DELETE FROM sip_trunks WHERE id = $1 RETURNING name", [id]);
      if (!r.rows[0]) throw notFound("Trunk");
      await audit(c, tid, principal.id, "pbx.trunk_deleted", `sip_trunk/${id}`, { name: r.rows[0].name });
    });
    await publish(tid, "trunk.deleted", { trunk_id: id });
    return reply.status(204).send();
  });

  // ---- DID numbers -------------------------------------------------------------------------

  api.get<P>("/tenants/:tid/dids", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    const r = await ctx.db.tenant(tid, (c) => c.query(`${DID_SELECT} ORDER BY d.e164`));
    return { items: r.rows, next_cursor: null };
  });

  api.post<P>("/tenants/:tid/dids", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(NewDid, req.body);
    const row = await mapped(() => ctx.db.tenant(tid, async (c) => {
      if (b.trunk_id) await oneTrunk(c, b.trunk_id).catch(() => { throw badRequest("Unknown trunk", [{ field: "trunk_id", message: "Unknown trunk" }]); });
      await checkTarget(c, b.target_type, b.target_value);
      const cols = DID_COLS.filter((k) => b[k] !== undefined);
      const r = await c.query(
        `INSERT INTO did_numbers (tenant_id, ${cols.join(", ")}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(", ")}) RETURNING id`,
        [tid, ...cols.map((k) => b[k])],
      );
      const id = r.rows[0].id as string;
      await audit(c, tid, principal.id, "pbx.did_created", `did/${b.e164}`, { target_type: b.target_type, target_value: b.target_value });
      return oneDid(c, id);
    }));
    await publish(tid, "did.created", { did_id: row.id, e164: row.e164 });
    reply.status(201);
    return row;
  });

  api.patch<P>("/tenants/:tid/dids/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Number");
    const b = parse(EditDid, req.body);
    const { before, row } = await mapped(() => ctx.db.tenant(tid, async (c) => {
      const before = await oneDid(c, id);
      if (b.trunk_id) await oneTrunk(c, b.trunk_id).catch(() => { throw badRequest("Unknown trunk", [{ field: "trunk_id", message: "Unknown trunk" }]); });
      if (b.target_type !== undefined || b.target_value !== undefined) {
        await checkTarget(c, b.target_type ?? before.target_type, b.target_value ?? before.target_value);
      }
      const { sets, vals } = assignments(b, DID_COLS);
      if (sets.length) await c.query(`UPDATE did_numbers SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, [id, ...vals]);
      await audit(c, tid, principal.id, "pbx.did_updated", `did/${b.e164 ?? before.e164}`, { fields: DID_COLS.filter((k) => b[k] !== undefined) });
      return { before, row: await oneDid(c, id) };
    }));
    // Ids only; the provisioner rereads the rows (ADR 0014 §3). previous_e164 helps a consumer keyed on the number.
    await publish(tid, "did.updated", { did_id: id, e164: row.e164, ...(before.e164 !== row.e164 ? { previous_e164: before.e164 } : {}) });
    return row;
  });

  api.delete<P>("/tenants/:tid/dids/:id", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Number");
    const e164 = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("DELETE FROM did_numbers WHERE id = $1 RETURNING e164", [id]);
      if (!r.rows[0]) throw notFound("Number");
      await audit(c, tid, principal.id, "pbx.did_deleted", `did/${r.rows[0].e164}`);
      return r.rows[0].e164 as string;
    });
    await publish(tid, "did.deleted", { did_id: id, e164 });
    return reply.status(204).send();
  });
}
