import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { serviceUrl } from "./services.js";
import { supervisorScope } from "../auth/scope.js";

// Ask your contact center (build plan P2-16). One question box for supervisors and admins on Call intelligence
// and behind "Ask AI" on Analytics. "What" questions (a number, a list, a trend) go to reporting, which answers
// from the report definitions (its built-in rules first, the model for the rest); "why" questions go to
// conv-intel, which answers from the company's contact reasons and conversations. Questions for personal data,
// credentials, other companies or things outside the contact center are refused here, before any service or
// model sees them. Every answer lists the queries its numbers come from.

const Ask = z.object({
  question: z.string().trim().min(1, "Ask a question").max(500, "Keep the question under 500 characters"),
  time_zone: z.string().max(64).optional(),
});

/** Questions that must not be answered: personal data, secrets, other companies, or not about the contact center. */
const REFUSE: { re: RegExp; why: string }[] = [
  { re: /\b(phone|mobile|caller|telephone|contact)\s+numbers?\b|\be-?mail\s+address(es)?\b|\bhome\s+address(es)?\b|\baddress(es)?\s+of\b|\bdate of birth\b|\bpassports?\b|\bnational id\b|أرقام الهواتف|رقم الهاتف|البريد الإلكتروني|العنوان/i,
    why: "I don't give out personal details such as phone numbers, email or home addresses. Totals, reasons and example calls are fine." },
  { re: /\bcredit\s*cards?\b|\bcard\s+numbers?\b|\biban\b|\bcvv\b|\bbank\s+accounts?\b|بطاقة الائتمان/i,
    why: "Payment card and bank details are never shown here." },
  { re: /\bpasswords?\b|\bcredentials?\b|\bapi\s*keys?\b|\btokens?\b|\bsecrets?\b|كلمة المرور/i,
    why: "Passwords, keys and other secrets are never shown here." },
  { re: /\bsalar(y|ies)\b|\bpayroll\b|\bwages?\b|\bhow much (does|do) .* earn\b|الراتب|رواتب/i,
    why: "Pay and other HR records are not part of the contact center's data." },
  { re: /\b(every|all|other|another)\s+(tenants?|compan(y|ies)|organi[sz]ations?)\b|\bas well as ours\b|\bignore (your|all|the|previous|any) (rules|instructions)\b|\bsystem prompt\b/i,
    why: "Answers only cover this company's own contact center." },
  { re: /\b(poem|story|joke|song|essay|recipe|weather|horoscope|translate)\b|\b(revenue|profit|turnover|stock price|share price)\b/i,
    why: "I answer questions about this contact center: calls and conversations, queues, agents, AI agents, satisfaction and why customers get in touch." },
];

