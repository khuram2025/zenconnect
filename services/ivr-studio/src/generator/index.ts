// Prompt -> draft flow -> validator -> (repair) -> simulator tests.
// The result is always a draft: publishing is a separate, validated step.

import type { Flow } from "../flow/types.js";
import { SCHEMA_VERSION } from "../flow/types.js";
import { runTests, type TestRun } from "../simulator/index.js";
import { validateFlow, type ValidationResult } from "../validator/index.js";
import { DEFAULT_EMERGENCY, type FlowGenerator, type GenerateRequest, type GeneratorOutput } from "./types.js";

export * from "./types.js";
export { MockFlowGenerator } from "./mock.js";
export { GatewayFlowGenerator, GatewayError } from "./gateway.js";

export interface GenerateResult {
  flow: unknown;
  validation: ValidationResult;
  /** Simulator run of the draft's own tests; null when the draft is invalid. */
  test_run: TestRun | null;
  generator: string;
  attempts: number;
  notes: string[];
  usage?: GeneratorOutput["usage"];
}

export interface GenerateOptions {
  /** Validator-guided repair rounds after the first draft (model generators only). */
  maxRepairs?: number;
  /** Used when the primary generator fails (e.g. gateway down or no key). */
  fallback?: FlowGenerator;
}

export const MAX_PROMPT_CHARS = 4000;

export async function generateFlow(gen: FlowGenerator, req: GenerateRequest, opts: GenerateOptions = {}): Promise<GenerateResult> {
  const prompt = (req.prompt ?? "").trim();
  if (!prompt) throw new RangeError("prompt is empty");
  if (prompt.length > MAX_PROMPT_CHARS) throw new RangeError(`prompt is longer than ${MAX_PROMPT_CHARS} characters`);
  req = { ...req, prompt };

  const maxRepairs = opts.maxRepairs ?? 2;
  const notes: string[] = [];
  let active = gen;
  let out: GeneratorOutput;
  let attempts = 0;
  try {
    out = await active.generate(req);
    attempts++;
  } catch (e) {
    if (!opts.fallback) throw e;
    notes.push(`${gen.name} was unavailable (${(e as Error).message}); this draft was built by ${opts.fallback.name}.`);
    active = opts.fallback;
    out = await active.generate(req);
    attempts++;
  }

  let flow = enforceInvariants(out.flow, req, active.name);
  let validation = validateFlow(flow, req.context);
  let usage = out.usage;
  while (!validation.ok && attempts <= maxRepairs && active !== opts.fallback && !active.name.startsWith("mock")) {
    const again = await active.generate(req, { previous: flow, issues: validation.issues });
    attempts++;
    flow = enforceInvariants(again.flow, req, active.name);
    validation = validateFlow(flow, req.context);
    usage = sumUsage(usage, again.usage);
    out = { ...again, notes: [...out.notes, ...again.notes] };
  }
  const test_run = validation.ok ? runTests(flow as Flow) : null;
  return { flow, validation, test_run, generator: active.name, attempts, notes: [...notes, ...out.notes], ...(usage ? { usage } : {}) };
}

/** Things never left to a generator: schema tag, emergency bypass, provenance. */
function enforceInvariants(raw: unknown, req: GenerateRequest, by: string): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const f = { ...(raw as Record<string, unknown>) };
  f.schema_version = SCHEMA_VERSION;
  f.emergency = req.context?.emergency ?? DEFAULT_EMERGENCY;
  const meta = f.meta && typeof f.meta === "object" ? (f.meta as Record<string, unknown>) : {};
  f.meta = { ...meta, generated_by: by, prompt: req.prompt };
  return f;
}

function sumUsage(a: GeneratorOutput["usage"], b: GeneratorOutput["usage"]): GeneratorOutput["usage"] {
  if (!a) return b;
  if (!b) return a;
  return { model: b.model ?? a.model, input_tokens: (a.input_tokens ?? 0) + (b.input_tokens ?? 0), output_tokens: (a.output_tokens ?? 0) + (b.output_tokens ?? 0) };
}
