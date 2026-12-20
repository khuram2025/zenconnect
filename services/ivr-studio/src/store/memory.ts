// In-process store for local development and tests. Not durable.

import { randomUUID } from "node:crypto";
import { inlineSchedules, scheduleRefs } from "../flow/refs.js";
import type { Flow } from "../flow/types.js";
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

const now = () => new Date().toISOString();
const clone = <T>(v: T): T => structuredClone(v);

export class MemoryFlowStore implements FlowStore {
  readonly kind = "memory";
  private flows = new Map<string, FlowRecord>();
  private versions = new Map<string, FlowVersion[]>();
  private schedules = new Map<string, ScheduleRecord>();
  private prompts = new Map<string, { meta: PromptMeta; audio: Buffer }>();
  /** key tenant\u0000number. Only IVR numbers are known here: clashes with queues, extensions and groups
   * are checked by PostgreSQL (044 zc_dial_number_guard). */
  private numbers = new Map<string, IvrNumberRecord>();
  /** key tenant\u0000flow_id (054) */
  private surveys = new Map<string, SurveyRecord>();
  /** Finished survey documents; only the phone system writes them (csat_record), tests add them here. */
  readonly surveyResponses: Array<SurveyResponseDoc & { tenant_id: string; flow_id: string }> = [];

  async ping() {}
  async close() {}

  private own(tenant: string, id: string) {
    const f = this.flows.get(id);
    return f && f.tenant_id === tenant ? f : undefined;
  }

  async listFlows(tenant: string, q: ListQuery): Promise<Page<FlowRecord>> {
    const after = decodeCursor(q.cursor);
    const needle = q.q?.toLowerCase();
    const all = [...this.flows.values()]
      .filter((f) => f.tenant_id === tenant && (!needle || f.name.toLowerCase().includes(needle)))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .filter((f) => !after || f.name > after[0] || (f.name === after[0] && f.id > after[1]));
    const items = all.slice(0, q.limit);
    const last = items[items.length - 1];
    return { items: clone(items), next_cursor: all.length > q.limit && last ? encodeCursor(last.name, last.id) : null };
  }

  async createFlow(tenant: string, input: { name: string; description?: string | null }, actor: string) {
    if ([...this.flows.values()].some((f) => f.tenant_id === tenant && f.name === input.name))
      throw new ConflictError(`A flow named "${input.name}" already exists.`, "flow_exists");
    const t = now();
    const f: FlowRecord = {
      id: randomUUID(),
      tenant_id: tenant,
      name: input.name,
      description: input.description ?? null,
      latest_version: 0,
      published_version: null,
      published_at: null,
      published_by: null,
      created_by: actor,
      created_at: t,
      updated_at: t,
    };
    this.flows.set(f.id, f);
    this.versions.set(f.id, []);
    return clone(f);
  }

  async getFlow(tenant: string, id: string) {
    const f = this.own(tenant, id);
    return f ? clone(f) : null;
  }

  async updateFlow(tenant: string, id: string, patch: { name?: string; description?: string | null }) {
    const f = this.own(tenant, id);
    if (!f) return null;
    if (patch.name !== undefined && patch.name !== f.name && [...this.flows.values()].some((o) => o.tenant_id === tenant && o.name === patch.name))
      throw new ConflictError(`A flow named "${patch.name}" already exists.`, "flow_exists");
    if (patch.name !== undefined) f.name = patch.name;
    if (patch.description !== undefined) f.description = patch.description;
    f.updated_at = now();
    return clone(f);
  }

  async deleteFlow(tenant: string, id: string) {
    if (!this.own(tenant, id)) return false;
    if ((await this.flowNumbers(tenant, id)).length) throw new ConflictError("IVR numbers still run this flow.", "flow_has_numbers");
    this.flows.delete(id);
    this.versions.delete(id);
    this.surveys.delete(`${tenant}\u0000${id}`); // 054: ON DELETE CASCADE
    return true;
  }

  async addVersion(tenant: string, id: string, v: NewVersion, actor: string) {
    const f = this.own(tenant, id);
    if (!f) return null;
    f.latest_version += 1;
    f.updated_at = now();
    const row: FlowVersion = { flow_id: id, tenant_id: tenant, version: f.latest_version, ...clone(v), created_by: actor, created_at: f.updated_at };
    this.versions.get(id)!.push(row);
    return clone(row);
  }

  async listVersions(tenant: string, id: string): Promise<FlowVersionMeta[]> {
    if (!this.own(tenant, id)) return [];
    return this.versions
      .get(id)!
      .map(({ definition: _d, ...m }) => clone(m))
      .reverse();
  }

  async getVersion(tenant: string, id: string, version: number) {
    if (!this.own(tenant, id)) return null;
    const v = this.versions.get(id)!.find((x) => x.version === version);
    return v ? clone(v) : null;
  }