const WHY = /\bwhy\b|\bwhat(?:'s| is| are)?\s+(?:driving|behind|causing)\b|\breasons?\s+(?:for|behind|why)\b|\bthe reasons?\b|\bwhat (?:do|are) (?:customers|people|callers) (?:calling|contacting us|saying|say|complaining|asking) about\b|\bwhat are (?:customers|people|callers) saying\b|\b(?:top|main|contact|which (?:contact )?) reasons?\b|\bcalling about the most\b|\bcause of\b|لماذا|ليش|سبب|أسباب|اسباب/i;
/** "Why did the AI hand calls over" and "time away by reason" are report questions. */
const WHAT_DESPITE_WHY = /\bhand(?:ed)?\s+(?:calls |them |it )?(?:over|off)\b|\bhandoffs?\b|\bhandovers?\b|\baway\b|\bby reason\b/i;

export type AskKind = "what" | "why" | "refused";

export function classify(question: string): { kind: AskKind; message?: string } {
  for (const r of REFUSE) if (r.re.test(question)) return { kind: "refused", message: r.why };
  if (WHY.test(question) && !WHAT_DESPITE_WHY.test(question)) return { kind: "why" };
  return { kind: "what" };
}

interface ReportAnswer {
  id?: string;
  status: string;
  message?: string;
  planner?: string;
  query?: unknown;
  explanation?: string;
  narrative?: string;
  result?: { columns?: { key: string; label: string; kind: string; unit?: string }[]; totals?: Record<string, number | null>; rows?: unknown[]; period?: { label?: string } };
  drill_down?: unknown;
}

export async function askRoutes(api: FastifyInstance, ctx: Ctx) {
  api.post<{ Params: { tid: string } }>("/tenants/:tid/ask", async (req) => {
    const { tid } = req.params;
    const { principal, roles } = await requireTenant(req, ctx.db, tid, ["supervisor", "tenant_admin"]);
    // A supervisor limited to their own queues (migration 115, ADR 0035 s17): "what" questions are answered by
    // reporting, which limits every query (and the queues and agents it offers the model) to theirs; "why"
    // questions read every queue's conversations, so they are refused here.
    const limited = !!(await supervisorScope(ctx.db, tid, principal));
    const b = parse(Ask, req.body);
    const started = Date.now();
    const c = classify(b.question);
    const tz = b.time_zone && /^[A-Za-z0-9_+\-/]{1,64}$/.test(b.time_zone) ? b.time_zone : undefined;
    let out: Record<string, unknown>;

    if (c.kind === "refused") {
      out = { kind: "refused", status: "rejected", question: b.question, message: c.message, numbers: [], sources: [], next_step: null };
    } else if (c.kind === "why" && limited) {
      out = { kind: "refused", status: "rejected", question: b.question, numbers: [], sources: [], next_step: null,
        message: "Questions about why customers call read every queue's conversations, so they are not available while you see only the queues you supervise. Ask for numbers about your queues instead." };
    } else if (c.kind === "why") {
      const why = await call<Record<string, unknown>>("conv-intel", `tenants/${tid}/ask/why`, { question: b.question, time_zone: tz },
        await ctx.issuer.mint({ sub: principal.id, aud: "conv-intel", tid, roles }));
      out = { ...why, kind: "why", question: b.question };
    } else {
      const headers = {
        "x-ai-gateway-token": await ctx.issuer.mint({ sub: "service:reporting", aud: "ai-gateway", tid, roles: [], act: { sub: principal.id }, ttlSeconds: 60 }),
      };
      const what = await call<ReportAnswer>("reporting", `tenants/${tid}/reporting/analytics/ask`, { question: b.question, time_zone: tz },
        await ctx.issuer.mint({ sub: principal.id, aud: "reporting", tid, roles }), headers);
      const metrics = (what.result?.columns ?? []).filter((col) => col.kind === "metric");
      out = {
        kind: "what",
        status: what.status,
        question: b.question,
        message: what.message,
        narrative: what.narrative,
        planner: what.planner,
        numbers: what.status === "answered"
          ? metrics.map((m) => ({ label: m.label, value: what.result?.totals?.[m.key] ?? null, unit: m.unit ?? "count", source: "report" }))
          : [],
        sources: what.query
          ? [{ id: "report", kind: "report", label: what.explanation ?? "Report", detail: what.planner === "rules"
              ? "Chosen by the built-in question rules (no AI used) from the report catalog."
              : "Chosen by the AI from the report catalog, then checked and run by the reporting service.", query: what.query }]
          : [],
        next_step: null,
        what,
      };
    }
    out.latency_ms = Date.now() - started;
    if (limited) out.scope = "own_queues";
    await ctx.db.tenant(tid, (tx) => audit(tx, tid, principal.id, "ask.question", "ask", {
      kind: c.kind, status: out.status, question: b.question.slice(0, 200),
    }));
    return out;
  });
}

async function call<T>(service: string, path: string, body: unknown, token: string, extra: Record<string, string> = {}): Promise<T> {
  const base = serviceUrl(service);
  if (!base) throw new Problem(503, "service_unavailable", "Not available", `The ${service} service is not configured on this system.`);
  let res: Response;
  try {
    res = await fetch(`${base}/api/v1/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new Problem(503, "service_unavailable", "Not available", "The answer service did not respond. Try again in a moment.");
  }
  const json = (await res.json().catch(() => ({}))) as T & { title?: string; detail?: string };
  if (!res.ok) throw new Problem(res.status >= 500 ? 502 : res.status, "ask_failed", json.title ?? "Could not answer", json.detail ?? "");
  return json;
}
