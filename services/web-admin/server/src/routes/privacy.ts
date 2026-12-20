import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { SECURITY_READERS, requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { Problem, badRequest } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { serviceUrl } from "./services.js";

// Customer data erasure (build plan P6-06, ADR 0034, migration 104). A company admin names a customer by
// phone number, email address or customer record; privacy_erase_customer() finds every row about them in this
// company and deletes or masks it (see the migration for what is kept and why). A dry run (the default) shows
// the counts and rolls back. A real erasure first asks the recordings service to delete the customer's
// recordings (it owns the files and honours legal hold), then erases the rows in one transaction.
// The identifiers themselves are never stored or logged: the request log and the audit log hold a salted
// hash, so a repeated request for the same customer can be recognised without knowing who it was.

const PHONE = /^\+?[0-9 ().\-/]{3,40}$/;
const EMAIL = /^[^\s@]{1,200}@[^\s@]{1,118}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const Erase = z.object({
  phones: z.array(z.string().trim().regex(PHONE, "Enter a phone number")).max(10).optional(),
  emails: z.array(z.string().trim().regex(EMAIL, "Enter an email address")).max(10).optional(),
  customer_ids: z.array(z.string().trim().regex(UUID, "Not a customer id")).max(10).optional(),
  dry_run: z.boolean().optional(),
  reference: z.string().trim().max(120, "Keep the reference under 120 characters").optional(),
});

/** Last nine digits after leading zeros, as migration 104 (and reporting's customer key) match numbers. */
export function phoneTail(p: string): string | null {
  const d = p.replace(/[^0-9]/g, "").replace(/^0+/, "");
  return d.length >= 7 ? d.slice(-9) : null;
}

/** Salted hash of the identifiers: the same customer gives the same hash in one company, never the values. */
export function subjectHash(tid: string, phones: string[], emails: string[], ids: string[]): string {
  const parts = [
    ...phones.map(phoneTail).filter((x): x is string => !!x).map((x) => `p:${x}`),
    ...emails.map((e) => `e:${e.trim().toLowerCase()}`),
    ...ids.map((i) => `c:${i.toLowerCase()}`),
  ];
  return createHash("sha256").update(`${tid}\n${[...new Set(parts)].sort().join("\n")}`).digest("hex");
}

interface Recording { id: string; legal_hold: boolean; status: string }
type EraseResult = Record<string, unknown> & { recordings?: Recording[]; kept?: Record<string, unknown> };

class DryRun extends Error {
  constructor(public result: EraseResult) { super("dry run"); }
}

export async function privacyRoutes(api: FastifyInstance, ctx: Ctx) {
  api.post<{ Params: { tid: string } }>("/tenants/:tid/privacy/erase", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Erase, req.body);
    const phones = b.phones ?? [];
    const emails = b.emails ?? [];
    const ids = (b.customer_ids ?? []).map((i) => i.toLowerCase());
    if (!phones.some((p) => phoneTail(p)) && emails.length === 0 && ids.length === 0) {
      throw badRequest("Name the customer", [{ field: "phones", message: "Give a full phone number (7 digits or more), an email address or a customer id" }]);
    }
    const dry = b.dry_run !== false;
    const hash = subjectHash(tid, phones, emails, ids);
    const run = (tx: Parameters<Parameters<typeof ctx.db.tenant>[1]>[0]) =>
      tx.query<{ r: EraseResult }>("SELECT privacy_erase_customer($1::text[], $2::text[], $3::uuid[]) AS r", [phones, emails, ids])
        .then((q) => q.rows[0]!.r);
    const preview = async () => {
      try {
        await ctx.db.tenant(tid, async (tx) => { throw new DryRun(await run(tx)); });
      } catch (e) {
        if (e instanceof DryRun) return e.result;
        if ((e as { code?: string }).code === "22023") {
          throw badRequest("Nothing found to erase", [{ field: "phones", message: "No full phone number, email address or customer record was given" }]);
        }
        throw e;
      }
      throw new Error("unreachable");
    };

    const found = await preview();
    let result = found;
    const recordings = { deleted: 0, on_legal_hold: [] as string[], not_deleted: [] as string[] };
    if (!dry) {
      // Files first: once the rows are masked the customer's recordings can no longer be found by number.
      const token = await ctx.issuer.mint({ sub: "service:web-admin", aud: "recordings", tid, roles: [], act: { sub: principal.id }, ttlSeconds: 120 });
      for (const r of found.recordings ?? []) {
        if (r.legal_hold) { recordings.on_legal_hold.push(r.id); continue; }
        (await deleteRecording(tid, r.id, token)) ? recordings.deleted++ : recordings.not_deleted.push(r.id);
      }
      result = await ctx.db.tenant(tid, run);
    }
    const { recordings: _r, kept = {}, ...counts } = result;
    const keptAll = { ...kept, ...(dry ? {} : { recordings_on_legal_hold: recordings.on_legal_hold, recordings_not_deleted: recordings.not_deleted }) };
    const status = dry || (recordings.on_legal_hold.length === 0 && recordings.not_deleted.length === 0) ? "done" : "partial";
    // A dry run counts the recordings that would be deleted (held ones are kept and listed under recordings).
    const allCounts = { ...counts, recordings: dry ? (found.recordings ?? []).filter((r) => !r.legal_hold).length : recordings.deleted };
    const id = await ctx.db.tenant(tid, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `INSERT INTO privacy_requests (tenant_id, kind, subject_hash, status, counts, kept, reference, requested_by, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now()) RETURNING id`,
        [tid, dry ? "dry_run" : "erase", hash, status, JSON.stringify(allCounts), JSON.stringify(keptAll), b.reference ?? null, principal.id]);
      await audit(tx, tid, principal.id, dry ? "privacy.erase_preview" : "privacy.erase", `privacy_request:${r.rows[0]!.id}`, {
        subject_hash: hash, status, counts: allCounts, reference: b.reference ?? null,
      });
      return r.rows[0]!.id;
    });
    return {
      id, dry_run: dry, status, subject_hash: hash, counts: allCounts, kept: keptAll,
      recordings: dry ? (found.recordings ?? []).map((r) => ({ id: r.id, legal_hold: r.legal_hold })) : recordings,
    };
  });

  api.get<{ Params: { tid: string } }>("/tenants/:tid/privacy/requests", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const rows = await ctx.db.tenant(tid, (tx) => tx.query(
      `SELECT id, kind, subject_hash, status, counts, kept, reference, requested_by, created_at, completed_at
         FROM privacy_requests WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100`, [tid]));
    return { items: rows.rows };
  });
}

/** Asks the recordings service to delete one recording; false when it could not (held, still recording, down). */
async function deleteRecording(tid: string, id: string, token: string): Promise<boolean> {
  const base = serviceUrl("recordings");
  if (!base) throw new Problem(503, "service_unavailable", "Recordings not available", "The recordings service is not configured, so recordings cannot be deleted. Nothing was erased.");
  try {
    const res = await fetch(`${base}/api/v1/tenants/${tid}/recordings/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