  async publish(tenant: string, id: string, version: number, actor: string) {
    const f = this.own(tenant, id);
    if (!f || !this.versions.get(id)!.some((x) => x.version === version)) return null;
    f.published_version = version;
    f.published_at = now();
    f.published_by = actor;
    f.updated_at = f.published_at;
    return clone(f);
  }

  async runtimeFlow(tenant: string, id: string): Promise<RuntimeFlow | null> {
    const f = this.own(tenant, id);
    if (!f || f.published_version === null) return null;
    const v = this.versions.get(id)!.find((x) => x.version === f.published_version)!;
    const { flow } = inlineSchedules(clone(v.definition) as Flow, (sid) => {
      const r = this.schedules.get(sid);
      return r && r.tenant_id === tenant ? r : undefined;
    });
    const used = new Set<string>();
    for (const n of (flow as Flow).nodes ?? [])
      for (const p of ["prompt", "retry_prompt", "no_input_prompt", "invalid_prompt"] as const) {
        const a = (n as unknown as Record<string, { audio?: Record<string, string> } | undefined>)[p]?.audio;
        if (a && typeof a === "object") for (const [lang, name] of Object.entries(a)) used.add(`${lang}\u0000${name}`);
      }
    const prompts = [...this.prompts.values()]
      .filter((p) => p.meta.tenant_id === tenant && used.has(`${p.meta.language}\u0000${p.meta.name}`))
      .map((p) => ({ name: p.meta.name, language: p.meta.language, sha256: p.meta.sha256 }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.language.localeCompare(b.language));
    return { tenant_id: tenant, flow_id: id, version: f.published_version, published_at: f.published_at, definition: flow, prompts };
  }

  // ---------- shared schedules ----------
  private ownSchedule(tenant: string, id: string) {
    const r = this.schedules.get(id);
    return r && r.tenant_id === tenant ? r : undefined;
  }

  async listSchedules(tenant: string) {
    return clone([...this.schedules.values()].filter((r) => r.tenant_id === tenant).sort((a, b) => a.name.localeCompare(b.name)));
  }

  async getSchedule(tenant: string, id: string) {
    const r = this.ownSchedule(tenant, id);
    return r ? clone(r) : null;
  }

  async createSchedule(tenant: string, input: ScheduleInput, actor: string) {
    if ([...this.schedules.values()].some((r) => r.tenant_id === tenant && r.name === input.name))
      throw new ConflictError(`A schedule named "${input.name}" already exists.`, "schedule_exists");
    const t = now();
    const r: ScheduleRecord = { id: randomUUID(), tenant_id: tenant, ...clone(input), override: null, created_by: actor, updated_by: actor, created_at: t, updated_at: t };
    this.schedules.set(r.id, r);
    return clone(r);
  }

  async updateSchedule(tenant: string, id: string, input: ScheduleInput, actor: string) {
    const r = this.ownSchedule(tenant, id);
    if (!r) return null;
    if ([...this.schedules.values()].some((o) => o.tenant_id === tenant && o.id !== id && o.name === input.name))
      throw new ConflictError(`A schedule named "${input.name}" already exists.`, "schedule_exists");
    Object.assign(r, clone(input), { updated_by: actor, updated_at: now() });
    return clone(r);
  }

  async setOverride(tenant: string, id: string, override: ScheduleRecord["override"], actor: string) {
    const r = this.ownSchedule(tenant, id);
    if (!r) return null;
    Object.assign(r, { override: clone(override), updated_by: actor, updated_at: now() });
    return clone(r);
  }

  async deleteSchedule(tenant: string, id: string) {
    if (!this.ownSchedule(tenant, id)) return false;
    this.schedules.delete(id);
    return true;
  }

  async scheduleUses(tenant: string, id: string): Promise<ScheduleUse[]> {
    const out: ScheduleUse[] = [];
    for (const f of this.flows.values()) {
      if (f.tenant_id !== tenant) continue;
      const vs = this.versions.get(f.id)!.filter((v) => v.version === f.latest_version || v.version === f.published_version);
      if (vs.some((v) => scheduleRefs(v.definition).includes(id))) out.push({ flow_id: f.id, name: f.name });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------- dialable numbers ----------
  async listNumbers(tenant: string) {
    return [...this.numbers.values()].filter((n) => n.tenant_id === tenant)
      .sort((a, b) => a.number.localeCompare(b.number))
      .map((n) => {
        const flow = this.own(tenant, n.flow_id);
        return { ...clone(n), flow_name: flow?.name ?? null, published: flow?.published_version != null };
      });
  }

  async getNumber(tenant: string, number: string) {
    const n = this.numbers.get(`${tenant}\u0000${number}`);
    return n ? clone(n) : null;
  }

  async putNumber(tenant: string, number: string, input: IvrNumberInput, actor: string) {
    if (/^(30[0-9]{2}|70[0-9]{2}|9196|9300)$/.test(number))
      throw new ConflictError(`Number ${number} is reserved by the phone system (30xx conference, 70xx park, 9196, 9300).`, "number_reserved");
    if (!this.own(tenant, input.flow_id)) throw new ConflictError("No such flow in this company.", "flow_not_found");
    const key = `${tenant}\u0000${number}`;
    const old = this.numbers.get(key);
    const t = now();
    const r: IvrNumberRecord = old
      ? { ...old, ...clone(input), updated_by: actor, updated_at: t }
      : { id: randomUUID(), tenant_id: tenant, number, ...clone(input), schedule_override: null, created_by: actor, updated_by: actor, created_at: t, updated_at: t };
    this.numbers.set(key, r);
    return { record: clone(r), created: !old };
  }

  async setNumberOverride(tenant: string, number: string, override: IvrNumberRecord["schedule_override"], actor: string) {
    const r = this.numbers.get(`${tenant}\u0000${number}`);
    if (!r) return null;
    Object.assign(r, { schedule_override: clone(override), updated_by: actor, updated_at: now() });
    return clone(r);
  }

  async deleteNumber(tenant: string, number: string) {
    return this.numbers.delete(`${tenant}\u0000${number}`);
  }

  async flowNumbers(tenant: string, flowId: string) {
    return [...this.numbers.values()].filter((n) => n.tenant_id === tenant && n.flow_id === flowId).map((n) => n.number).sort();
  }

  // ---------- post-call CSAT surveys (054) ----------
  async listSurveys(tenant: string) {
    return clone([...this.surveys.values()].filter((v) => v.tenant_id === tenant).sort((a, b) => a.flow_id.localeCompare(b.flow_id)));
  }

  async getSurvey(tenant: string, flowId: string) {
    const v = this.surveys.get(`${tenant}\u0000${flowId}`);
    return v ? clone(v) : null;
  }

  async putSurvey(tenant: string, flowId: string, input: SurveyInput, actor: string) {
    if (!this.own(tenant, flowId)) throw new ConflictError("No such flow in this company.", "flow_not_found");
    if (input.transfer_alias && [...this.surveys.values()].some((v) => v.tenant_id === tenant && v.flow_id !== flowId && v.transfer_alias === input.transfer_alias))
      throw new ConflictError("Another survey of this company already uses that transfer alias.", "alias_in_use");
    const key = `${tenant}\u0000${flowId}`;
    const old = this.surveys.get(key);
    const t = now();
    const r: SurveyRecord = { tenant_id: tenant, flow_id: flowId, ...clone(input), updated_by: actor, created_at: old?.created_at ?? t, updated_at: t };
    this.surveys.set(key, r);
    return { record: clone(r), created: !old };
  }

  async deleteSurvey(tenant: string, flowId: string) {
    return this.surveys.delete(`${tenant}\u0000${flowId}`);
  }

  async listSurveyResponses(tenant: string, flowId: string, q: SurveyResponseQuery) {
    const key = (d: SurveyResponseDoc) => `${d.started_at}\u0000${d.id}`;
    return clone(
      this.surveyResponses
        .filter((d) => d.tenant_id === tenant && d.flow_id === flowId)
        .filter((d) => (!q.from || d.started_at >= q.from) && (!q.to || d.started_at < q.to) && (!q.status || d.status === q.status))
        .filter((d) => !q.after || key(d) > `${q.after[0]}\u0000${q.after[1]}`)
        .sort((a, b) => key(a).localeCompare(key(b)))
        .slice(0, q.limit),
    );
  }

  async listPrompts(tenant: string) {
    return clone(
      [...this.prompts.values()]
        .filter((p) => p.meta.tenant_id === tenant)
        .map((p) => p.meta)
        .sort((a, b) => a.name.localeCompare(b.name) || a.language.localeCompare(b.language)),
    );
  }

  async getPromptAudio(tenant: string, name: string, language: string) {
    const p = this.prompts.get(`${tenant}/${name}/${language}`);
    return p ? { meta: clone(p.meta), audio: Buffer.from(p.audio) } : null;
  }

  async putPrompt(tenant: string, input: PromptInput, actor: string) {
    const key = `${tenant}/${input.name}/${input.language}`;
    const old = this.prompts.get(key);
    const t = now();
    const meta: PromptMeta = {
      id: old?.meta.id ?? randomUUID(),
      tenant_id: tenant,
      name: input.name,
      language: input.language,
      description: input.description,
      sample_rate: input.sample_rate,
      duration_ms: input.duration_ms,
      size_bytes: input.audio.length,
      sha256: input.sha256,
      created_by: old?.meta.created_by ?? actor,
      updated_by: actor,
      created_at: old?.meta.created_at ?? t,
      updated_at: t,
    };
    this.prompts.set(key, { meta, audio: Buffer.from(input.audio) });
    return clone(meta);
  }

  async deletePrompt(tenant: string, name: string, language: string) {
    return this.prompts.delete(`${tenant}/${name}/${language}`);
  }
}
