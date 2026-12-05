// The chat assistant behind "set up your receptionist by chat". Stateless: the
// console sends the conversation, the current receptionist spec and what the
// tenant has (queues, extensions, numbers, shared schedules); the assistant
// returns its reply, the updated spec, the compiled flow with its validation
// and test run, and actions the admin confirms (publish, assign a number,
// add holidays, the "closed now" switch). The rule-based parser always works;
// with IVR_GENERATOR=gateway a model reads the message first and the parser
// is the fallback.

import type { EmergencyConfig, Holiday, Lang } from "../flow/types.js";
import { applyMessage, type AssistantAction, type AssistantContext } from "./parse.js";
import { describeTarget, hoursText, newSpec, type ReceptionistSpec, type Target } from "./spec.js";

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AssistantTurn {
  reply: string;
  spec: ReceptionistSpec;
  actions: AssistantAction[];
  /** Short answers the console offers as buttons. */
  suggestions: string[];
  summary: string[];
  /** "mock" or the model route that understood the message. */
  understood_by: string;
  notes: string[];
}

export interface AssistantModel {
  readonly name: string;
  turn(input: { messages: ChatMessage[]; spec: ReceptionistSpec; context: AssistantContext; tenant_id: string; correlation_id: string }): Promise<{ reply?: string; spec: unknown; actions?: unknown[] }>;
}

export class SpecError extends Error {}

const KEY_RE = /^[0-9]$/;
const EXT_RE = /^[0-9]{2,8}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$/;
const DAYS = new Set(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);

type O = Record<string, unknown>;
const obj = (v: unknown): O => (v && typeof v === "object" && !Array.isArray(v) ? (v as O) : {});
const str = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const texts = (v: unknown): Record<Lang, string> | undefined => {
  const out: Record<Lang, string> = {};
  for (const [k, x] of Object.entries(obj(v))) if (LANG_RE.test(k) && str(x, 1000)) out[k] = str(x, 1000)!;
  return Object.keys(out).length ? out : undefined;
};

export function normalizeTarget(v: unknown): Target | undefined {
  const t = obj(v);
  switch (t.type) {
    case "queue":
      return str(t.queue, 64) ? { type: "queue", queue: str(t.queue, 64)! } : undefined;
    case "extension":
    case "voicemail":
      return typeof t.extension === "string" && EXT_RE.test(t.extension) ? { type: t.type, extension: t.extension } : undefined;
    case "ai_agent":
      return { type: "ai_agent", agent: str(t.agent, 64) ?? "receptionist" };
    case "external":
      return typeof t.number === "string" && E164.test(t.number) ? { type: "external", number: t.number } : undefined;
    case "menu":
    case "hangup":
      return { type: t.type };
  }
  return undefined;
}

