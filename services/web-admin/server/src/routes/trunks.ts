import type { FastifyInstance } from "fastify";
import { isIP } from "node:net";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { SEALED_PREFIX, sealTrunkSecret } from "../lib/at-rest.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, notFound, Problem, type FieldError } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";
import { PHONE_SIDE_LIMITS, TRUNK_TEMPLATES, templateById } from "../lib/trunk-templates.js";
import { DEFAULT_DIALING, defaultEmergencyNumbers, toE164, type Dialing } from "../lib/dialing.js";

// SIP trunks (carrier connections) and DID numbers, ADR 0014. Rows are written here under RLS as
// zen_app; the trunk password only goes in through set_trunk_secret() and never comes back out.

type P = { Params: { tid: string; id: string } };

// Numbers arrive as people type them (+971…, 00971…, 04…) and are stored in E.164 using the
// tenant's dialling settings (tenant_dialing, migration 020); see lib/dialing.ts.
const PhoneInput = z.string().trim().min(1, "Required").max(40);
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export const CODECS = ["PCMA", "PCMU", "G722", "G729", "OPUS"] as const;
export const KINDS = ["carrier", "pbx", "gateway", "sbc", "teams", "byoc"] as const;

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
  caller_id_number: PhoneInput.nullable(),
  // Name shown with the number where the carrier passes it on. No quotes or angle brackets (SIP).
  caller_id_name: z.string().trim().max(64).regex(/^[^"<>\\\r\n]*$/, "No quotes or angle brackets").nullable(),
  // Order this trunk is tried in when the default trunk can't place a call; null = not a fallback.
  failover_order: z.number().int().min(1).max(99).nullable(),
  is_default_outbound: z.boolean(),
  outbound_prefix: z.string().trim().regex(/^[0-9]{1,4}$/, "1 to 4 digits").nullable(),
  max_channels: z.number().int().min(1).max(10000).nullable(),
  enabled: z.boolean(),
  // Write-only. A string sets it, null or "" clears it, absent leaves it as it is.
  password: z.string().max(256).nullable(),
  // ---- 027: trunk model v2 ----
  kind: z.enum(KINDS),
  template_id: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).nullable(),
  auth_username: z.string().trim().min(1).max(128).nullable(),
  sip_domain: z.string().trim().regex(HOST, "A domain name, without sip:").nullable(),
  outbound_proxy: z.string().trim().regex(HOST, "A host name or IPv4 address, without sip: or a port").nullable(),
  outbound_proxy_port: z.number().int().min(1).max(65535).nullable(),
  register_expiry_s: z.number().int().min(60, "At least 60 seconds").max(86400),
  tls_verify: z.boolean(),
  srtp: z.enum(["off", "offer", "required"]),
  dtmf_mode: z.enum(["rfc2833", "info", "inband", "auto"]),
  t38: z.boolean(),
  allow_refer: z.boolean(),
  allow_replaces: z.boolean(),
  send_diversion: z.boolean(),
  identity_header: z.enum(["none", "pai", "rpid"]),
  privacy: z.boolean(),
  public_address: z.string().trim().regex(/^[A-Za-z0-9]([A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$/, "An IP address or host name").nullable(),
  allow_inbound: z.boolean(),
  allow_outbound: z.boolean(),
  max_inbound: z.number().int().min(1).max(10000).nullable(),
  max_outbound: z.number().int().min(1).max(10000).nullable(),
  max_cps: z.number().int().min(1).max(1000).nullable(),
  max_call_s: z.number().int().min(60, "At least 60 seconds").max(86400).nullable(),
  inbound_e164: z.boolean(),
};
/** Optional on create: the database default applies when absent. */
const V2_OPTIONAL = [
  "kind", "template_id", "auth_username", "sip_domain", "outbound_proxy", "outbound_proxy_port", "register_expiry_s", "tls_verify",
  "srtp", "dtmf_mode", "t38", "allow_refer", "allow_replaces", "send_diversion", "identity_header", "privacy", "public_address",
  "allow_inbound", "allow_outbound", "max_inbound", "max_outbound", "max_cps", "max_call_s", "inbound_e164",
] as const;
export const NewTrunk = z.object({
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
  caller_id_name: TrunkFields.caller_id_name.optional(),
  failover_order: TrunkFields.failover_order.optional(),
  is_default_outbound: TrunkFields.is_default_outbound.default(false),
  outbound_prefix: TrunkFields.outbound_prefix.optional(),
  max_channels: TrunkFields.max_channels.optional(),
  enabled: TrunkFields.enabled.default(true),
  password: TrunkFields.password.optional(),
  ...Object.fromEntries(V2_OPTIONAL.map((k) => [k, TrunkFields[k].optional()])) as { [K in (typeof V2_OPTIONAL)[number]]: z.ZodOptional<(typeof TrunkFields)[K]> },
});
export const EditTrunk = z.object(TrunkFields).partial();

const DidFields = {
  e164: PhoneInput,
  exact: z.boolean().optional(),
  trunk_id: z.string().refine(isUuid, "Unknown trunk").nullable(),
  target_type: z.enum(["extension", "queue", "ivr", "voicemail", "ring_group"]),
  target_value: z.string().trim().min(1, "Required").max(64),
  description: z.string().trim().max(200).nullable(),
  enabled: z.boolean(),
  // This number is the extension's caller ID on outgoing calls (one per extension).
  use_as_caller_id: z.boolean(),
};
const NewDid = z.object({
  ...DidFields,
  trunk_id: DidFields.trunk_id.optional(),
  description: DidFields.description.optional(),
  enabled: DidFields.enabled.default(true),
  use_as_caller_id: DidFields.use_as_caller_id.default(false),
});
const EditDid = z.object(DidFields).partial();

const TRUNK_COLS = [
  "name", "host", "port", "transport", "auth_mode", "username", "register", "inbound_cidrs", "codecs",
  "caller_id_mode", "caller_id_number", "caller_id_name", "is_default_outbound", "outbound_prefix", "max_channels",
  "failover_order", "enabled", ...V2_OPTIONAL,
] as const;
const DID_COLS = ["e164", "trunk_id", "target_type", "target_value", "description", "enabled", "use_as_caller_id"] as const;

const TRUNK_SELECT = `
  SELECT t.id, t.name, t.host, t.port, t.transport, t.auth_mode, t.username, t.register,
         t.inbound_cidrs::text[] AS inbound_cidrs, t.codecs, t.caller_id_mode, t.caller_id_number,
         t.caller_id_name, t.failover_order, t.is_default_outbound, t.outbound_prefix, t.max_channels, t.enabled, t.created_at, t.updated_at,
         t.kind, t.template_id, t.auth_username, t.sip_domain, t.outbound_proxy, t.outbound_proxy_port, t.register_expiry_s,
         t.tls_verify, t.srtp, t.dtmf_mode, t.t38, t.allow_refer, t.allow_replaces, t.send_diversion, t.identity_header,
         t.privacy, t.public_address, t.allow_inbound, t.allow_outbound, t.max_inbound, t.max_outbound, t.max_cps, t.max_call_s,
         t.inbound_e164,
         (t.id IN (SELECT * FROM sip_trunks_with_secret())) AS has_password,
         CASE WHEN s.trunk_id IS NULL THEN NULL
              ELSE json_build_object('state', s.state, 'last_error', s.last_error, 'updated_at', s.updated_at) END AS status,
         (SELECT count(*)::int FROM did_numbers d WHERE d.trunk_id = t.id) AS did_count
    FROM sip_trunks t LEFT JOIN sip_trunk_status s ON s.trunk_id = t.id`;

const DID_SELECT = `
  SELECT d.id, d.e164, d.trunk_id, t.name AS trunk_name, d.target_type, d.target_value, d.description,
         d.enabled, d.use_as_caller_id, d.created_at, d.updated_at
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
  sip_trunks_srtp_needs_tls: { field: "srtp", message: "Requiring SRTP needs the TLS transport, so the keys are not sent in the clear" },
  did_numbers_public_uq: { field: "e164", message: "This number is already in use on this system" },
  did_numbers_exact_uq: { field: "e164", message: "These digits already exist on the selected trunk" },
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

type TrunkShape = {
  enabled?: boolean; auth_mode: string; username?: string | null; register: boolean; inbound_cidrs: string[]; caller_id_mode: string; caller_id_number?: string | null;
  srtp?: string; transport?: string; max_channels?: number | null; max_inbound?: number | null; max_outbound?: number | null;
  outbound_proxy?: string | null; outbound_proxy_port?: number | null;
};

/** The table's cross-field rules, all at once (the database reports only the first it hits). */
export function trunkRuleErrors(t: TrunkShape): FieldError[] {
  const out: FieldError[] = [];
  const add = (c: string) => out.push(CONSTRAINT_FIELDS[c]!);
  if (t.auth_mode === "register" && !t.username) add("sip_trunks_username_required");
  if (t.auth_mode === "ip" && t.register) add("sip_trunks_ip_not_registered");
  if (t.enabled !== false && t.auth_mode === "ip" && !t.inbound_cidrs.length) add("sip_trunks_inbound_cidrs_required");
  if (t.caller_id_mode === "trunk_number" && !t.caller_id_number) add("sip_trunks_caller_id_number_required");
  if (t.srtp === "required" && t.transport && t.transport !== "tls") add("sip_trunks_srtp_needs_tls");
  for (const k of ["max_inbound", "max_outbound"] as const) {
    const v = t[k];
    if (v != null && t.max_channels != null && v > t.max_channels) out.push({ field: k, message: `Can't be more than the ${t.max_channels} calls the trunk allows in total` });
  }
  if (t.outbound_proxy_port != null && !t.outbound_proxy) out.push({ field: "outbound_proxy", message: "Enter the proxy address, or clear its port" });
  return out;
}

