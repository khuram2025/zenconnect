// Flow storage. A flow is a named record per tenant; each save adds an
// immutable, numbered version. Publishing points the flow at one version, and
// rolling back is publishing an earlier one.

import type { Holiday, ScheduleOverride, ScheduleWindow } from "../flow/types.js";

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

export interface ScheduleRecord {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  timezone: string;
  weekly: ScheduleWindow[];
  holidays: Holiday[];
  override: (ScheduleOverride & { set_by?: string; set_at?: string }) | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface ScheduleInput {
  name: string;
  description: string | null;
  timezone: string;
  weekly: ScheduleWindow[];
  holidays: Holiday[];
}

export interface PromptMeta {
  id: string;
  tenant_id: string;
  name: string;
  language: string;
  description: string | null;
  sample_rate: number;
  duration_ms: number;
  size_bytes: number;
  sha256: string;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface PromptInput {
  name: string;
  language: string;
  description: string | null;
  audio: Buffer;
  sample_rate: number;
  duration_ms: number;
  sha256: string;
}

/** What the call runtime gets (ivr_published_flow() in migration 018). */
export interface RuntimeFlow {
  tenant_id: string;
  flow_id: string;
  version: number;
  published_at: string | null;
  definition: unknown;
  prompts: Array<{ name: string; language: string; sha256: string }>;
}

/** A dialable IVR number (migration 044, docs/ivr-numbers.md). */
export interface IvrNumberRecord {
  id: string;
  tenant_id: string;
  /** Four digits; may be inside the queue range 8000-8099. */
  number: string;
  flow_id: string;
  /** Node to start at (a submenu); null = the flow's start. */
  start_node: string | null;
  /** Language to start in; null = the caller's earlier choice, else the flow's default. */
  language: string | null;
  name: string | null;
  enabled: boolean;
  schedule_override: (ScheduleOverride & { set_by?: string; set_at?: string }) | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

/** Post-call CSAT survey settings of one flow (migration 054, docs/csat-and-cdr-export.md). */
export interface SurveyQuestion {
  node: string;
  tag: string;
}

export interface SurveyInput {
  enabled: boolean;
  campaign_slug: string;
  transfer_alias: string | null;
  questions: SurveyQuestion[];
  store_abandoned: boolean;
  webhook_enabled: boolean;
  webhook_url: string | null;
}

export interface SurveyRecord extends SurveyInput {
  tenant_id: string;
  flow_id: string;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

/** A finished survey as exported (schema zenconnect.csat/v1, csat_export_doc() in 054). */
export interface SurveyResponseDoc {
  schema: "zenconnect.csat/v1";
  id: string;
  call_id: string;
  status: "completed" | "abandoned";
  started_at: string;
  [k: string]: unknown;
}

export interface SurveyResponseQuery {
  from?: string;
  to?: string;
  status?: "completed" | "abandoned";
  limit: number;
  /** cursor: [started_at, id] of the last row of the previous page */
  after?: [string, string];
}

export interface IvrNumberInput {
  flow_id: string;
  start_node: string | null;
  language: string | null;
  name: string | null;
  enabled: boolean;
}

/** A flow whose latest or published version points at a shared schedule. */
export interface ScheduleUse {
  flow_id: string;
  name: string;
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
  /** The published version with shared schedules inlined; null if nothing is published. */
  runtimeFlow(tenant: string, id: string): Promise<RuntimeFlow | null>;

  listSchedules(tenant: string): Promise<ScheduleRecord[]>;
  getSchedule(tenant: string, id: string): Promise<ScheduleRecord | null>;
  createSchedule(tenant: string, input: ScheduleInput, actor: string): Promise<ScheduleRecord>;
  updateSchedule(tenant: string, id: string, input: ScheduleInput, actor: string): Promise<ScheduleRecord | null>;
  setOverride(tenant: string, id: string, override: ScheduleRecord["override"], actor: string): Promise<ScheduleRecord | null>;
  deleteSchedule(tenant: string, id: string): Promise<boolean>;
  /** Flows whose latest or published version refers to the schedule. */
  scheduleUses(tenant: string, id: string): Promise<ScheduleUse[]>;

  listNumbers(tenant: string): Promise<Array<IvrNumberRecord & { flow_name: string | null; published: boolean }>>;
  getNumber(tenant: string, number: string): Promise<IvrNumberRecord | null>;
  /** Create or replace; the override is kept. ConflictError number_in_use / number_reserved. */
  putNumber(tenant: string, number: string, input: IvrNumberInput, actor: string): Promise<{ record: IvrNumberRecord; created: boolean }>;
  setNumberOverride(tenant: string, number: string, override: IvrNumberRecord["schedule_override"], actor: string): Promise<IvrNumberRecord | null>;
  deleteNumber(tenant: string, number: string): Promise<boolean>;
  /** Numbers that run this flow. */
  flowNumbers(tenant: string, flowId: string): Promise<string[]>;

  listSurveys(tenant: string): Promise<SurveyRecord[]>;
  getSurvey(tenant: string, flowId: string): Promise<SurveyRecord | null>;
  /** Create or replace. ConflictError alias_in_use when another survey of the company has the alias. */
  putSurvey(tenant: string, flowId: string, input: SurveyInput, actor: string): Promise<{ record: SurveyRecord; created: boolean }>;
  deleteSurvey(tenant: string, flowId: string): Promise<boolean>;
  /** Finished surveys of a flow (completed / abandoned), oldest first. */
  listSurveyResponses(tenant: string, flowId: string, q: SurveyResponseQuery): Promise<SurveyResponseDoc[]>;

  listPrompts(tenant: string): Promise<PromptMeta[]>;
  getPromptAudio(tenant: string, name: string, language: string): Promise<{ meta: PromptMeta; audio: Buffer } | null>;
  putPrompt(tenant: string, input: PromptInput, actor: string): Promise<PromptMeta>;
  deletePrompt(tenant: string, name: string, language: string): Promise<boolean>;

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
