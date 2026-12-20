// The receptionist assistant through the AI gateway: the model reads the
// conversation and returns the updated spec as JSON; the service compiles,
// validates and tests it exactly as it does the rule-based result.

import { GatewayError, outputText, type GatewayConfig } from "../generator/gateway.js";
import { extractJson } from "../generator/prompt.js";
import type { AssistantModel, ChatMessage } from "./assistant.js";
import type { AssistantContext } from "./parse.js";
import type { ReceptionistSpec } from "./spec.js";

const SYSTEM = `You set up a phone "digital receptionist" (an IVR) for a business administrator through conversation.
You receive the current receptionist as JSON ("spec"), what the business has (queues, extensions, phone numbers, shared business-hours schedules), and the conversation.
Apply what the administrator's LAST message asks, keep everything else unchanged, and reply with ONE JSON object:
{"reply": "...", "spec": {...}, "actions": [...]}

spec fields (keep "kind": "receptionist", "version": 1):
- name, company, languages (["en"] or ["en","ar"]), greeting {lang: text}, language_menu (bool)
- options: [{key "0"-"9", label (short, lower case, e.g. "sales"), target}], direct_dial (bool), repeat_key ("9" or null)
- target is one of {"type":"queue","queue":NAME}, {"type":"extension","extension":"1001"}, {"type":"voicemail","extension":"1001"},
  {"type":"ai_agent","agent":"receptionist"}, {"type":"external","number":"+9714..."}, {"type":"menu"}, {"type":"hangup"}
- no_input: target when the caller presses nothing; no_answer: {message?, then: target} when nobody answers
- hours: {"mode":"always"} | {"mode":"shared","schedule_id":ID,"schedule_name":NAME} | {"mode":"own","timezone":IANA,"weekly":[{"days":["sun".."sat"],"open":"HH:MM","close":"HH:MM"}],"holidays":[{"name","date":"YYYY-MM-DD","end_date"?,"recurring"?:"yearly","hours"?:[{"open","close"}]}]}
- after_hours: {message?: {lang: text}, then: target}; holiday: null (same as after hours) or {message?, then}
- numbers: E.164 numbers that should ring this receptionist (only numbers the business has)
actions (only when asked): {"type":"publish"}, {"type":"assign_number","e164":...,"did_id":...},
{"type":"add_holidays","schedule_id":...,"holidays":[...]} (holidays for a SHARED schedule), {"type":"set_override","schedule_id":...,"mode":"closed","until"?:RFC3339,"reason"?}, {"type":"clear_override","schedule_id":...}
Rules: use existing queue names and extension numbers when they fit; never invent phone numbers; when Arabic is a language, give Arabic text too;
"reply" is 1-4 short, friendly sentences in the administrator's language: say what you changed and ask the next missing thing
(company/greeting, options, opening hours, after-hours handling, which number). Output JSON only.`;

export class GatewayAssistantModel implements AssistantModel {
  readonly name: string;
  constructor(private readonly cfg: GatewayConfig) {
    this.name = `ai-gateway:${cfg.route ?? "ivr-author"}`;
  }

  async turn(input: { messages: ChatMessage[]; spec: ReceptionistSpec; context: AssistantContext; tenant_id: string; correlation_id: string }) {
    const url = new URL((this.cfg.path ?? "/api/v1/tenants/{tenant_id}/ai/chat").replace("{tenant_id}", encodeURIComponent(input.tenant_id)), this.cfg.baseUrl);
    const token = await this.cfg.token?.(input.tenant_id);
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json", "x-correlation-id": input.correlation_id };
    if (token) headers.authorization = `Bearer ${token}`;
    const state = JSON.stringify({ spec: input.spec, business: input.context, today: new Date().toISOString().slice(0, 10) });
    const body = {
      route: this.cfg.route ?? "ivr-author",
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: `Current state:\n${state}` },
        ...input.messages.slice(-20).map((m) => ({ role: m.role, content: m.text.slice(0, 4000) })),
      ],
      response_format: { type: "json_object" },
      max_output_tokens: this.cfg.maxOutputTokens ?? 4000,
      temperature: 0,
      stream: false,
    };
    let res: Response;
    try {
      res = await (this.cfg.fetchImpl ?? fetch)(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 60_000) });
    } catch (e) {
      throw new GatewayError(`AI gateway unreachable: ${(e as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) throw new GatewayError(`AI gateway returned ${res.status}`, res.status);
    const out = outputText(JSON.parse(text) as Record<string, unknown>);
    if (!out) throw new GatewayError("AI gateway response has no output text.");
    const j = extractJson(out) as { reply?: string; spec?: unknown; actions?: unknown[] };
    if (!j || typeof j !== "object" || !j.spec) throw new GatewayError("The model did not return a spec.");
    return { reply: j.reply, spec: j.spec, actions: Array.isArray(j.actions) ? j.actions : [] };
  }
}