function checkTrunkRules(t: TrunkShape & { template_id?: string | null }) {
  const errors = trunkRuleErrors(t);
  if (t.template_id && !templateById(t.template_id)) errors.push({ field: "template_id", message: "Unknown template" });
  if (errors.length) throw badRequest("Check the highlighted fields", errors);
}

async function mapped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw trunkProblem(e) ?? e;
  }
}

/** Checks that a DID's target exists: the phone system only routes to things that are there. */
async function checkTarget(c: Tx, type: string, value: string) {
  const fail = (m: string) => badRequest(m, [{ field: "target_value", message: m }]);
  if (type === "extension" || type === "voicemail") {
    const r = await c.query("SELECT 1 FROM sip_subscribers WHERE username = $1", [value]);
    if (!r.rowCount) throw fail(`There is no extension ${value}`);
  } else if (type === "ring_group") {
    const r = await c.query("SELECT 1 FROM ring_groups WHERE number = $1", [value]);
    if (!r.rowCount) throw fail("Choose an existing ring group");
  } else if (type === "queue") {
    // Queue numbers are 80xx (006 acd_queues.number); the dial plan routes only those.
    const r = await c.query("SELECT 1 FROM acd_queues WHERE number = $1", [value]);
    if (!r.rowCount) throw fail(/^80[0-9]{2}$/.test(value) ? `There is no queue ${value}` : "Choose one of your queues (numbers 8000 to 8099)");
  } else if (type === "ivr") {
    const r = isUuid(value) ? await c.query("SELECT 1 FROM ivr_flows WHERE id = $1", [value]) : { rowCount: 0 };
    if (!r.rowCount) throw fail("Choose one of your IVR flows");
  }
}

