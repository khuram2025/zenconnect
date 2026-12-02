import type { EmergencyConfig } from "../flow/types.js";
import type { Issue } from "../validator/issues.js";

export interface GenerateRequest {
  /** The admin's plain-language description of the call flow. */
  prompt: string;
  /** Languages the flow must speak; detected from the prompt when absent. */
  languages?: string[];
  tenant_id?: string;
  correlation_id?: string;
  context?: GenerateContext;
}

export interface GenerateContext {
  /** Queues, extensions and agent profiles that already exist, so the draft can use real names. */
  queues?: string[];
  extensions?: string[];
  agents?: string[];
  /** IANA zone for business hours, e.g. "Asia/Dubai". */
  timezone?: string;
  /** The tenant's emergency rules pack. Always overrides whatever a model writes. */
  emergency?: EmergencyConfig;
}

/** Feedback for a repair round: the previous draft and what the validator found. */
export interface RepairInput {
  previous: unknown;
  issues: Issue[];
}

export interface GeneratorOutput {
  flow: unknown;
  /** Assumptions and things the admin should check, in plain language. */
  notes: string[];
  /** Model usage reported by the gateway, if any. */
  usage?: { input_tokens?: number; output_tokens?: number; model?: string };
}

/**
 * Turns a prompt into a draft flow. Implementations: the rule-based mock
 * (no model, always available) and the AI gateway client.
 */
export interface FlowGenerator {
  readonly name: string;
  generate(req: GenerateRequest, repair?: RepairInput): Promise<GeneratorOutput>;
}

export const DEFAULT_EMERGENCY: EmergencyConfig = {
  pack: "default",
  numbers: ["112", "911", "999"],
  destination: "112",
};
