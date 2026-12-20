// Prompt-to-flow through the ZenConnect AI gateway (services/ai-gateway).
// The IVR studio never holds a model provider key: the gateway owns providers,
// keys, guardrails and cost accounting. This client only needs the gateway URL
// and a bearer token for it.
//
// Contract agreed with the gateway thread (2026-12-02):
//   POST /api/v1/tenants/{tenant_id}/ai/chat, Bearer service JWT (aud=ai-gateway)
//   {route, messages, max_output_tokens, temperature, response_format, stream:false}
//   -> {output_text, route, provider, model, usage{input_tokens, output_tokens}, cost_usd}
//   errors are RFC 9457 problem+json (503 providers_unavailable, 429 budget_exceeded).
// The parser also accepts OpenAI- and Anthropic-style bodies.

import { extractJson, systemPrompt, userPrompt } from "./prompt.js";
import type { FlowGenerator, GenerateRequest, GeneratorOutput, RepairInput } from "./types.js";

export interface GatewayConfig {
  /** e.g. http://127.0.0.1:8091 */
  baseUrl: string;
  /** Path template; {tenant_id} is replaced. */
  path?: string;
  /** Gateway route (policy name) that picks provider and model. */
  route?: string;
  /** Returns a bearer token for the gateway: a short-lived service JWT for this tenant (ADR 0025). */
  token?: (tenantId: string) => Promise<string | undefined> | string | undefined;
  timeoutMs?: number;
  maxOutputTokens?: number;
  fetchImpl?: typeof fetch;
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export class GatewayFlowGenerator implements FlowGenerator {
  readonly name: string;
  private readonly cfg: Required<Omit<GatewayConfig, "token" | "fetchImpl">> & Pick<GatewayConfig, "token" | "fetchImpl">;

  constructor(cfg: GatewayConfig) {
    this.cfg = {
      path: "/api/v1/tenants/{tenant_id}/ai/chat",
      route: "ivr-author",
      timeoutMs: 90_000,
      maxOutputTokens: 12_000,
      ...cfg,
    };
    this.name = `ai-gateway:${this.cfg.route}`;
  }

  async generate(req: GenerateRequest, repair?: RepairInput): Promise<GeneratorOutput> {
    const tenant = req.tenant_id ?? "_platform";
    const url = new URL(this.cfg.path.replace("{tenant_id}", encodeURIComponent(tenant)), this.cfg.baseUrl);
    const token = await this.cfg.token?.(tenant);
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (req.correlation_id) headers["x-correlation-id"] = req.correlation_id;

    const body = {
      route: this.cfg.route,
      messages: [
        { role: "system", content: systemPrompt() },
        { role: "user", content: userPrompt(req, repair) },
      ],
      response_format: { type: "json_object" },
      max_output_tokens: this.cfg.maxOutputTokens,
      temperature: 0,
      stream: false,
    };

    const f = this.cfg.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await f(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(this.cfg.timeoutMs) });
    } catch (e) {
      throw new GatewayError(`AI gateway unreachable: ${(e as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const prob = JSON.parse(text) as { code?: string; detail?: string; title?: string };
        detail = [prob.code, prob.detail ?? prob.title].filter(Boolean).join(": ") || detail;
      } catch {
        /* not problem+json */
      }
      throw new GatewayError(`AI gateway returned ${res.status}: ${detail}`, res.status);
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new GatewayError("AI gateway returned a non-JSON body.");
    }
    const out = outputText(payload);
    if (out === undefined) throw new GatewayError("AI gateway response has no output text.");
    let flow: unknown;
    try {
      flow = extractJson(out);
    } catch (e) {
      throw new GatewayError((e as Error).message);
    }
    const usage = payload.usage as Record<string, number> | undefined;
    return {
      flow,
      notes: [],
      usage: {
        model: typeof payload.model === "string" ? payload.model : undefined,
        input_tokens: usage?.input_tokens ?? usage?.prompt_tokens,
        output_tokens: usage?.output_tokens ?? usage?.completion_tokens,
      },
    };
  }
}

export function outputText(p: Record<string, unknown>): string | undefined {
  if (typeof p.output_text === "string") return p.output_text;
  const choices = p.choices as Array<{ message?: { content?: unknown } }> | undefined;
  const c = choices?.[0]?.message?.content;
  if (typeof c === "string") return c;
  const content = (p.content ?? (p.message as Record<string, unknown> | undefined)?.content) as unknown;
  if (Array.isArray(content)) {
    const t = content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
    if (t) return t;
  }
  if (typeof content === "string") return content;
  return undefined;
}
