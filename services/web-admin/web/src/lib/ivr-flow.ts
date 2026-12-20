// The zenconnect.ivr/v1 flow format as the console edits it (services/ivr-studio/src/flow/types.ts),
// and pure helpers for the step editor: the ports of each step, new steps, layout and templates.

export type Lang = string;
export interface Prompt { say?: Record<Lang, string>; audio?: Record<Lang, string> }
interface Base { id: string; label?: string; ui?: { x: number; y: number } }

export interface AnswerNode extends Base { type: "answer"; next: string }
export interface PlayNode extends Base { type: "play"; prompt: Prompt; next: string }
export interface MenuOption { next: string; set?: Record<string, string> }
export interface CollectNode extends Base {
  type: "collect_dtmf"; mode: "menu" | "input"; prompt: Prompt; retry_prompt?: Prompt;
  min_digits: number; max_digits: number; timeout_ms: number; terminator?: string; max_attempts: number; on_failure: string;
  options?: Record<string, MenuOption>; save_as?: string; pattern?: string; next?: string; sensitive?: boolean;
  on_no_input?: string; on_timeout?: string; on_invalid?: string; max_no_input?: number; max_invalid?: number;
  direct_dial?: { timeout_s: number; on_failure: string }; inter_digit_timeout_ms?: number;
}
export type ConditionOp = "eq" | "neq" | "in" | "exists" | "not_exists" | "gt" | "lt" | "matches";
export type Condition =
  | { var: string; op: ConditionOp; value?: string | number | boolean | Array<string | number> }
  | { schedule: string; is: "open" | "closed" | "holiday" }
  | { all: Condition[] } | { any: Condition[] } | { not: Condition };
export interface ConditionNode extends Base { type: "condition"; branches: Array<{ when: Condition; next: string }>; else: string }
export type RouteTarget = { kind: "queue"; queue: string } | { kind: "extension"; extension: string } | { kind: "voicemail"; extension: string };
export interface RouteNode extends Base { type: "route"; target: RouteTarget; timeout_s: number; priority?: number; required_skills?: string[]; intent?: string; on_failure: string }
export interface AiAgentNode extends Base {
  type: "ai_agent"; agent: string; instructions?: string; language?: string; max_turns: number; timeout_s: number;
  outputs?: string[]; inputs?: string[]; outcomes: Record<string, string>; on_error: string;
}
export interface HttpNode extends Base {
  type: "http_tool"; method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; headers?: Record<string, string>; body?: unknown;
  timeout_ms: number; save_as?: string; next: string; on_error: string;
}
export interface TransferNode extends Base { type: "transfer"; to: string; timeout_s: number; on_failure: string }
export interface HangupNode extends Base { type: "hangup"; reason?: string }
export type FlowNode = AnswerNode | PlayNode | CollectNode | ConditionNode | RouteNode | AiAgentNode | HttpNode | TransferNode | HangupNode;
export type NodeType = FlowNode["type"];

export interface ScheduleDef { timezone?: string; weekly?: Array<{ days: string[]; open: string; close: string }>; holidays?: unknown[]; ref?: string; ref_name?: string; [k: string]: unknown }
export interface FlowDef {
  schema_version: "zenconnect.ivr/v1"; name: string; description?: string; languages: Lang[]; default_language: Lang; start: string;
  emergency: { pack: string; numbers: string[]; destination: string };
  schedules?: Record<string, ScheduleDef>; voice?: Record<Lang, string>; variables?: Record<string, unknown>;
  nodes: FlowNode[]; tests?: unknown[]; meta?: Record<string, unknown>;
}

export interface Issue { severity: "error" | "warning"; code: string; path: string; message: string }
export interface ValidationResult { ok: boolean; errors: number; warnings: number; issues: Issue[] }
export interface TestRunResult { passed: number; failed: number; results: Array<{ name: string; ok: boolean; failures: string[]; result: { outcome: string; target?: string; visited_nodes?: string[] } }>; coverage: { percent: number; uncovered_nodes?: string[] } }
export interface FlowVersionMeta { version: number; validation_ok: boolean; errors: number; warnings: number; change_summary: string | null; created_by: string; created_at: string }

// ---- what each step is ----

