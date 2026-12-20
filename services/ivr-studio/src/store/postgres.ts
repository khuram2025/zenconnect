// PostgreSQL store (migration deploy/compose/migrations/004_ivr_flows.sql).
// Connects as zen_app; every query runs in a transaction that first sets
// app.tenant_id with set_config(..., true), so row-level security scopes it
// and pooled connections never carry a tenant over (ADR 0003, section 6).

import pg from "pg";
import {
  ConflictError,
  decodeCursor,
  encodeCursor,
  type FlowRecord,
  type FlowStore,
  type FlowVersion,
  type FlowVersionMeta,
  type IvrNumberInput,
  type IvrNumberRecord,
  type ListQuery,
  type NewVersion,
  type Page,
  type PromptInput,
  type PromptMeta,
  type RuntimeFlow,
  type ScheduleInput,
  type ScheduleRecord,
  type ScheduleUse,
  type SurveyInput,
  type SurveyRecord,
  type SurveyResponseDoc,
  type SurveyResponseQuery,
} from "./types.js";

const FLOW_COLS = `id, tenant_id, name, description, latest_version, published_version, published_at, published_by, created_by, created_at, updated_at`;
const META_COLS = `flow_id, tenant_id, version, validation_ok, errors, warnings, change_summary, created_by, created_at`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null));
const toFlow = (r: Record<string, unknown>): FlowRecord => ({
  ...(r as unknown as FlowRecord),
  published_at: iso(r.published_at),
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const SCHED_COLS = `id, tenant_id, name, description, timezone, weekly, holidays, override, created_by, updated_by, created_at, updated_at`;
const PROMPT_COLS = `id, tenant_id, name, language, description, sample_rate, duration_ms, octet_length(audio) AS size_bytes, sha256, created_by, updated_by, created_at, updated_at`;
const toSchedule = (r: Record<string, unknown>): ScheduleRecord => ({
  ...(r as unknown as ScheduleRecord),
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const toPrompt = (r: Record<string, unknown>): PromptMeta => ({
  ...(r as unknown as PromptMeta),
  size_bytes: Number(r.size_bytes),
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const NUMBER_COLS = `id, tenant_id, number, flow_id, start_node, language, name, enabled, schedule_override, created_by, updated_by, created_at, updated_at`;
const toNumber = (r: Record<string, unknown>): IvrNumberRecord => ({
  ...(r as unknown as IvrNumberRecord),
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const SURVEY_COLS = `tenant_id, flow_id, enabled, campaign_slug, transfer_alias, questions, store_abandoned, webhook_enabled, webhook_url, updated_by, created_at, updated_at`;
const toSurvey = (r: Record<string, unknown>): SurveyRecord => ({
  ...(r as unknown as SurveyRecord),
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const toVersion = <T extends FlowVersionMeta>(r: Record<string, unknown>): T => ({ ...(r as unknown as T), created_at: iso(r.created_at)! });

export class PostgresFlowStore implements FlowStore {
  readonly kind = "postgres";
  private pool: pg.Pool;

  constructor(connectionString: string, poolSize = 5) {
    this.pool = new pg.Pool({ connectionString, max: poolSize, idleTimeoutMillis: 30_000 });
  }

  async ping() {
    await this.pool.query("SELECT 1");
  }

  async close() {
    await this.pool.end();
  }

  private async tx<T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      const err = e as { code?: string; constraint?: string };
      if (err.code === "23505" && err.constraint === "ivr_flows_tenant_id_name_key")
        throw new ConflictError("A flow with that name already exists.", "flow_exists");
      if (err.code === "23505" && err.constraint === "ivr_schedules_tenant_id_name_key")
        throw new ConflictError("A schedule with that name already exists.", "schedule_exists");
      // 044: one number space per company (IVR numbers, queues, extensions, ring and paging groups);
      // 048 (feature codes thread): a number equal to one of the company's dial feature codes
      if (err.code === "23505" && ["zc_dial_number_unique", "ivr_numbers_tenant_id_number_key", "zc_feature_code_number"].includes(err.constraint ?? ""))
        throw new ConflictError(`${(e as Error).message[0]!.toUpperCase()}${(e as Error).message.slice(1)}.`, "number_in_use");
      if (err.code === "23514" && err.constraint === "zc_dial_number_reserved")
        throw new ConflictError(`${(e as Error).message[0]!.toUpperCase()}${(e as Error).message.slice(1)}.`, "number_reserved");
      // 054: one survey per transfer alias in a company
      if (err.code === "23505" && err.constraint === "csat_surveys_tenant_id_transfer_alias_key")
        throw new ConflictError("Another survey of this company already uses that transfer alias.", "alias_in_use");
      if (err.code === "23503" && err.constraint === "ivr_numbers_tenant_id_flow_id_fkey")
        throw new ConflictError("IVR numbers still run this flow.", "flow_has_numbers");
      throw e;
    } finally {
      c.release();
    }
  }

  async listFlows(tenant: string, q: ListQuery): Promise<Page<FlowRecord>> {
    const after = decodeCursor(q.cursor);
    if (after && !UUID_RE.test(after[1])) throw new RangeError("invalid cursor");
    return this.tx(tenant, async (c) => {
      const params: unknown[] = [q.limit + 1];
      let where = "TRUE";
      if (q.q) {
        params.push(`%${q.q.replace(/[\\%_]/g, (m) => "\\" + m)}%`);
        where += ` AND name ILIKE $${params.length}`;
      }
      if (after) {
        params.push(after[0], after[1]);
        where += ` AND (name, id) > ($${params.length - 1}, $${params.length}::uuid)`;
      }
      const r = await c.query(`SELECT ${FLOW_COLS} FROM ivr_flows WHERE ${where} ORDER BY name, id LIMIT $1`, params);
      const rows = r.rows.map(toFlow);
      const items = rows.slice(0, q.limit);
      const last = items[items.length - 1];
      return { items, next_cursor: rows.length > q.limit && last ? encodeCursor(last.name, last.id) : null };
    });
  }

  async createFlow(tenant: string, input: { name: string; description?: string | null }, actor: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `INSERT INTO ivr_flows (tenant_id, name, description, created_by) VALUES ($1, $2, $3, $4) RETURNING ${FLOW_COLS}`,
        [tenant, input.name, input.description ?? null, actor],
      );
      return toFlow(r.rows[0]);
    });
  }

  async getFlow(tenant: string, id: string) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ${FLOW_COLS} FROM ivr_flows WHERE id = $1`, [id]);
      return r.rows[0] ? toFlow(r.rows[0]) : null;
    });
  }

  async updateFlow(tenant: string, id: string, patch: { name?: string; description?: string | null }) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `UPDATE ivr_flows SET name = COALESCE($2, name),
                description = CASE WHEN $3::boolean THEN $4 ELSE description END,
                updated_at = now()
          WHERE id = $1 RETURNING ${FLOW_COLS}`,
        [id, patch.name ?? null, patch.description !== undefined, patch.description ?? null],
      );
      return r.rows[0] ? toFlow(r.rows[0]) : null;
    });
  }

  async deleteFlow(tenant: string, id: string) {
    if (!UUID_RE.test(id)) return false;
    return this.tx(tenant, async (c) => {
      const r = await c.query(`DELETE FROM ivr_flows WHERE id = $1`, [id]);
      return (r.rowCount ?? 0) > 0;
    });
  }

  async addVersion(tenant: string, id: string, v: NewVersion, actor: string) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      // The row lock on ivr_flows serialises concurrent saves of one flow.
      const bump = await c.query(`UPDATE ivr_flows SET latest_version = latest_version + 1, updated_at = now() WHERE id = $1 RETURNING latest_version`, [id]);
      if (!bump.rows[0]) return null;
      const r = await c.query(
        `INSERT INTO ivr_flow_versions (tenant_id, flow_id, version, definition, validation_ok, errors, warnings, change_summary, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${META_COLS}, definition`,
        [tenant, id, bump.rows[0].latest_version, JSON.stringify(v.definition), v.validation_ok, v.errors, v.warnings, v.change_summary, actor],
      );
      return toVersion<FlowVersion>(r.rows[0]);
    });
  }

  async listVersions(tenant: string, id: string) {
    if (!UUID_RE.test(id)) return [];
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ${META_COLS} FROM ivr_flow_versions WHERE flow_id = $1 ORDER BY version DESC`, [id]);
      return r.rows.map((x) => toVersion<FlowVersionMeta>(x));
    });
  }

  async getVersion(tenant: string, id: string, version: number) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ${META_COLS}, definition FROM ivr_flow_versions WHERE flow_id = $1 AND version = $2`, [id, version]);
      return r.rows[0] ? toVersion<FlowVersion>(r.rows[0]) : null;
    });
  }

  async publish(tenant: string, id: string, version: number, actor: string) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `UPDATE ivr_flows SET published_version = $2, published_at = now(), published_by = $3, updated_at = now()
          WHERE id = $1 AND EXISTS (SELECT 1 FROM ivr_flow_versions v WHERE v.flow_id = $1 AND v.version = $2)
          RETURNING ${FLOW_COLS}`,
        [id, version, actor],
      );
      return r.rows[0] ? toFlow(r.rows[0]) : null;
    });
  }

  async runtimeFlow(tenant: string, id: string): Promise<RuntimeFlow | null> {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ivr_published_flow($1) AS f`, [id]);
      const f = r.rows[0]?.f as RuntimeFlow | null;
      return f ?? null;
    });
  }

  // ---------- shared schedules ----------
  async listSchedules(tenant: string) {
    return this.tx(tenant, async (c) => (await c.query(`SELECT ${SCHED_COLS} FROM ivr_schedules ORDER BY name`)).rows.map(toSchedule));
  }

  async getSchedule(tenant: string, id: string) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ${SCHED_COLS} FROM ivr_schedules WHERE id = $1`, [id]);
      return r.rows[0] ? toSchedule(r.rows[0]) : null;
    });
  }

  async createSchedule(tenant: string, input: ScheduleInput, actor: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `INSERT INTO ivr_schedules (tenant_id, name, description, timezone, weekly, holidays, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING ${SCHED_COLS}`,
        [tenant, input.name, input.description, input.timezone, JSON.stringify(input.weekly), JSON.stringify(input.holidays), actor],
      );
      return toSchedule(r.rows[0]);
    });
  }

  async updateSchedule(tenant: string, id: string, input: ScheduleInput, actor: string) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `UPDATE ivr_schedules SET name = $2, description = $3, timezone = $4, weekly = $5, holidays = $6, updated_by = $7, updated_at = now()
          WHERE id = $1 RETURNING ${SCHED_COLS}`,
        [id, input.name, input.description, input.timezone, JSON.stringify(input.weekly), JSON.stringify(input.holidays), actor],
      );
      return r.rows[0] ? toSchedule(r.rows[0]) : null;
    });
  }

  async setOverride(tenant: string, id: string, override: ScheduleRecord["override"], actor: string) {
    if (!UUID_RE.test(id)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(`UPDATE ivr_schedules SET override = $2, updated_by = $3, updated_at = now() WHERE id = $1 RETURNING ${SCHED_COLS}`, [
        id,
        override ? JSON.stringify(override) : null,
        actor,
      ]);
      return r.rows[0] ? toSchedule(r.rows[0]) : null;
    });
  }

  async deleteSchedule(tenant: string, id: string) {
    if (!UUID_RE.test(id)) return false;
    return this.tx(tenant, async (c) => ((await c.query(`DELETE FROM ivr_schedules WHERE id = $1`, [id])).rowCount ?? 0) > 0);
  }

  async scheduleUses(tenant: string, id: string): Promise<ScheduleUse[]> {
    if (!UUID_RE.test(id)) return [];
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `SELECT DISTINCT f.id AS flow_id, f.name
           FROM ivr_flows f
           JOIN ivr_flow_versions v ON v.flow_id = f.id AND v.version IN (f.latest_version, f.published_version)
          WHERE jsonb_path_exists(v.definition, 'lax $.schedules.*.ref ? (@ == $id)', jsonb_build_object('id', $1::text))
          ORDER BY f.name`,
        [id],
      );
      return r.rows as ScheduleUse[];
    });
  }

  // ---------- dialable numbers ----------
  async listNumbers(tenant: string) {
    // One tenant-scoped snapshot. Loading every flow in a separate transaction
    // can exhaust the shared database pool on a busy phone system.
    return this.tx(tenant, async (c) => {
      const result = await c.query(
        `SELECT ${NUMBER_COLS.split(", ").map((col) => "n." + col).join(", ")},
                f.name AS flow_name, f.published_version IS NOT NULL AS published
           FROM ivr_numbers n
           LEFT JOIN ivr_flows f ON f.tenant_id = n.tenant_id AND f.id = n.flow_id
          WHERE n.tenant_id = $1 ORDER BY n.number`,
        [tenant],
      );
      return result.rows.map((r) => ({ ...toNumber(r), flow_name: r.flow_name ?? null, published: Boolean(r.published) }));
    });
  }

  async getNumber(tenant: string, number: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ${NUMBER_COLS} FROM ivr_numbers WHERE number = $1`, [number]);
      return r.rows[0] ? toNumber(r.rows[0]) : null;
    });
  }

  async putNumber(tenant: string, number: string, input: IvrNumberInput, actor: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `INSERT INTO ivr_numbers (tenant_id, number, flow_id, start_node, language, name, enabled, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
         ON CONFLICT (tenant_id, number) DO UPDATE SET flow_id = EXCLUDED.flow_id, start_node = EXCLUDED.start_node,
           language = EXCLUDED.language, name = EXCLUDED.name, enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING ${NUMBER_COLS}, (xmax = 0) AS created`,
        [tenant, number, input.flow_id, input.start_node, input.language, input.name, input.enabled, actor],
      );
      const { created, ...row } = r.rows[0];
      return { record: toNumber(row), created: Boolean(created) };
    });
  }

  async setNumberOverride(tenant: string, number: string, override: IvrNumberRecord["schedule_override"], actor: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `UPDATE ivr_numbers SET schedule_override = $2, updated_by = $3, updated_at = now() WHERE number = $1 RETURNING ${NUMBER_COLS}`,
        [number, override ? JSON.stringify(override) : null, actor],
      );
      return r.rows[0] ? toNumber(r.rows[0]) : null;
    });
  }

  async deleteNumber(tenant: string, number: string) {
    return this.tx(tenant, async (c) => ((await c.query(`DELETE FROM ivr_numbers WHERE number = $1`, [number])).rowCount ?? 0) > 0);
  }

  async flowNumbers(tenant: string, flowId: string) {
    if (!UUID_RE.test(flowId)) return [];
    return this.tx(tenant, async (c) =>
      (await c.query(`SELECT number FROM ivr_numbers WHERE flow_id = $1 ORDER BY number`, [flowId])).rows.map((r) => r.number as string),
    );
  }

  // ---------- post-call CSAT surveys (054) ----------
  async listSurveys(tenant: string) {
    return this.tx(tenant, async (c) => (await c.query(`SELECT ${SURVEY_COLS} FROM csat_surveys ORDER BY flow_id`)).rows.map(toSurvey));
  }

  async getSurvey(tenant: string, flowId: string) {
    if (!UUID_RE.test(flowId)) return null;
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ${SURVEY_COLS} FROM csat_surveys WHERE flow_id = $1`, [flowId]);
      return r.rows[0] ? toSurvey(r.rows[0]) : null;
    });
  }

  async putSurvey(tenant: string, flowId: string, input: SurveyInput, actor: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `INSERT INTO csat_surveys (tenant_id, flow_id, enabled, campaign_slug, transfer_alias, questions, store_abandoned,
                                   webhook_enabled, webhook_url, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
         ON CONFLICT (tenant_id, flow_id) DO UPDATE SET enabled = EXCLUDED.enabled, campaign_slug = EXCLUDED.campaign_slug,
           transfer_alias = EXCLUDED.transfer_alias, questions = EXCLUDED.questions, store_abandoned = EXCLUDED.store_abandoned,
           webhook_enabled = EXCLUDED.webhook_enabled, webhook_url = EXCLUDED.webhook_url, updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING ${SURVEY_COLS}, (xmax = 0) AS created`,
        [tenant, flowId, input.enabled, input.campaign_slug, input.transfer_alias, JSON.stringify(input.questions),
         input.store_abandoned, input.webhook_enabled, input.webhook_url, actor],
      );
      const { created, ...row } = r.rows[0];
      return { record: toSurvey(row), created: Boolean(created) };
    });
  }

  async deleteSurvey(tenant: string, flowId: string) {
    if (!UUID_RE.test(flowId)) return false;
    return this.tx(tenant, async (c) => ((await c.query(`DELETE FROM csat_surveys WHERE flow_id = $1`, [flowId])).rowCount ?? 0) > 0);
  }

  async listSurveyResponses(tenant: string, flowId: string, q: SurveyResponseQuery) {
    if (!UUID_RE.test(flowId)) return [];
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `SELECT doc FROM csat_responses_export
          WHERE flow_id = $1 AND ($2::timestamptz IS NULL OR started_at >= $2) AND ($3::timestamptz IS NULL OR started_at < $3)
            AND ($4::text IS NULL OR status = $4)
            AND ($5::timestamptz IS NULL OR (started_at, (doc->>'id')::uuid) > ($5, $6::uuid))
          ORDER BY started_at, (doc->>'id')::uuid LIMIT $7`,
        [flowId, q.from ?? null, q.to ?? null, q.status ?? null, q.after?.[0] ?? null, q.after?.[1] ?? null, q.limit],
      );
      return r.rows.map((x) => x.doc as SurveyResponseDoc);
    });
  }

  async listPrompts(tenant: string) {
    return this.tx(tenant, async (c) => (await c.query(`SELECT ${PROMPT_COLS} FROM ivr_prompts ORDER BY name, language`)).rows.map(toPrompt));
  }

  async getPromptAudio(tenant: string, name: string, language: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(`SELECT ${PROMPT_COLS}, audio FROM ivr_prompts WHERE name = $1 AND language = $2`, [name, language]);
      if (!r.rows[0]) return null;
      const { audio, ...meta } = r.rows[0];
      return { meta: toPrompt(meta), audio: audio as Buffer };
    });
  }

  async putPrompt(tenant: string, input: PromptInput, actor: string) {
    return this.tx(tenant, async (c) => {
      const r = await c.query(
        `INSERT INTO ivr_prompts (tenant_id, name, language, description, audio, sample_rate, duration_ms, sha256, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
         ON CONFLICT (tenant_id, name, language) DO UPDATE
           SET description = EXCLUDED.description, audio = EXCLUDED.audio, sample_rate = EXCLUDED.sample_rate,
               duration_ms = EXCLUDED.duration_ms, sha256 = EXCLUDED.sha256, updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING ${PROMPT_COLS}`,
        [tenant, input.name, input.language, input.description, input.audio, input.sample_rate, input.duration_ms, input.sha256, actor],
      );
      return toPrompt(r.rows[0]);
    });
  }

  async deletePrompt(tenant: string, name: string, language: string) {
    return this.tx(tenant, async (c) => ((await c.query(`DELETE FROM ivr_prompts WHERE name = $1 AND language = $2`, [name, language])).rowCount ?? 0) > 0);
  }
}
