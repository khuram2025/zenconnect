import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import type { Tx } from "../lib/db.js";
import { badRequest, conflict, Problem, type FieldError } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

// Feature codes ("dial codes") per company: migrations 048/049, contract
// services/pbx-provisioner/docs/feature-codes.md. The database is the judge: every proposal goes through
// pbx_feature_codes_check() (format, codes that overlap, digit codes that are already a number of the
// company, system and emergency numbers) and the table trigger refuses anything that slips past. A
// change is announced as zc.<tid>.pbx.routing.updated {what: "feature_codes"} so pbx-provisioner renders
// the dial plan again. A company without settings has the ZenConnect codes.

type P = { Params: { tid: string; desk: string } };
const ADMIN = ["tenant_admin"] as const;
const VIEW = ["tenant_admin", "supervisor"] as const;
const STATUSES = ["auto", "available", "away", "dnd", "out_of_office", "lunch", "business_trip"] as const; // 063: last two

export const PROFILES = ["zenconnect", "3cx"] as const;

const Body = z.object({
  profile: z.enum(PROFILES),
  // per-feature overrides on top of the profile: a code, or null to turn the feature off
  codes: z.record(z.string(), z.string().trim().max(8).nullable()).default({}),
  operator_extension: z.string().trim().regex(/^[0-9]{3,6}$/, "An extension or ring group number").nullable().default(null),
  status_map: z.record(z.string().regex(/^[0-9]$/, "One digit"), z.enum(STATUSES)).default({}),
  // optimistic locking: the version the editor started from (0 = no settings yet)
  version: z.number().int().min(0).optional(),
});
type Body = z.infer<typeof Body>;

interface CheckRow { key: string; code: string | null; problem: string; detail: string }

const MESSAGES: Record<string, string> = {
  unknown_feature: "There is no such feature",
  bad_code: "Not a valid code",
  overlap: "Overlaps another code",
  number_in_use: "Already a number in this company",
  system_number: "The phone system uses this number",
  emergency_number: "An emergency number can never be a feature code",
  unknown_operator: "Not an extension or ring group of this company",
  bad_status_map: "Not a valid status digit",
};

function fieldOf(r: CheckRow): string {
  if (r.key === "operator_extension" || r.key === "status_map" || r.key === "profile") return r.key;
  return `codes.${r.key}`;
}

/** Problems as field errors: "codes.voicemail_access: Already a number in this company (6666 is extension 6666)". */
export function toFieldErrors(rows: CheckRow[]): FieldError[] {
  return rows.map((r) => {
    // 048's check text predates the conference access number (056), which takes digits like voicemail_access
    const detail = r.key === "conference_access" && r.problem === "bad_code" ? "digits (up to 6) or * followed by up to 7 digits or stars" : r.detail;
    return { field: fieldOf(r), message: `${MESSAGES[r.problem] ?? r.problem}${detail ? ` (${detail})` : ""}` };
  });
}

async function check(c: Tx, tid: string, b: Body): Promise<CheckRow[]> {
  const r = await c.query<CheckRow>(
    "SELECT key, code, problem, detail FROM pbx_feature_codes_check($1, $2, $3::jsonb, $4, $5::jsonb)",
    [tid, b.profile, JSON.stringify(b.codes), b.operator_extension, JSON.stringify(b.status_map)],
  );
  return r.rows;
}

async function effective(c: Tx, tid: string, b?: Body) {
  if (b) {
    const r = await c.query<{ key: string; kind: string; code: string | null }>(
      "SELECT key, kind, code FROM pbx_feature_codes_resolve($1, $2::jsonb)", [b.profile, JSON.stringify(b.codes)]);
    return r.rows;
  }
  const r = await c.query<{ key: string; kind: string; code: string | null }>(
    "SELECT key, kind, code FROM pbx_feature_codes_v WHERE tenant_id = $1", [tid]);
  return r.rows;
}

async function load(c: Tx, tid: string) {
  const cat = await c.query<{ key: string; kind: string; zenconnect: string | null; threecx: string | null; label: string }>(
    "SELECT key, kind, zenconnect, threecx, label FROM pbx_feature_catalogue()");
  const s = await c.query<{ profile: string; codes: Record<string, string | null>; operator_extension: string | null;
    status_map: Record<string, string>; version: number; updated_at: string }>(
    "SELECT profile, codes, operator_extension, status_map, version, updated_at FROM pbx_feature_settings WHERE tenant_id = $1", [tid]);
  const row = s.rows[0];
  const eff = new Map((await effective(c, tid)).map((r) => [r.key, r.code]));
  const smap = await c.query<{ m: Record<string, string> }>(
    "SELECT pbx_feature_status_map_default() || $1::jsonb AS m", [JSON.stringify(row?.status_map ?? {})]);
  const hd = await c.query<{ desk: string; extension: string; started_at: string }>(
    `SELECT d.username AS desk, u.username AS extension, h.started_at FROM pbx_hotdesk_sessions h
       JOIN sip_subscribers d ON d.id = h.desk_subscriber_id JOIN sip_subscribers u ON u.id = h.user_subscriber_id
      WHERE h.tenant_id = $1 ORDER BY d.username`, [tid]);
  return {
    profile: row?.profile ?? "zenconnect",
    version: row?.version ?? 0,
    updated_at: row?.updated_at ?? null,
    operator_extension: row?.operator_extension ?? null,
    status_map: smap.rows[0]!.m,
    overrides: row?.codes ?? {},
    features: cat.rows.map((f) => ({
      key: f.key, kind: f.kind, label: f.label, code: eff.get(f.key) ?? null,
      defaults: { zenconnect: f.zenconnect, "3cx": f.threecx },
      overridden: Object.prototype.hasOwnProperty.call(row?.codes ?? {}, f.key),
    })),
    hotdesk_sessions: hd.rows,
  };
}