/** Accept a spec from the browser or a model: keep what is well formed, drop the rest. */
export function normalizeSpec(v: unknown): ReceptionistSpec {
  const s = obj(v);
  if (s.kind !== undefined && s.kind !== "receptionist") throw new SpecError("This is not a receptionist description.");
  const base = newSpec(str(s.name, 120) ?? "Main receptionist");
  const langs = Array.isArray(s.languages) ? [...new Set(s.languages.filter((l): l is string => typeof l === "string" && LANG_RE.test(l)))].slice(0, 4) : [];
  base.languages = langs.length ? langs : ["en"];
  base.company = str(s.company, 80);
  base.greeting = texts(s.greeting);
  base.greeting_audio = texts(s.greeting_audio);
  base.language_menu = s.language_menu === true && base.languages.length > 1;
  const seen = new Set<string>();
  base.options = (Array.isArray(s.options) ? s.options : [])
    .map((o) => {
      const x = obj(o);
      const target = normalizeTarget(x.target);
      const key = typeof x.key === "string" ? x.key : typeof x.key === "number" ? String(x.key) : "";
      if (!KEY_RE.test(key) || seen.has(key) || !target) return undefined;
      seen.add(key);
      return { key, label: (str(x.label, 60) ?? `option ${key}`).toLowerCase(), target };
    })
    .filter((o): o is NonNullable<typeof o> => !!o)
    .slice(0, 10);
  base.direct_dial = s.direct_dial !== false;
  base.repeat_key = s.repeat_key === null ? null : typeof s.repeat_key === "string" && /^[0-9*#]$/.test(s.repeat_key) && !seen.has(s.repeat_key) ? s.repeat_key : base.options.some((o) => o.key === "9") ? null : "9";
  base.no_input = normalizeTarget(s.no_input) ?? base.no_input;
  const h = obj(s.hours);
  if (h.mode === "shared" && typeof h.schedule_id === "string" && /^[0-9a-f-]{36}$/i.test(h.schedule_id))
    base.hours = { mode: "shared", schedule_id: h.schedule_id, ...(str(h.schedule_name, 120) ? { schedule_name: str(h.schedule_name, 120)! } : {}) };
  else if (h.mode === "own") {
    const weekly = (Array.isArray(h.weekly) ? h.weekly : [])
      .map(obj)
      .filter((w) => Array.isArray(w.days) && w.days.length && w.days.every((d) => DAYS.has(d as string)) && HM_RE.test(String(w.open)) && HM_RE.test(String(w.close)) && String(w.open) < String(w.close))
      .map((w) => ({ days: [...new Set(w.days as string[])], open: String(w.open), close: String(w.close) }))
      .slice(0, 20);
    const holidays: Holiday[] = (Array.isArray(h.holidays) ? h.holidays : [])
      .map(obj)
      .filter((x) => str(x.name, 120) && DATE_RE.test(String(x.date)))
      .map((x) => {
        const hol: Holiday = { name: str(x.name, 120)!, date: String(x.date) };
        if (DATE_RE.test(String(x.end_date ?? "")) && String(x.end_date) >= hol.date) hol.end_date = String(x.end_date);
        if (x.recurring === "yearly") hol.recurring = "yearly";
        const hours = (Array.isArray(x.hours) ? x.hours : []).map(obj).filter((r) => HM_RE.test(String(r.open)) && HM_RE.test(String(r.close)) && String(r.open) < String(r.close));
        if (hours.length) hol.hours = hours.slice(0, 4).map((r) => ({ open: String(r.open), close: String(r.close) }));
        return hol;
      })
      .slice(0, 200);
    let tz = str(h.timezone, 64) ?? "UTC";
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
    } catch {
      tz = "UTC";
    }
    base.hours = { mode: "own", timezone: tz, weekly, holidays };
  }
  const ah = obj(s.after_hours);
  base.after_hours = { then: normalizeTarget(ah.then) ?? base.after_hours.then, ...(texts(ah.message) ? { message: texts(ah.message)! } : {}) };
  if (s.holiday && typeof s.holiday === "object") {
    const hol = obj(s.holiday);
    base.holiday = { then: normalizeTarget(hol.then) ?? base.after_hours.then, ...(texts(hol.message) ? { message: texts(hol.message)! } : {}) };
  }
  const na = obj(s.no_answer);
  base.no_answer = { then: normalizeTarget(na.then) ?? base.no_answer.then, ...(texts(na.message) ? { message: texts(na.message)! } : {}) };
  base.numbers = (Array.isArray(s.numbers) ? s.numbers : []).filter((n): n is string => typeof n === "string" && E164.test(n)).slice(0, 20);
  return base;
}

/** What the receptionist does, in plain sentences (the console's summary panel). */
export function summarize(spec: ReceptionistSpec): string[] {
  const out: string[] = [];
  const langs = spec.languages.map((l) => (l === "en" ? "English" : l === "ar" ? "Arabic" : l)).join(" and ");
  out.push(`Greeting: ${spec.greeting?.en ? `"${spec.greeting.en}"` : spec.company ? `"Thank you for calling ${spec.company}."` : "the standard welcome"}${spec.greeting_audio ? " (recorded)" : ""}. Languages: ${langs}${spec.language_menu ? ", callers choose" : ""}.`);
  if (spec.options.length) for (const o of spec.options) out.push(`Press ${o.key}: ${o.label} → ${describeTarget(o.target)}.`);
  else out.push("No menu options yet.");
  if (spec.direct_dial) out.push("Callers can dial an extension at any time.");
  if (spec.repeat_key && spec.options.length) out.push(`Press ${spec.repeat_key} repeats the options.`);
  out.push(`No choice: ${describeTarget(spec.no_input)}. Nobody answers: ${describeTarget(spec.no_answer.then)}.`);
  const h = spec.hours;
  if (h.mode === "always") out.push("Hours: always open.");
  else if (h.mode === "own") out.push(`Hours: ${hoursText(h.weekly, "en")} (${h.timezone}); ${h.holidays.length} holiday${h.holidays.length === 1 ? "" : "s"}.`);
  else out.push(`Hours: shared schedule "${h.schedule_name ?? h.schedule_id}".`);
  if (h.mode !== "always") {
    out.push(`After hours: ${spec.after_hours.message?.en ? `"${spec.after_hours.message.en}", then ` : ""}${describeTarget(spec.after_hours.then)}.`);
    out.push(`Holidays: ${spec.holiday ? describeTarget(spec.holiday.then) : "same as after hours"}.`);
  }
  out.push(spec.numbers.length ? `Numbers: ${spec.numbers.join(", ")}.` : "Numbers: none yet.");
  return out;
}