function exactNumber(input: string, trunk?: string | null, cid?: boolean) {
  if (!trunk || cid || !/^[0-9]{3,15}$/.test(input)) {
    throw badRequest("Exact digits require a specific trunk, 3 to 15 digits and caller ID off");
  }
  return input;
}

const DIALING_COLS = "country_code, national_prefix, international_prefix, emergency_numbers, emergency_trunk_id, emergency_caller_id, updated_at";

/** The tenant's dialling settings; defaults (no country) until an admin saves them. */
async function loadDialing(c: Tx): Promise<Dialing & { emergency_numbers: string[] | null; emergency_trunk_id: string | null; emergency_caller_id: string | null; updated_at: string | null }> {
  const r = await c.query(`SELECT ${DIALING_COLS} FROM tenant_dialing`);
  return r.rows[0] ?? { ...DEFAULT_DIALING, emergency_numbers: null, emergency_trunk_id: null, emergency_caller_id: null, updated_at: null };
}

/** A typed number in E.164, or a 400 on `field` saying what is wrong with it. */
function e164Of(input: string, d: Dialing, field: string): string {
  const r = toE164(input, d);
  if (!r.ok) throw badRequest(r.message, [{ field, message: r.message }]);
  return r.e164;
}

const DialingBody = z.object({
  country_code: z.string({ message: "Choose your country" }).trim().regex(/^[1-9][0-9]{0,2}$/, "1 to 3 digits, like 971"),
  national_prefix: z.string().trim().regex(/^[0-9]{0,2}$/, "Up to 2 digits, usually 0, or empty").nullable(),
  international_prefix: z.string().trim().regex(/^[0-9]{2,4}$/, "2 to 4 digits, usually 00").default("00"),
  // null = the country's standard numbers.
  emergency_numbers: z.array(z.string().trim().regex(/^[0-9]{2,6}$/, "2 to 6 digits, like 999")).min(1, "Add at least one number, or use the standard ones").max(10).nullable(),
  emergency_trunk_id: z.string().refine(isUuid, "Unknown trunk").nullable(),
  emergency_caller_id: PhoneInput.nullable(),
});
const FailoverBody = z.object({ trunk_ids: z.array(z.string().refine(isUuid, "Unknown trunk")).max(20) });