export async function featureCodeRoutes(api: FastifyInstance, ctx: Ctx) {
  const base = "/tenants/:tid/feature-codes";
  const changed = async (tid: string) => {
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "routing.updated", subject: "routing/feature_codes",
      data: { tenant_id: tid, what: "feature_codes" } });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };

  api.get<P>(base, async (req) => {
    const { tid } = req.params;
    await requireTenant(req as never, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, (c) => load(c, tid));
  });

  // Dry run for the editor: problems and the codes it would give, nothing saved.
  api.post<P>(`${base}/check`, async (req) => {
    const { tid } = req.params;
    await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    const b = parse(Body, req.body);
    return ctx.db.tenant(tid, async (c) => {
      const rows = await check(c, tid, b);
      return { ok: rows.length === 0, errors: toFieldErrors(rows), problems: rows, codes: await effective(c, tid, b) };
    });
  });

  api.put<P>(base, async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    const b = parse(Body, req.body);
    const out = await ctx.db.tenant(tid, async (c) => {
      const rows = await check(c, tid, b);
      if (rows.length) throw badRequest("Some feature codes cannot be used", toFieldErrors(rows));
      const cur = await c.query<{ version: number }>("SELECT version FROM pbx_feature_settings WHERE tenant_id = $1 FOR UPDATE", [tid]);
      const have = cur.rows[0]?.version ?? 0;
      if (b.version !== undefined && b.version !== have) {
        throw conflict("version_conflict", "Someone else changed the feature codes; reload and try again");
      }
      try {
        await c.query(
          `INSERT INTO pbx_feature_settings (tenant_id, profile, codes, operator_extension, status_map, updated_by)
           VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, $6)
           ON CONFLICT (tenant_id) DO UPDATE SET profile = EXCLUDED.profile, codes = EXCLUDED.codes,
             operator_extension = EXCLUDED.operator_extension, status_map = EXCLUDED.status_map, updated_by = EXCLUDED.updated_by`,
          [tid, b.profile, JSON.stringify(b.codes), b.operator_extension, JSON.stringify(b.status_map), principal.id]);
      } catch (e) {
        const err = e as { code?: string; constraint?: string; detail?: string };
        if (err.code === "23514" && err.constraint === "pbx_feature_codes_valid") {
          let rows2: CheckRow[] = [];
          try { rows2 = JSON.parse(err.detail ?? "[]"); } catch { /* keep empty */ }
          throw badRequest("Some feature codes cannot be used", toFieldErrors(rows2));
        }
        throw e;
      }
      await audit(c, tid, principal.id, "feature_codes.updated", "feature_codes",
        { profile: b.profile, overrides: b.codes, operator_extension: b.operator_extension });
      return load(c, tid);
    });
    await changed(tid);
    return out;
  });

  // Back to the ZenConnect codes (removes the settings row).
  api.delete<P>(base, async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    await ctx.db.tenant(tid, async (c) => {
      await c.query("DELETE FROM pbx_feature_settings WHERE tenant_id = $1", [tid]);
      await audit(c, tid, principal.id, "feature_codes.reset", "feature_codes", {});
    });
    await changed(tid);
    reply.status(204);
  });

  // Log a desk phone out (pbx-control removes it from FreeSWITCH within its 30 s sync).
  api.delete<P>(`${base}/hotdesk/:desk`, async (req, reply) => {
    const { tid, desk } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    if (!/^[0-9]{3,6}$/.test(desk)) throw new Problem(404, "not_found", "Hot desk session not found");
    const n = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        `DELETE FROM pbx_hotdesk_sessions h USING sip_subscribers s
          WHERE h.tenant_id = $1 AND s.id = h.desk_subscriber_id AND s.username = $2`, [tid, desk]);
      if (r.rowCount) await audit(c, tid, principal.id, "feature_codes.hotdesk_logout", `hotdesk/${desk}`, {});
      return r.rowCount ?? 0;
    });
    if (!n) throw new Problem(404, "not_found", "Hot desk session not found");
    reply.status(204);
  });
}