export const STEP: Record<NodeType, { label: string; hint: string; tone: string }> = {
  answer: { label: "Answer", hint: "Picks up the call", tone: "slate" },
  play: { label: "Play message", hint: "Says text or plays a recording", tone: "sky" },
  collect_dtmf: { label: "Menu / keypad", hint: "Press 1 for…, or enter digits", tone: "violet" },
  condition: { label: "Check", hint: "Business hours, holidays or a value", tone: "amber" },
  route: { label: "Send to", hint: "Queue, extension or voicemail", tone: "emerald" },
  transfer: { label: "Forward", hint: "To an outside number", tone: "emerald" },
  http_tool: { label: "Look up data", hint: "Call your CRM or another system", tone: "indigo" },
  ai_agent: { label: "AI agent", hint: "Let an AI agent talk to the caller", tone: "fuchsia" },
  hangup: { label: "Hang up", hint: "Ends the call", tone: "rose" },
};

/** Limits of steps on live calls (phone system IVR runtime, PR 90, 2026-12-06). */
export const RUNTIME_NOTE: Partial<Record<NodeType, string>> = {
  ai_agent: "Not available on live calls yet: callers take the \"If it fails\" path until the AI voice agent is deployed.",
  http_tool: "On live calls only public internet addresses work (not localhost, private or appliance addresses), redirects are not followed and replies over 64 KB are cut off.",
};

/** flite voices the runtime honours for English; anything else uses the default voice. */
export const EN_VOICES = [
  { value: "", label: "Default voice" },
  { value: "slt", label: "slt (female, US)" },
  { value: "kal", label: "kal (male, US)" },
  { value: "rms", label: "rms (male, US)" },
  { value: "awb", label: "awb (male, Scottish)" },
];

export const LANGS = [
  { value: "en", label: "English" }, { value: "ar", label: "Arabic" }, { value: "ur", label: "Urdu" },
  { value: "hi", label: "Hindi" }, { value: "fr", label: "French" }, { value: "es", label: "Spanish" },
];
export const langLabel = (l: string) => LANGS.find((x) => x.value === l)?.label ?? l;

// ---- ports ----

export interface Port {
  key: string;
  label: string;
  target: string;
  /** Short label for the diagram's arrows. */
  short?: string;
}

const condText = (c: Condition): string => {
  if ("schedule" in c) return `${c.schedule} is ${c.is}`;
  if ("var" in c) return `${c.var} ${({ eq: "=", neq: "≠", in: "in", exists: "is set", not_exists: "is not set", gt: ">", lt: "<", matches: "matches" } as const)[c.op]}${c.value !== undefined && c.op !== "exists" && c.op !== "not_exists" ? ` ${Array.isArray(c.value) ? c.value.join(", ") : String(c.value)}` : ""}`;
  if ("all" in c) return c.all.map(condText).join(" and ");
  if ("any" in c) return c.any.map(condText).join(" or ");
  return `not (${condText(c.not)})`;
};
export const conditionText = condText;

export function portsOf(n: FlowNode): Port[] {
  switch (n.type) {
    case "answer":
    case "play":
      return [{ key: "next", label: "Then", target: n.next }];
    case "collect_dtmf": {
      const out: Port[] = [];
      if (n.mode === "menu") for (const [k, o] of Object.entries(n.options ?? {})) out.push({ key: `option:${k}`, label: `Press ${k}`, target: o.next });
      else out.push({ key: "next", label: "Digits entered", target: n.next ?? "" });
      if (n.direct_dial) out.push({ key: "direct_dial", label: "Dialled extension didn't answer", target: n.direct_dial.on_failure });
      const silence=n.on_no_input||n.on_timeout;
      if(silence)out.push({key:n.on_no_input?"on_no_input":"on_timeout",label:"No key pressed",target:silence});
      if(n.on_invalid)out.push({key:"on_invalid",label:"Invalid input",target:n.on_invalid});
      out.push({key:"on_failure",label:silence&&n.on_invalid?"Fallback":silence?"Invalid input":n.on_invalid?"No key pressed":n.mode==="menu"?"No valid choice":"No valid input",target:n.on_failure});
      return out;
    }
    case "condition":
      return [
        ...n.branches.map((b, i) => ({ key: `branch:${i}`, label: `If ${condText(b.when)}`, target: b.next, short: "schedule" in b.when ? { open: "Open", closed: "Closed", holiday: "Holiday" }[b.when.is] : undefined })),
        { key: "else", label: "Otherwise", target: n.else },
      ];
    case "route":
      return [{ key: "on_failure", label: n.target.kind === "queue" ? "Nobody answers in time" : "No answer or busy", target: n.on_failure }];
    case "transfer":
      return [{ key: "on_failure", label: "Not answered", target: n.on_failure }];
    case "http_tool":
      return [{ key: "next", label: "Success", target: n.next }, { key: "on_error", label: "Fails", target: n.on_error }];
    case "ai_agent":
      return [...Object.entries(n.outcomes).map(([k, t]) => ({ key: `outcome:${k}`, label: `Outcome "${k}"`, target: t })), { key: "on_error", label: "If it fails", target: n.on_error }];
    case "hangup":
      return [];
  }
}

