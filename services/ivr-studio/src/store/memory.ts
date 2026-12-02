// In-process store for local development and tests. Not durable.

import { randomUUID } from "node:crypto";
import { ConflictError, decodeCursor, encodeCursor, type FlowRecord, type FlowStore, type FlowVersion, type FlowVersionMeta, type ListQuery, type NewVersion, type Page } from "./types.js";

const now = () => new Date().toISOString();
const clone = <T>(v: T): T => structuredClone(v);

export class MemoryFlowStore implements FlowStore {
  readonly kind = "memory";
  private flows = new Map<string, FlowRecord>();
  private versions = new Map<string, FlowVersion[]>();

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
}
