import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import type { Tx } from "../lib/db.js";
import { badRequest, conflict, Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { makeEvent } from "../events/envelope.js";

// Voicemail policy per company (migration 057; voicemail to text 156): operator transfer (9 while leaving a message, *9 in the
// mailbox menu, to the company operator of the feature codes), mailbox limit (FreeSWITCH quota),
// retention. Deletion of old messages stays off until an admin turns it on with an explicit
// confirmation; until then pbx-control only reports what would go. A change is announced as
// zc.<tid>.pbx.routing.updated {what: "voicemail_policy"} so pbx-provisioner renders the quota and the
// operator key. Contract: services/pbx-provisioner/docs/feature-codes.md.

type P = { Params: { tid: string } };
const ADMIN = ["tenant_admin"] as const;
const VIEW = ["tenant_admin", "supervisor"] as const;

/** Appliance-wide (FreeSWITCH voicemail profile min-record-len); shown, not set per company. */
export const MIN_MESSAGE_SECONDS = 2;
/** What the admin types to turn deletion on. */
export const PURGE_CONFIRMATION = "DELETE OLD VOICEMAIL";
export const DEFAULTS = { operator_transfer: true, mailbox_limit_mb: 5120, retention_days: 30, purge_enabled: false, transcribe: false };

const Body = z.object({
  operator_transfer: z.boolean().default(DEFAULTS.operator_transfer),
  mailbox_limit_mb: z.number().int().min(10).max(102400).default(DEFAULTS.mailbox_limit_mb),
  retention_days: z.number().int().min(1).max(3650).default(DEFAULTS.retention_days),
  purge_enabled: z.boolean().default(false),
  // voicemail to text; left as it is when absent
  transcribe: z.boolean().optional(),
  // required (exactly PURGE_CONFIRMATION) when this request turns deletion on
  confirm_purge: z.string().optional(),
  version: z.number().int().min(0).optional(),
});

interface Row {
  operator_transfer: boolean; mailbox_limit_mb: number; retention_days: number; purge_enabled: boolean; transcribe: boolean;
  purge_enabled_at: string | null; purge_enabled_by: string | null; version: number; updated_at: string;
}

async function load(c: Tx, tid: string) {
  const r = (await c.query<Row>(
    `SELECT operator_transfer, mailbox_limit_mb, retention_days, purge_enabled, purge_enabled_at, purge_enabled_by, transcribe, version, updated_at
       FROM pbx_voicemail_policy WHERE tenant_id = $1`, [tid])).rows[0];
  const op = await c.query<{ operator_extension: string | null }>(
    "SELECT operator_extension FROM pbx_feature_settings WHERE tenant_id = $1", [tid]);
  const runs = await c.query(
    `SELECT id::text, started_at, finished_at, mode, retention_days, mailboxes, messages, messages_due, seconds_due::int AS seconds_due,
            deleted, errors
       FROM pbx_voicemail_retention_runs WHERE tenant_id = $1 ORDER BY started_at DESC LIMIT 5`, [tid]);
  const opExt = op.rows[0]?.operator_extension ?? null;
  return {
    configured: !!r,
    version: r?.version ?? 0,
    operator_transfer: r?.operator_transfer ?? DEFAULTS.operator_transfer,
    mailbox_limit_mb: r?.mailbox_limit_mb ?? DEFAULTS.mailbox_limit_mb,
    retention_days: r?.retention_days ?? DEFAULTS.retention_days,
    purge_enabled: r?.purge_enabled ?? false,
    purge_enabled_at: r?.purge_enabled_at ?? null,
    purge_enabled_by: r?.purge_enabled_by ?? null,
    transcribe: r?.transcribe ?? DEFAULTS.transcribe,
    updated_at: r?.updated_at ?? null,
    min_message_seconds: MIN_MESSAGE_SECONDS,
    operator_extension: opExt,
    // what callers get today: the key works only with a policy row, operator_transfer on and an operator set
    operator_active: !!r && r.operator_transfer && !!opExt,
    purge_confirmation: PURGE_CONFIRMATION,
    recent_runs: runs.rows,
  };
}

export async function voicemailPolicyRoutes(api: FastifyInstance, ctx: Ctx) {
  const base = "/tenants/:tid/voicemail-policy";
  const changed = async (tid: string) => {
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "routing.updated", subject: "routing/voicemail_policy",
      data: { tenant_id: tid, what: "voicemail_policy" } });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };

  api.get<P>(base, async (req) => {
    const { tid } = req.params;
    await requireTenant(req as never, ctx.db, tid, [...VIEW]);
    return ctx.db.tenant(tid, (c) => load(c, tid));
  });

  api.put<P>(base, async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    const b = parse(Body, req.body);
    const out = await ctx.db.tenant(tid, async (c) => {
      const cur = (await c.query<{ version: number; purge_enabled: boolean; purge_enabled_by: string | null; transcribe: boolean }>(
        "SELECT version, purge_enabled, purge_enabled_by, transcribe FROM pbx_voicemail_policy WHERE tenant_id = $1 FOR UPDATE", [tid])).rows[0];
      if (b.version !== undefined && b.version !== (cur?.version ?? 0)) {
        throw conflict("version_conflict", "Someone else changed the voicemail policy; reload and try again");
      }
      const transcribe = b.transcribe ?? cur?.transcribe ?? DEFAULTS.transcribe;
      const turningOn = b.purge_enabled && !cur?.purge_enabled;
      if (turningOn && b.confirm_purge !== PURGE_CONFIRMATION) {
        throw badRequest("Deleting old voicemail needs confirmation", [{
          field: "confirm_purge",
          message: `Type ${PURGE_CONFIRMATION} to delete messages older than ${b.retention_days} days, now and every day from now on`,
        }]);
      }
      await c.query(
        `INSERT INTO pbx_voicemail_policy (tenant_id, operator_transfer, mailbox_limit_mb, retention_days, purge_enabled, purge_enabled_by, updated_by, transcribe)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id) DO UPDATE SET operator_transfer = EXCLUDED.operator_transfer, mailbox_limit_mb = EXCLUDED.mailbox_limit_mb,
           retention_days = EXCLUDED.retention_days, purge_enabled = EXCLUDED.purge_enabled,
           purge_enabled_by = EXCLUDED.purge_enabled_by, updated_by = EXCLUDED.updated_by,
           transcribe = EXCLUDED.transcribe`,
        // who turned deletion on: this admin now, else whoever did before (the trigger keeps it and the time;
        // the INSERT half of the upsert is checked too, so it must carry it)
        [tid, b.operator_transfer, b.mailbox_limit_mb, b.retention_days, b.purge_enabled,
          turningOn ? principal.id : b.purge_enabled ? cur?.purge_enabled_by ?? null : null, principal.id, transcribe]);
      await audit(c, tid, principal.id, "voicemail_policy.updated", "voicemail_policy", {
        operator_transfer: b.operator_transfer, mailbox_limit_mb: b.mailbox_limit_mb, retention_days: b.retention_days,
        purge_enabled: b.purge_enabled, transcribe,
      });
      if (turningOn) {
        await audit(c, tid, principal.id, "voicemail_policy.purge_enabled", "voicemail_policy", { retention_days: b.retention_days });
      } else if (cur?.purge_enabled && !b.purge_enabled) {
        await audit(c, tid, principal.id, "voicemail_policy.purge_disabled", "voicemail_policy", {});
      }
      return load(c, tid);
    });
    await changed(tid);
    return out;
  });

  // Back to no policy: no quota, no operator key, nothing ever deleted.
  api.delete<P>(base, async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    await ctx.db.tenant(tid, async (c) => {
      await c.query("DELETE FROM pbx_voicemail_policy WHERE tenant_id = $1", [tid]);
      await audit(c, tid, principal.id, "voicemail_policy.reset", "voicemail_policy", {});
    });
    await changed(tid);
    reply.status(204);
  });

  // One retention pass now (pbx-control; the policy decides between report and delete).
  api.post<P>(`${base}/run`, async (req) => {
    const { tid } = req.params;
    await requireTenant(req as never, ctx.db, tid, [...ADMIN]);
    if (!ctx.bus.hasNats) throw new Problem(503, "pbx_unavailable", "Phone system unavailable", "This console is not connected to the phone system.");
    const ev = makeEvent({ tenantId: tid, domain: "pbx", event: "cmd.vm_retention_run", data: {} });
    let res: Record<string, unknown>;
    try {
      res = await ctx.bus.request(ev.subject, ev.envelope, 30000);
    } catch {
      throw new Problem(503, "pbx_unavailable", "Phone system unavailable", "The phone system did not answer. Try again in a moment.");
    }
    if (res.ok !== true) {
      if (res.code === "no_policy") throw new Problem(409, "no_policy", "No voicemail policy", "Save a voicemail policy first.");
      throw new Problem(502, "retention_failed", "Retention pass failed", String(res.message ?? "The phone system could not do that."));
    }
    return res.run;
  });
}
