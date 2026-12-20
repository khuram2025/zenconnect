// ZenConnect IVR flow definition, version 1.
//
// A flow is a directed graph of typed nodes. Every node names the nodes that
// follow it through "ports" (next, on_failure, options, outcomes, ...). The
// same JSON is produced by the prompt-to-flow generator, edited by the visual
// builder, checked by the validator, run by the simulator and stored as an
// immutable version. Field names are snake_case (ADR 0003).
//
// The telephony build binds this format to FreeSWITCH later; nothing here
// executes on a real call.

export const SCHEMA_VERSION = "zenconnect.ivr/v1" as const;

export const NODE_TYPES = [
  "answer",
  "play",
  "collect_dtmf",
  "condition",
  "route",
  "ai_agent",
  "http_tool",
  "transfer",
  "hangup",
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

/** Language code such as "en" or "ar" (BCP 47 primary tag, optional region). */
export type Lang = string;

/**
 * What the caller hears. `say` is text for text-to-speech, `audio` a stored
 * recording reference, each keyed by language. Text may use {{variable}}.
 */
export interface Prompt {
  say?: Record<Lang, string>;
  audio?: Record<Lang, string>;
}

export interface UiPosition {
  x: number;
  y: number;
}

interface NodeBase {
  id: string;
  type: NodeType;
  label?: string;
  /** Canvas position for the visual builder; ignored by everything else. */
  ui?: UiPosition;
}

export interface AnswerNode extends NodeBase {
  type: "answer";
  next: string;
}

export interface PlayNode extends NodeBase {
  type: "play";
  prompt: Prompt;
  next: string;
}

/** A menu choice: where to go, and variables to set (e.g. language = "ar"). */
export interface MenuOption {
  next: string;
  set?: Record<string, string>;
}

/**
 * Collect DTMF digits. Two modes:
 *  - "menu": the digits pick one of `options`.
 *  - "input": the digits are stored in `save_as` and the call goes to `next`.
 * Timeouts and invalid input re-prompt up to `max_attempts`, then go to
 * `on_failure`. Re-prompting is built in so flows never need a hand-made
 * retry loop.
 */
export interface CollectDtmfNode extends NodeBase {
  type: "collect_dtmf";
  mode: "menu" | "input";
  prompt: Prompt;
  /** Played before the prompt on the second and later attempts. */
  retry_prompt?: Prompt;
  /** Played (instead of retry_prompt) before the next attempt after an attempt with no key. */
  no_input_prompt?: Prompt;
  /** Played (instead of retry_prompt) before the next attempt after keys that were not valid. */
  invalid_prompt?: Prompt;
  min_digits: number;
  max_digits: number;
  /** Wait for the first digit, in milliseconds. */
  timeout_ms: number;
  /** Ends input early, usually "#". */
  terminator?: string;
  max_attempts: number;
  /** Stop after this many attempts with no key (default max_attempts). */
  max_no_input?: number;
  /** Stop after this many invalid attempts (default max_attempts). */
  max_invalid?: number;
  on_failure: string;
  /** Where to go when the attempts end and the last one had no key (default on_failure). */
  on_no_input?: string;
  /** Where to go when the attempts end and the last one was invalid (default on_failure). */
  on_invalid?: string;
  /** Older name for on_no_input, still read for flows saved before it existed. */
  on_timeout?: string;
  options?: Record<string, MenuOption>;
  save_as?: string;
  /** Regular expression the input must match (input mode). */
  pattern?: string;
  next?: string;
  /**
   * Payment card numbers, CVV, PINs. Sensitive digits are masked in traces,
   * never sent to AI nodes and never spoken back (PCI DSS).
   */
  sensitive?: boolean;
  /**
   * Menu mode only: the caller may dial an internal extension instead of a
   * menu key. Digits that are not an option and match ^[0-9]{3,6}$ ring that
   * extension for `timeout_s`, then go to `on_failure`.
   */
  direct_dial?: DirectDial;
  /** How long to wait for another digit once one has been pressed (default 2000). */
  inter_digit_timeout_ms?: number;
}

export interface DirectDial {
  timeout_s: number;
  on_failure: string;
}

export type ConditionOp = "eq" | "neq" | "in" | "exists" | "not_exists" | "gt" | "lt" | "matches";

export type Condition =
  | { var: string; op: ConditionOp; value?: string | number | boolean | Array<string | number> }
  /** "closed" is true on holidays too; "holiday" only on holidays (and closed_dates). */
  | { schedule: string; is: "open" | "closed" | "holiday" }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

export interface ConditionBranch {
  when: Condition;
  next: string;
}

/** First matching branch wins; `else` is required so there is never a dead end. */
export interface ConditionNode extends NodeBase {
  type: "condition";
  branches: ConditionBranch[];
  else: string;
}

export type RouteTarget =
  | { kind: "queue"; queue: string }
  | { kind: "extension"; extension: string }
  /** Straight to the mailbox of this extension. */
  | { kind: "voicemail"; extension: string };

/**
 * Hand the call to a queue or extension. On success the call leaves the flow.
 * `on_failure` (queue closed or full, extension busy or unanswered) is required.
 */
export interface RouteNode extends NodeBase {
  type: "route";
  target: RouteTarget;
  /** How long to ring an extension or wait in queue before failing over. */
  timeout_s: number;
  /** 0 (normal) to 9 (highest), as the ACD takes it (ADR 0005). */
  priority?: number;
  /** ACD skills the agent must have, e.g. ["lang_ar"] (queue targets only). */
  required_skills?: string[];
  /** Caller intent passed to the ACD and shown to the agent, e.g. "lost_card". */
  intent?: string;
  /**
   * Queue targets: after timeout_s in the queue, ring this extension (or leave a
   * message in its mailbox) instead of coming back to on_failure. The 3CX
   * "destination if no answer".
   */
  timeout_target?: { kind: "extension" | "voicemail"; extension: string };
  /**
   * Queue targets: let the queue's own overflow (set on the queue in the ACD)
   * decide when the queue is full, switched off or has nobody logged in, and
   * after timeout_s. on_failure is then used only when the queue has no overflow.
   */
  use_queue_overflow?: boolean;
  on_failure: string;
}

/**
 * A conversational AI agent. The agent ends with one of `outcomes`; the
 * runtime picks the matching next node. The gateway and model are configured
 * on the agent profile, not here. A caller who asks for emergency help is
 * always sent to the flow's emergency destination by the runtime.
 */
export interface AiAgentNode extends NodeBase {
  type: "ai_agent";
  /** Agent profile id (persona, model profile, tools, guardrails). */
  agent: string;
  instructions?: string;
  /** "caller" follows the language variable; otherwise a fixed language. */
  language?: "caller" | Lang;
  max_turns: number;
  timeout_s: number;
  /** Variables the agent may set, e.g. "intent", "account_verified". */
  outputs?: string[];
  /** Variables the agent may read. Sensitive variables are refused. */
  inputs?: string[];
  outcomes: Record<string, string>;
  on_error: string;
}

/**
 * Call an HTTP API (CRM lookup, verification, ticket). 2xx goes to `next`,
 * anything else (including timeout) to `on_error`. The response body (JSON)
 * is stored in `save_as` and can be read as {{save_as.field}}.
 */
export interface HttpToolNode extends NodeBase {
  type: "http_tool";
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeout_ms: number;
  save_as?: string;
  next: string;
  on_error: string;
}

/** Transfer to an outside number or SIP URI. */
export interface TransferNode extends NodeBase {
  type: "transfer";
  to: string;
  timeout_s: number;
  on_failure: string;
}

export interface HangupNode extends NodeBase {
  type: "hangup";
  reason?: string;
}

export type FlowNode =
  | AnswerNode
  | PlayNode
  | CollectDtmfNode
  | ConditionNode
  | RouteNode
  | AiAgentNode
  | HttpToolNode
  | TransferNode
  | HangupNode;

export interface ScheduleWindow {
  /** mon, tue, wed, thu, fri, sat, sun */
  days: string[];
  /** "HH:MM", 24-hour, local to the schedule's timezone. */
  open: string;
  close: string;
}

export interface TimeRange {
  open: string;
  close: string;
}

/**
 * A day (or run of days) off. Without `hours` the business is closed all day;
 * with `hours` it opens only then (e.g. a half day before a holiday).
 */
export interface Holiday {
  name: string;
  /** "YYYY-MM-DD", first day. */
  date: string;
  /** "YYYY-MM-DD", last day (inclusive). Defaults to `date`. */
  end_date?: string;
  /** "yearly" repeats on the same month and day every year. */
  recurring?: "yearly";
  hours?: TimeRange[];
}

/** A manual switch that beats the weekly hours and holidays until `until` (or until removed). */
export interface ScheduleOverride {
  mode: "open" | "closed" | "holiday";
  /** RFC 3339. Absent: on from now. A future time schedules the override. */
  from?: string;
  /** RFC 3339. Absent: stays on until someone turns it off. */
  until?: string;
  reason?: string;
}

export interface Schedule {
  /** IANA zone, e.g. "Asia/Dubai". */
  timezone: string;
  weekly: ScheduleWindow[];
  /** "YYYY-MM-DD" dates that are closed all day. */
  closed_dates?: string[];
  holidays?: Holiday[];
  override?: ScheduleOverride;
  /**
   * Id of a shared business-hours schedule of the tenant. When set, the
   * service and the runtime use that schedule's current hours, holidays and
   * override; the other fields here are a snapshot taken when the flow was saved.
   */
  ref?: string;
  /** Name of the shared schedule (informational). */
  ref_name?: string;
}

export type ScheduleState = "open" | "closed" | "holiday";

/**
 * Emergency numbers bypass the IVR: whatever node the caller is in, dialling
 * one of `numbers` goes straight to `destination`. This is a platform
 * invariant; the validator refuses a flow without it.
 */
export interface EmergencyConfig {
  /** Country rules pack the numbers came from, e.g. "default", "ae", "us". */
  pack: string;
  numbers: string[];
  destination: string;
}

export interface VariableDecl {
  description?: string;
  sensitive?: boolean;
  default?: string;
}

/** A scripted call for the simulator; stored with the flow and run before publish. */
export interface FlowTest {
  name: string;
  scenario: SimScenario;
  expect: {
    outcome?: SimOutcome;
    end_node?: string;
    visits?: string[];
    target?: string;
  };
}

export interface Flow {
  schema_version: typeof SCHEMA_VERSION;
  name: string;
  description?: string;
  languages: Lang[];
  default_language: Lang;
  start: string;
  emergency: EmergencyConfig;
  schedules?: Record<string, Schedule>;
  /** Text-to-speech voice per language, honoured when the runtime has it. */
  voice?: Record<Lang, string>;
  variables?: Record<string, VariableDecl>;
  nodes: FlowNode[];
  tests?: FlowTest[];
  meta?: {
    generated_by?: string;
    prompt?: string;
    [k: string]: unknown;
  };
}

// ---------- simulator contract (shared with tests stored in flows) ----------

/** One thing the simulated caller or the outside world does, consumed in order. */
export type SimEvent =
  | { dtmf: string }
  | { no_input: true }
  | { agent_outcome: string; set?: Record<string, string> }
  | { agent_error: true }
  | { http_status: number; body?: unknown }
  | { http_error: "timeout" | "connection" }
  | { route_result: "answered" | "failed" };

export interface SimScenario {
  caller_number?: string;
  /** RFC 3339 time of the call; drives schedule conditions. */
  now?: string;
  /**
   * Force a schedule's state ("open", "closed", "holiday") whatever the time.
   * Tests of flows that use shared schedules use this so they keep passing
   * when the hours change.
   */
  schedules?: Record<string, ScheduleState>;
  language?: Lang;
  vars?: Record<string, string>;
  events: SimEvent[];
}

export type SimOutcome = "hangup" | "routed" | "transferred" | "emergency" | "step_limit" | "error";

export interface Edge {
  from: string;
  to: string;
  /** Port name, e.g. "next", "on_failure", "option:1", "outcome:resolved", "branch:0", "else". */
  port: string;
}