/** The next thing to ask, and quick answers for it. */
export function nextQuestion(spec: ReceptionistSpec, ctx: AssistantContext): { ask: string; suggestions: string[] } | null {
  if (!spec.company && !spec.greeting) return { ask: "What's the company name callers should hear in the greeting?", suggestions: [] };
  if (!spec.options.length) {
    const qs = (ctx.queues ?? []).slice(0, 3).map((q, i) => `${i + 1} for ${q.name}`);
    return {
      ask: "What options should callers hear? For example: \"1 for sales, 2 for support at extension 1002, 0 for the receptionist at 1000\".",
      suggestions: qs.length ? [`Press ${qs.join(", ")}`] : ["Press 1 for sales, 2 for support, 0 for the operator at 1000"],
    };
  }
  if (spec.hours.mode === "always" && !spec.numbers.length && !spec.after_hours.message)
    return {
      ask: "What are your opening hours? Or say \"24/7\".",
      suggestions: [...(ctx.schedules ?? []).slice(0, 2).map((s) => `Use the ${s.name} hours`), "Sunday to Thursday 8am to 5pm", "Monday to Friday 9 to 6", "24/7"],
    };
  if (spec.hours.mode !== "always" && spec.after_hours.then.type === "hangup" && !spec.after_hours.message)
    return {
      ask: "What should happen after hours: take a voicemail, play a message and hang up, or forward to a mobile?",
      suggestions: [`After hours send them to voicemail ${ctx.extensions?.[0]?.number ?? "1000"}`, "After hours play the closed message and hang up"],
    };
  if (!spec.numbers.length) {
    const free = (ctx.numbers ?? []).filter((n) => !(n.target_type === "ivr" && n.target_value === ctx.flow_id)).slice(0, 3);
    return {
      ask: free.length ? "Which number should ring this receptionist?" : "Which phone number should ring this receptionist? (Add numbers on the Phone lines page.)",
      suggestions: free.map((n) => `Use ${n.e164}`),
    };
  }
  return null;
}

const HELP = [
  "press 1 for sales, 2 for support at extension 1002",
  "we're open Sunday to Thursday 8 to 5",
  "after hours send them to voicemail 1000",
  "closed on 2-3 December for National Day",
  "add the UAE public holidays",
  "use +971 4 123 4567",
  "change the greeting to \"Welcome to Acme\"",
  "remove option 2",
];

export async function assistantTurn(input: {
  messages: ChatMessage[];
  spec?: ReceptionistSpec;
  context: AssistantContext;
  tenant_id: string;
  correlation_id: string;
  model?: AssistantModel;
  now?: Date;
}): Promise<AssistantTurn> {
  const last = [...input.messages].reverse().find((m) => m.role === "user");
  const spec0 = input.spec ?? newSpec();
  const notes: string[] = [];
  let understoodBy = "mock";
  let modelReply: string | undefined;
  let result: ReturnType<typeof applyMessage> | undefined;

  if (input.model && last) {
    try {
      const out = await input.model.turn({ messages: input.messages, spec: spec0, context: input.context, tenant_id: input.tenant_id, correlation_id: input.correlation_id });
      const spec = normalizeSpec(out.spec);
      const actions = (out.actions ?? []).map(obj).filter((a) => ["publish", "assign_number", "add_holidays", "set_override", "clear_override"].includes(String(a.type))) as unknown as AssistantAction[];
      result = { spec, changes: [], actions, problems: [], understood: true };
      modelReply = str(out.reply, 4000);
      understoodBy = input.model.name;
    } catch (e) {
      notes.push(`The AI model was not available (${(e as Error).message}); the built-in assistant answered instead.`);
    }
  }
  result ??= last ? applyMessage(spec0, last.text, input.context, input.now) : { spec: spec0, changes: [], actions: [], problems: [], understood: true };

  const q = nextQuestion(result.spec, input.context);
  let reply: string;
  if (modelReply) reply = modelReply;
  else {
    const parts: string[] = [];
    if (!last) parts.push("Hi! Tell me about the receptionist you want, in your own words: the company name, the options callers should have, your opening hours and what happens when you're closed. I'll build it as we go, and you can test it before it goes live.");
    if (result.changes.length) parts.push(result.changes.length === 1 ? `Done. ${result.changes[0]}` : `Done:\n${result.changes.map((c) => `• ${c}`).join("\n")}`);
    if (result.problems.length) parts.push(result.problems.join("\n"));
    if (last && !result.changes.length && !result.problems.length && !result.actions.length)
      parts.push(result.understood ? "Here's how it stands." : `I didn't catch a change there. You can say things like:\n${HELP.slice(0, 5).map((h) => `• "${h}"`).join("\n")}`);
    if (result.actions.some((a) => a.type === "publish")) parts.push("Press Publish below to put it live; I'll check it first.");
    if (q) parts.push(q.ask);
    else if (last) parts.push("That's everything a receptionist needs. Try it in the test panel, then publish when you're happy. You can keep changing it here at any time.");
    reply = parts.join("\n\n");
  }
  return {
    reply,
    spec: result.spec,
    actions: result.actions,
    suggestions: q?.suggestions ?? (last ? ["Show me a test call", "Publish it"] : ["We're Acme Trading. Press 1 for sales, 2 for support, 0 for the receptionist at 1000"]),
    summary: summarize(result.spec),
    understood_by: understoodBy,
    notes,
  };
}

export type { AssistantAction, AssistantContext };
export type EmergencyPack = EmergencyConfig;