/** Stores a trunk's password, encrypted when that is switched on (docs/adr/0167). Nothing here can read it back. */
async function setPassword(c: Tx, ctx: Ctx, tid: string, trunkId: string, password: string | null, actor: string) {
  const { mode, keys } = ctx.cfg.trunkSecrets;
  // The phone system would take such a password for an encrypted one.
  if (password?.startsWith(SEALED_PREFIX)) throw badRequest("This password can't be used", [{ field: "password", message: `A password can't begin with "${SEALED_PREFIX}"` }]);
  const stored = password && mode === "on" ? sealTrunkSecret(password, tid, trunkId, keys) : password || null;
  await c.query("SELECT set_trunk_secret($1, $2, $3)", [trunkId, stored, actor]);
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
  // One caller-ID number per extension: choosing a new one hands the role over.
  const clearOtherCallerId = async (c: Tx, ext: string, id: string | null) =>
    (await c.query<{ id: string; e164: string }>(
      `UPDATE did_numbers SET use_as_caller_id = false, updated_at = now()
        WHERE use_as_caller_id AND target_type = 'extension' AND target_value = $1 AND id IS DISTINCT FROM $2
        RETURNING id, e164`,
      [ext, id],
    )).rows;
  const publishDids = (tid: string, rows: Array<{ id: string; e164: string }>) =>
    Promise.all(rows.map((d) => publish(tid, "did.updated", { did_id: d.id, e164: d.e164 })));

  // Whether stored trunk passwords are encrypted, for the settings page. Never a value.
  api.get<P>("/tenants/:tid/trunks/password-encryption", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const r = await ctx.db.tenant(tid, (c) => c.query<{ total: number; encrypted: number }>("SELECT total, encrypted FROM sip_trunk_secrets_sealed()"));
    return { mode: ctx.cfg.trunkSecrets.mode, ...r.rows[0] };
  });

  // ---- Templates and overview --------------------------------------------------------------

  api.get<P>("/tenants/:tid/trunk-templates", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    return { items: TRUNK_TEMPLATES, limits: PHONE_SIDE_LIMITS };
  });

  // Calls through the tenant's trunks for the Lines overview: last 24 hours by hour, in and out,
  // with ASR (answered / attempted), ACD (average talk time of answered calls) and the top failure
  // causes. From reporting's rpt_calls; per-trunk figures come with 028 (cdrs.trunk_id).
  api.get<P>("/tenants/:tid/lines/overview", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    return ctx.db.tenant(tid, async (c) => {
      const hours = await c.query<{ hour: string; inbound: number; outbound: number; answered: number }>(
        `WITH h AS (SELECT generate_series(date_trunc('hour', now()) - interval '23 hours', date_trunc('hour', now()), interval '1 hour') AS hour)
         SELECT h.hour, count(r.*) FILTER (WHERE r.direction = 'inbound')::int AS inbound,
                count(r.*) FILTER (WHERE r.direction = 'outbound')::int AS outbound,
                count(r.*) FILTER (WHERE r.answered_at IS NOT NULL)::int AS answered
           FROM h LEFT JOIN rpt_calls r ON date_trunc('hour', r.started_at) = h.hour AND r.direction IN ('inbound', 'outbound')
          GROUP BY h.hour ORDER BY h.hour`,
      );
      const totals = await c.query<{ attempted: number; answered: number; acd_sec: number | null; inbound: number; outbound: number }>(
        `SELECT count(*)::int AS attempted, count(*) FILTER (WHERE answered_at IS NOT NULL)::int AS answered,
                round(avg(billsec) FILTER (WHERE answered_at IS NOT NULL))::int AS acd_sec,
                count(*) FILTER (WHERE direction = 'inbound')::int AS inbound,
                count(*) FILTER (WHERE direction = 'outbound')::int AS outbound
           FROM rpt_calls WHERE started_at >= now() - interval '24 hours' AND direction IN ('inbound', 'outbound')`,
      );
      const causes = await c.query<{ cause: string; calls: number }>(
        `SELECT hangup_cause AS cause, count(*)::int AS calls FROM rpt_calls
          WHERE started_at >= now() - interval '24 hours' AND direction IN ('inbound', 'outbound') AND answered_at IS NULL
            AND hangup_cause IS NOT NULL
          GROUP BY hangup_cause ORDER BY calls DESC, cause LIMIT 5`,
      );
      const t = totals.rows[0]!;
      return {
        hours: hours.rows,
        totals: { ...t, asr: t.attempted ? Math.round((t.answered / t.attempted) * 1000) / 10 : null },
        failure_causes: causes.rows,
      };
    });
  });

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
    if (b.caller_id_name === "") b.caller_id_name = null;
    checkTrunkRules(b);
    const row = await mapped(() => ctx.db.tenant(tid, async (c) => {
      if (b.caller_id_number) b.caller_id_number = e164Of(b.caller_id_number, await loadDialing(c), "caller_id_number");
      if (b.is_default_outbound) await clearOtherDefault(c, null);
      const cols = TRUNK_COLS.filter((k) => b[k] !== undefined);
      const r = await c.query(
        `INSERT INTO sip_trunks (tenant_id, ${cols.join(", ")}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(", ")}) RETURNING id`,
        [tid, ...cols.map((k) => b[k])],
      );
      const id = r.rows[0].id as string;
      await audit(c, tid, principal.id, "pbx.trunk_created", `sip_trunk/${id}`, { name: b.name, host: b.host });
      await c.query("INSERT INTO trunk_events (tenant_id, trunk_id, kind, detail) VALUES ($1, $2, 'config_changed', 'Created')", [tid, id]);
      if (b.password) await setPassword(c, ctx, tid, id, b.password, principal.id);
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
    if (b.caller_id_name === "") b.caller_id_name = null;
    const row = await mapped(() => ctx.db.tenant(tid, async (c) => {
      const cur = await oneTrunk(c, id);
      if (b.caller_id_number) b.caller_id_number = e164Of(b.caller_id_number, await loadDialing(c), "caller_id_number");
      checkTrunkRules({ ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) });
      if (b.is_default_outbound) await clearOtherDefault(c, id);
      const { sets, vals } = assignments(b, TRUNK_COLS);
      if (sets.length) {
        await c.query(`UPDATE sip_trunks SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, [id, ...vals]);
      }
      const changed = TRUNK_COLS.filter((k) => b[k] !== undefined);
      if (changed.length) await audit(c, tid, principal.id, "pbx.trunk_updated", `sip_trunk/${id}`, { fields: changed });
      if (changed.length || b.password !== undefined) {
        await c.query("INSERT INTO trunk_events (tenant_id, trunk_id, kind, detail, data) VALUES ($1, $2, 'config_changed', $3, $4)",
          [tid, id, `Settings changed: ${[...changed, ...(b.password !== undefined ? ["password"] : [])].join(", ")}`, { fields: changed }]);
      }
      if (b.password !== undefined) await setPassword(c, ctx, tid, id, b.password, principal.id);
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

  // Fallback trunks, in the order they are tried after the default one. Trunks not listed are not
  // fallbacks. One call so the order is never half-saved.
  api.put<P>("/tenants/:tid/trunks-failover", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const { trunk_ids } = parse(FailoverBody, req.body);
    if (new Set(trunk_ids).size !== trunk_ids.length) throw badRequest("A trunk is listed twice", [{ field: "trunk_ids", message: "A trunk is listed twice" }]);
    const { changed, items } = await ctx.db.tenant(tid, async (c) => {
      const all = (await c.query<{ id: string; failover_order: number | null; is_default_outbound: boolean }>(
        "SELECT id, failover_order, is_default_outbound FROM sip_trunks",
      )).rows;
      const known = new Map(all.map((t) => [t.id, t]));
      for (const id of trunk_ids) {
        if (!known.has(id)) throw badRequest("Unknown trunk", [{ field: "trunk_ids", message: "Unknown trunk" }]);
        if (known.get(id)!.is_default_outbound) throw badRequest("The default trunk is always tried first", [{ field: "trunk_ids", message: "The default trunk is always tried first" }]);
      }
      const want = new Map(trunk_ids.map((id, i) => [id, i + 1]));
      const changed = all.filter((t) => (want.get(t.id) ?? null) !== t.failover_order).map((t) => t.id);
      for (const id of changed) {
        await c.query("UPDATE sip_trunks SET failover_order = $2, updated_at = now() WHERE id = $1", [id, want.get(id) ?? null]);
      }
      if (changed.length) await audit(c, tid, principal.id, "pbx.trunk_failover_updated", "sip_trunks", { order: trunk_ids });
      return { changed, items: (await c.query(`${TRUNK_SELECT} ORDER BY t.is_default_outbound DESC, t.name`)).rows };
    });
    for (const id of changed) await publish(tid, "trunk.updated", { trunk_id: id });
    return { items, next_cursor: null };
  });

  // ---- Dialling and emergency settings (tenant_dialing) -----------------------------------

  const dialingView = (d: Awaited<ReturnType<typeof loadDialing>>) => ({
    ...d,
    configured: d.updated_at !== null,
    default_emergency_numbers: defaultEmergencyNumbers(d.country_code),
  });

  api.get<P>("/tenants/:tid/dialing", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor"]);
    return dialingView(await ctx.db.tenant(tid, loadDialing));
  });

  api.put<P>("/tenants/:tid/dialing", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(DialingBody, req.body);
    // Stored as '' when the country has no local prefix (020: NOT NULL).
    const nat = b.national_prefix ?? "";
    if (nat && b.international_prefix === nat) {
      throw badRequest("The two prefixes must differ", [{ field: "international_prefix", message: "Must differ from the national prefix" }]);
    }
    const emergency = b.emergency_numbers ? [...new Set(b.emergency_numbers)] : null;
    const row = await ctx.db.tenant(tid, async (c) => {
      const callerId = b.emergency_caller_id
        ? e164Of(b.emergency_caller_id, { country_code: b.country_code, national_prefix: nat || null, international_prefix: b.international_prefix }, "emergency_caller_id")
        : null;
      if (b.emergency_trunk_id && !(await c.query("SELECT 1 FROM sip_trunks WHERE id = $1", [b.emergency_trunk_id])).rowCount) {
        throw badRequest("Unknown trunk", [{ field: "emergency_trunk_id", message: "Unknown trunk" }]);
      }
      await c.query(
        `INSERT INTO tenant_dialing (tenant_id, country_code, national_prefix, international_prefix, emergency_numbers, emergency_trunk_id, emergency_caller_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (tenant_id) DO UPDATE SET country_code = EXCLUDED.country_code, national_prefix = EXCLUDED.national_prefix,
           international_prefix = EXCLUDED.international_prefix, emergency_numbers = EXCLUDED.emergency_numbers,
           emergency_trunk_id = EXCLUDED.emergency_trunk_id, emergency_caller_id = EXCLUDED.emergency_caller_id, updated_at = now()`,
        [tid, b.country_code, nat, b.international_prefix, emergency, b.emergency_trunk_id, callerId],
      );
      await audit(c, tid, principal.id, "pbx.dialing_updated", "tenant_dialing", {
        country_code: b.country_code, emergency_numbers: emergency, emergency_trunk_id: b.emergency_trunk_id,
      });
      return loadDialing(c);
    });
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "dialing.updated", subject: `dialing/${tid}`, data: { tenant_id: tid } });
    await ctx.bus.publish(ev.subject, ev.envelope);
    return dialingView(row);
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
    let handedOver: Array<{ id: string; e164: string }> = [];
    const row = await mapped(() => ctx.db.tenant(tid, async (c) => {
      b.e164 = b.exact ? exactNumber(b.e164, b.trunk_id, b.use_as_caller_id) : e164Of(b.e164, await loadDialing(c), "e164");
      if (b.target_type !== "extension") b.use_as_caller_id = false;
      if (b.trunk_id) await oneTrunk(c, b.trunk_id).catch(() => { throw badRequest("Unknown trunk", [{ field: "trunk_id", message: "Unknown trunk" }]); });
      await checkTarget(c, b.target_type, b.target_value);
      if (b.use_as_caller_id) handedOver = await clearOtherCallerId(c, b.target_value, null);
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
    await publishDids(tid, handedOver);
    reply.status(201);
    return row;
  });

  api.patch<P>("/tenants/:tid/dids/:id", async (req) => {
    const { tid, id } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    if (!isUuid(id)) throw notFound("Number");
    const b = parse(EditDid, req.body);
    let handedOver: Array<{ id: string; e164: string }> = [];
    const { before, row } = await mapped(() => ctx.db.tenant(tid, async (c) => {
      const before = await oneDid(c, id);
      const exact = b.exact ?? !before.e164.startsWith("+");
      if (exact) {
        exactNumber(b.e164 ?? before.e164, b.trunk_id === undefined ? before.trunk_id : b.trunk_id, b.use_as_caller_id ?? before.use_as_caller_id);
      } else if (b.e164 !== undefined || b.exact !== undefined) {
        b.e164 = e164Of(b.e164 ?? before.e164, await loadDialing(c), "e164");
      }
      const type = b.target_type ?? before.target_type;
      const value = b.target_value ?? before.target_value;
      if (type !== "extension") {
        if (b.use_as_caller_id) throw badRequest("Only a number that rings an extension can be its caller ID", [{ field: "use_as_caller_id", message: "Only for numbers that ring an extension" }]);
        if (before.use_as_caller_id) b.use_as_caller_id = false;
      }
      if (b.trunk_id) await oneTrunk(c, b.trunk_id).catch(() => { throw badRequest("Unknown trunk", [{ field: "trunk_id", message: "Unknown trunk" }]); });
      if (b.target_type !== undefined || b.target_value !== undefined) {
        await checkTarget(c, type, value);
      }
      if (b.use_as_caller_id ?? (before.use_as_caller_id && value !== before.target_value)) handedOver = await clearOtherCallerId(c, value, id);
      const { sets, vals } = assignments(b, DID_COLS);
      if (sets.length) await c.query(`UPDATE did_numbers SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, [id, ...vals]);
      await audit(c, tid, principal.id, "pbx.did_updated", `did/${b.e164 ?? before.e164}`, { fields: DID_COLS.filter((k) => b[k] !== undefined) });
      return { before, row: await oneDid(c, id) };
    }));
    // Ids only; the provisioner rereads the rows (ADR 0014 §3). previous_e164 helps a consumer keyed on the number.
    await publish(tid, "did.updated", { did_id: id, e164: row.e164, ...(before.e164 !== row.e164 ? { previous_e164: before.e164 } : {}) });
    await publishDids(tid, handedOver);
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
