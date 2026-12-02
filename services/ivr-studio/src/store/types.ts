// Flow storage. A flow is a named record per tenant; each save adds an
// immutable, numbered version. Publishing points the flow at one version, and
// rolling back is publishing an earlier one.

export interface FlowRecord {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  latest_version: number;
  published_version: number | null;
  published_at: string | null;
  published_by: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface FlowVersion {
  flow_id: string;
  tenant_id: string;
  version: number;
  definition: unknown;
  validation_ok: boolean;
  errors: number;
  warnings: number;
  change_summary: string | null;
  created_by: string;
  created_at: string;
}

export type FlowVersionMeta = Omit<FlowVersion, "definition">;

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface ListQuery {
  limit: number;
  cursor?: string;
  q?: string;
}

export interface NewVersion {
  definition: unknown;
  validation_ok: boolean;
  errors: number;
  warnings: number;
  change_summary: string | null;
}

export class ConflictError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export interface FlowStore {
  readonly kind: string;
  ping(): Promise<void>;
  listFlows(tenant: string, q: ListQuery): Promise<Page<FlowRecord>>;
  createFlow(tenant: string, input: { name: string; description?: string | null }, actor: string): Promise<FlowRecord>;
  getFlow(tenant: string, id: string): Promise<FlowRecord | null>;
  updateFlow(tenant: string, id: string, patch: { name?: string; description?: string | null }): Promise<FlowRecord | null>;
  deleteFlow(tenant: string, id: string): Promise<boolean>;
  addVersion(tenant: string, id: string, v: NewVersion, actor: string): Promise<FlowVersion | null>;
  listVersions(tenant: string, id: string): Promise<FlowVersionMeta[]>;
  getVersion(tenant: string, id: string, version: number): Promise<FlowVersion | null>;
  publish(tenant: string, id: string, version: number, actor: string): Promise<FlowRecord | null>;
  close(): Promise<void>;
}

export const encodeCursor = (name: string, id: string) => Buffer.from(JSON.stringify([name, id])).toString("base64url");
export function decodeCursor(c: string | undefined): [string, string] | undefined {
  if (!c) return undefined;
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "string")) return v as [string, string];
  } catch {
    /* fall through */
  }
  throw new RangeError("invalid cursor");
}
