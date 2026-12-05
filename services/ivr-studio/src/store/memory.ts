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
  type ListQuery,
  type NewVersion,
  type Page,
  type PromptInput,
  type PromptMeta,
  type RuntimeFlow,
  type ScheduleInput,
  type ScheduleRecord,
  type ScheduleUse,
} from "./types.js";

const now = () => new Date().toISOString();
const clone = <T>(v: T): T => structuredClone(v);

export class MemoryFlowStore implements FlowStore {
  readonly kind = "memory";
  private flows = new Map<string, FlowRecord>();
  private versions = new Map<string, FlowVersion[]>();
  private schedules = new Map<string, ScheduleRecord>();
  private prompts = new Map<string, { meta: PromptMeta; audio: Buffer }>();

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
    this.flows.delete(id);
    this.versions.delete(id);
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
      for (const p of ["prompt", "retry_prompt"] as const) {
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

  // ---------- prompts ----------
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