/** A copy of `n` with port `key` pointing at `target`. */
export function withPort(n: FlowNode, key: string, target: string): FlowNode {
  const c = structuredClone(n) as FlowNode & Record<string, unknown>;
  if (key.startsWith("option:") && c.type === "collect_dtmf") c.options![key.slice(7)]!.next = target;
  else if (key.startsWith("branch:") && c.type === "condition") c.branches[Number(key.slice(7))]!.next = target;
  else if (key.startsWith("outcome:") && c.type === "ai_agent") c.outcomes[key.slice(8)] = target;
  else if (key === "direct_dial" && c.type === "collect_dtmf") c.direct_dial = { ...(c.direct_dial ?? { timeout_s: 25 }), on_failure: target };
  else if (key==="on_no_input"&&c.type==="collect_dtmf"){c.on_no_input=target;if(c.on_timeout)c.on_timeout=target;}
  else c[key] = target;
  return c;
}

/** Point every port that targets `from` at `to` (used when a step is deleted or renamed). */
export function retarget(nodes: FlowNode[], from: string, to: string): FlowNode[] {
  return nodes.map((n) => portsOf(n).reduce((acc, p) => (p.target === from ? withPort(acc, p.key, to) : acc), n));
}

export function uniqueId(nodes: FlowNode[], base: string): string {
  const stem = base.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^[^a-zA-Z]+/, "") || "step";
  const ids = new Set(nodes.map((n) => n.id));
  if (!ids.has(stem)) return stem.slice(0, 64);
  for (let i = 2; ; i++) if (!ids.has(`${stem}_${i}`)) return `${stem}_${i}`.slice(0, 64);
}

/** A new step with sensible defaults; its exits point at `then` (may be "" for the editor to fill). */
export function newNode(type: NodeType, nodes: FlowNode[], lang: string, then = ""): FlowNode {
  const id = uniqueId(nodes, { answer: "answer", play: "message", collect_dtmf: "menu", condition: "check", route: "send_to", transfer: "forward", http_tool: "lookup", ai_agent: "ai_agent", hangup: "hang_up" }[type]);
  const hang = then;
  switch (type) {
    case "answer": return { id, type, next: then };
    case "play": return { id, type, prompt: { say: { [lang]: "" } }, next: then };
    case "collect_dtmf": return { id, type, mode: "menu", prompt: { say: { [lang]: "" } }, min_digits: 1, max_digits: 1, timeout_ms: 5000, max_attempts: 3, options: { "1": { next: then } }, on_failure: hang };
    case "condition": return { id, type, branches: [{ when: { schedule: "business_hours", is: "open" }, next: then }], else: hang };
    case "route": return { id, type, target: { kind: "queue", queue: "" }, timeout_s: 120, on_failure: hang };
    case "transfer": return { id, type, to: "", timeout_s: 30, on_failure: hang };
    case "http_tool": return { id, type, method: "GET", url: "https://", timeout_ms: 3000, save_as: "lookup", next: then, on_error: hang };
    case "ai_agent": return { id, type, agent: "", max_turns: 20, timeout_s: 300, outcomes: { resolved: then }, on_error: hang };
    case "hangup": return { id, type };
  }
}

export function stepTitle(n: FlowNode): string {
  if (n.label) return n.label;
  if (n.type === "route") return n.target.kind === "queue" ? `Queue ${n.target.queue || "?"}` : n.target.kind === "voicemail" ? `Voicemail ${n.target.extension || "?"}` : `Extension ${n.target.extension || "?"}`;
  if (n.type === "transfer") return `Forward to ${n.to || "?"}`;
  return n.id.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
}

export function promptText(p: Prompt | undefined, lang: string): string {
  if (!p) return "";
  if (p.audio?.[lang]) return `Recording: ${p.audio[lang]}`;
  return p.say?.[lang] ?? Object.values(p.say ?? {})[0] ?? "";
}

/** Issues grouped by node id (paths look like nodes[3].prompt.say.en). */
export function issuesByNode(flow: FlowDef, issues: Issue[]): Map<string, Issue[]> {
  const out = new Map<string, Issue[]>();
  for (const i of issues) {
    const m = i.path.match(/^nodes\[(\d+)\]/);
    const id = m ? flow.nodes[Number(m[1])]?.id : undefined;
    const key = id ?? "__flow";
    out.set(key, [...(out.get(key) ?? []), i]);
  }
  return out;
}

// ---- layout: columns by distance from the first step ----

export interface Placed { id: string; x: number; y: number }
export const BOX = { w: 200, h: 64, gx: 90, gy: 26 };

export function layout(flow: FlowDef): Map<string, Placed> {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const level = new Map<string, number>();
  const order: string[] = [];
  const q: string[] = [];
  if (byId.has(flow.start)) {
    level.set(flow.start, 0);
    q.push(flow.start);
  }
  while (q.length) {
    const id = q.shift()!;
    order.push(id);
    for (const p of portsOf(byId.get(id)!)) {
      if (byId.has(p.target) && !level.has(p.target)) {
        level.set(p.target, level.get(id)! + 1);
        q.push(p.target);
      }
    }
  }
  const maxLevel = Math.max(0, ...level.values());
  for (const n of flow.nodes) if (!level.has(n.id)) { level.set(n.id, maxLevel + 1); order.push(n.id); }
  const rows = new Map<number, number>();
  const out = new Map<string, Placed>();
  for (const id of order) {
    const l = level.get(id)!;
    const r = rows.get(l) ?? 0;
    rows.set(l, r + 1);
    out.set(id, { id, x: 24 + l * (BOX.w + BOX.gx), y: 24 + r * (BOX.h + BOX.gy) });
  }
  return out;
}

// ---- starting points ----

export function blankFlow(name: string, lang = "en"): FlowDef {
  return {
    schema_version: "zenconnect.ivr/v1",
    name,
    languages: [lang],
    default_language: lang,
    start: "answer",
    emergency: { pack: "default", numbers: ["112", "911", "999"], destination: "112" },
    nodes: [
      { id: "answer", type: "answer", next: "welcome" },
      { id: "welcome", type: "play", label: "Welcome", prompt: { say: { [lang]: "Thank you for calling." } }, next: "goodbye" },
      { id: "goodbye", type: "hangup", label: "Hang up" },
    ],
  };
}

/** Templates are plain-language briefs; the IVR studio drafts, validates and tests the flow from them. */
export const TEMPLATES: Array<{ id: string; title: string; text: string; prompt: string }> = [
  { id: "menu", title: "Main menu with business hours", text: "Sales, support and an operator, with a closed message after hours.", prompt: "Press 1 for sales, press 2 for support, press 0 for the operator. Open Sunday to Thursday 9am to 6pm; after hours tell callers we are closed and take a voicemail." },
  { id: "bilingual", title: "English and Arabic", text: "Callers choose a language first, then the menu in their language.", prompt: "Greet callers in English and Arabic and let them choose the language. Press 1 for sales, press 2 for support. After hours tell callers we are closed." },
  { id: "afterhours", title: "After-hours voicemail", text: "Rings the team in office hours, voicemail when closed or on holidays.", prompt: "During business hours send callers to the support queue. After hours and on holidays play a closed message and take a voicemail." },
  { id: "lookup", title: "Account lookup", text: "Asks for an account number, checks it in your CRM, routes by result.", prompt: "Ask the caller for their 8 digit account number, look it up in the CRM, then send verified callers to the support queue and others to sales." },
  { id: "ai", title: "AI agent first", text: "An AI agent answers and hands over to a person when needed.", prompt: "Let an AI agent answer the caller and resolve simple questions; if the caller asks for a person or the agent cannot help, send them to the support queue." },
  { id: "emergency", title: "Emergency line", text: "Straight to the on-call team, with a fallback number.", prompt: "Send callers straight to the on-call queue; if nobody answers within 60 seconds forward the call to the duty manager's mobile." },
];
