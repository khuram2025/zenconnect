// The digital receptionist: a small, structured description of a front-door
// IVR (greeting, menu, hours, after-hours and holiday handling, numbers) that
// the chat assistant edits turn by turn. compileReceptionist() turns it into a
// complete zenconnect.ivr/v1 flow with failure paths and test calls, so
// whatever the chat (or a model) does, the flow it saves is valid. The spec
// travels inside the flow as meta.receptionist, so the flow can be edited by
// chat again later.

import { DEFAULT_EMERGENCY } from "../generator/types.js";
import type { EmergencyConfig, Flow, FlowNode, FlowTest, Holiday, Lang, Prompt, Schedule, ScheduleWindow, SimEvent } from "../flow/types.js";
import { SCHEMA_VERSION } from "../flow/types.js";

export type Target =
  | { type: "queue"; queue: string }
  | { type: "extension"; extension: string }
  | { type: "voicemail"; extension: string }
  | { type: "ai_agent"; agent: string }
  | { type: "external"; number: string }
  | { type: "menu" }
  | { type: "hangup" };

export interface MenuOption {
  key: string;
  label: string;
  target: Target;
}

export interface ReceptionistSpec {
  kind: "receptionist";
  version: 1;
  name: string;
  company?: string;
  languages: Lang[];
  /** Welcome text per language. Missing languages get a standard greeting. */
  greeting?: Record<Lang, string>;
  /** Uploaded recording names per language, played instead of the greeting text. */
  greeting_audio?: Record<Lang, string>;
  /** Callers pick a language first (only with more than one language). */
  language_menu?: boolean;
  options: MenuOption[];
  /** Callers may dial an extension number at the menu. */
  direct_dial: boolean;
  /** Key that repeats the menu, or null. */
  repeat_key: string | null;
  /** When the caller presses nothing (after retries). */
  no_input: Target;
  /** Opening hours: always open, a shared schedule, or hours kept in this flow. */
  hours:
    | { mode: "always" }
    | { mode: "shared"; schedule_id: string; schedule_name?: string; snapshot?: Schedule }
    | { mode: "own"; timezone: string; weekly: ScheduleWindow[]; holidays: Holiday[] };
  after_hours: { message?: Record<Lang, string>; then: Target };
  /** Holidays: null = treat like after hours. */
  holiday: { message?: Record<Lang, string>; then: Target } | null;
  /** When a queue or extension does not answer. */
  no_answer: { message?: Record<Lang, string>; then: Target };
  /** DIDs (E.164) that should ring this receptionist. */
  numbers: string[];
}

export interface CompileContext {
  emergency?: EmergencyConfig;
}

export function newSpec(name = "Main receptionist"): ReceptionistSpec {
  return {
    kind: "receptionist",
    version: 1,
    name,
    languages: ["en"],
    options: [],
    direct_dial: true,
    repeat_key: "9",
    no_input: { type: "hangup" },
    hours: { mode: "always" },
    after_hours: { then: { type: "hangup" } },
    holiday: null,
    no_answer: { then: { type: "hangup" } },
    numbers: [],
  };
}

// ---------- wording ----------

type Text = Record<string, string>;
const W: Record<string, Text> = {
  welcome: { en: "Thank you for calling.", ar: "شكراً لاتصالكم." },
  welcome_co: { en: "Thank you for calling {company}.", ar: "شكراً لاتصالكم بـ{company}." },
  option: { en: "For {label}, press {key}.", ar: "{label}، اضغط {key}." },
  repeat: { en: "To hear these options again, press {key}.", ar: "لسماع الخيارات مرة أخرى، اضغط {key}." },
  direct: { en: "If you know the extension, you can dial it now.", ar: "إذا كنت تعرف رقم التحويلة، يمكنك طلبه الآن." },
  retry: { en: "Sorry, that is not a valid choice.", ar: "عذراً، هذا الاختيار غير صحيح." },
  closed: { en: "We are closed right now.", ar: "نحن مغلقون حالياً." },
  closed_hours: { en: "We are closed right now. Our opening hours are {hours}.", ar: "نحن مغلقون حالياً. ساعات العمل {hours}." },
  holiday: { en: "We are closed today for a public holiday.", ar: "نحن مغلقون اليوم بمناسبة عطلة رسمية." },
  no_answer: { en: "Sorry, nobody is available to take your call.", ar: "عذراً، لا يوجد أحد متاح للرد على مكالمتك." },
  voicemail: { en: "Please leave a message after the tone.", ar: "يرجى ترك رسالة بعد سماع الصفارة." },
  goodbye: { en: "Thank you for calling. Goodbye.", ar: "شكراً لاتصالك. مع السلامة." },
  transfer: { en: "Please hold while we connect you.", ar: "يرجى الانتظار بينما نقوم بتحويل مكالمتك." },
  lang_choice: { en: "For English, press {key}.", ar: "للعربية، اضغط {key}." },
};

/** Arabic menu labels for common departments (the label is spoken after "For"). */
const LABEL_AR: Record<string, string> = {
  sales: "للمبيعات",
  support: "للدعم الفني",
  "technical support": "للدعم الفني",
  "customer service": "لخدمة العملاء",
  "customer support": "لخدمة العملاء",
  billing: "للفواتير",
  accounts: "للحسابات",
  finance: "للمالية",
  operator: "للتحدث مع موظف الاستقبال",
  reception: "للاستقبال",
  receptionist: "للتحدث مع موظف الاستقبال",
  "front desk": "للاستقبال",
  "human resources": "للموارد البشرية",
  hr: "للموارد البشرية",
  complaints: "للشكاوى",
  bookings: "للحجوزات",
  reservations: "للحجوزات",
  orders: "للطلبات",
  delivery: "للتوصيل",
  marketing: "للتسويق",
  careers: "للوظائف",
  appointments: "للمواعيد",
  "general enquiries": "للاستفسارات العامة",
  "general inquiries": "للاستفسارات العامة",
  enquiries: "للاستفسارات",
  inquiries: "للاستفسارات",
  "virtual assistant": "للمساعد الذكي",
  "ai assistant": "للمساعد الذكي",
  "leave a message": "لترك رسالة",
  voicemail: "لترك رسالة",
};

const fill = (s: string, v: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k: string) => v[k] ?? "");
const DAY_NAMES: Record<string, Text> = {
  sun: { en: "Sunday", ar: "الأحد" },
  mon: { en: "Monday", ar: "الاثنين" },
  tue: { en: "Tuesday", ar: "الثلاثاء" },
  wed: { en: "Wednesday", ar: "الأربعاء" },
  thu: { en: "Thursday", ar: "الخميس" },
  fri: { en: "Friday", ar: "الجمعة" },
  sat: { en: "Saturday", ar: "السبت" },
};
const DAY_ORDER = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Text in a language, falling back to English (flagged in notes by the caller). */
function tr(key: string, lang: Lang, vars: Record<string, string> = {}): string {
  return fill(W[key]![lang] ?? W[key]!.en!, vars);
}

export function labelIn(label: string, lang: Lang): string | undefined {
  if (lang === "en") return label;
  if (lang === "ar") return LABEL_AR[label.toLowerCase().trim()];
  return undefined;
}

/** "Sunday to Thursday, 08:00 to 17:00" for the first window (most menus have one). */
export function hoursText(weekly: ScheduleWindow[], lang: Lang): string {
  if (!weekly.length) return lang === "ar" ? "حسب المواعيد" : "by appointment";
  const parts = weekly.slice(0, 3).map((w) => {
    const days = [...w.days].sort((a, b) => DAY_ORDER.indexOf(a) - DAY_ORDER.indexOf(b));
    const first = DAY_NAMES[days[0]!]!;
    const last = DAY_NAMES[days[days.length - 1]!]!;
    const contiguous = days.every((d, i) => i === 0 || DAY_ORDER.indexOf(d) === DAY_ORDER.indexOf(days[i - 1]!) + 1);
    const span =
      days.length === 1
        ? first[lang] ?? first.en
        : contiguous
          ? lang === "ar"
            ? `من ${first.ar} إلى ${last.ar}`
            : `${first.en} to ${last.en}`
          : days.map((d) => DAY_NAMES[d]![lang] ?? DAY_NAMES[d]!.en).join(lang === "ar" ? "، " : ", ");
    return lang === "ar" ? `${span}، من ${w.open} إلى ${w.close}` : `${span}, ${w.open} to ${w.close}`;
  });
  return parts.join(lang === "ar" ? "، و" : ", and ");
}

export function scheduleOf(spec: ReceptionistSpec): Schedule | undefined {
  const h = spec.hours;
  if (h.mode === "always") return undefined;
  if (h.mode === "own") return { timezone: h.timezone, weekly: h.weekly, ...(h.holidays.length ? { holidays: h.holidays } : {}) };
  const snap = h.snapshot ?? { timezone: "UTC", weekly: [] };
  return { timezone: snap.timezone, weekly: snap.weekly, ...(snap.holidays?.length ? { holidays: snap.holidays } : {}), ref: h.schedule_id, ...(h.schedule_name ? { ref_name: h.schedule_name } : {}) };
}

export function describeTarget(t: Target): string {
  switch (t.type) {
    case "queue":
      return `the ${t.queue} queue`;
    case "extension":
      return `extension ${t.extension}`;
    case "voicemail":
      return `voicemail box ${t.extension}`;
    case "ai_agent":
      return `the AI assistant (${t.agent})`;
    case "external":
      return t.number;
    case "menu":
      return "the menu again";
    case "hangup":
      return "a goodbye message, then hang up";
  }
}

// ---------- compiler ----------

export interface CompileResult {
  flow: Flow;
  /** Things the admin should know (missing translations, placeholders). */
  notes: string[];
}

export function compileReceptionist(spec: ReceptionistSpec, ctx: CompileContext = {}): CompileResult {
  const notes: string[] = [];
  const langs = spec.languages.length ? spec.languages : ["en"];
  const nodes: FlowNode[] = [];
  const add = (n: FlowNode) => nodes.push(n);
  const ids = new Set<string>();
  const uid = (base: string) => {
    let id = base.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^[^a-zA-Z]+/, "") || "n";
    id = id.slice(0, 56);
    let n = id;
    for (let i = 2; ids.has(n); i++) n = `${id}_${i}`;
    ids.add(n);
    return n;
  };
  const untranslated = new Set<string>();

  /** A prompt from fixed wording keys, joined, in every language. */
  const say = (parts: Array<{ key: string; vars?: Record<string, string> } | { text: Record<Lang, string> | undefined; fallback: string }>): Prompt => {
    const out: Record<Lang, string> = {};
    for (const l of langs) {
      out[l] = parts
        .map((p) => {
          if ("key" in p) return tr(p.key, l, p.vars);
          const t = p.text?.[l];
          if (t) return t;
          if (p.text && Object.keys(p.text).length) {
            const en = p.text.en ?? Object.values(p.text)[0]!;
            if (l !== "en") untranslated.add(l);
            return l === "en" ? en : tr(p.fallback, l);
          }
          return tr(p.fallback, l);
        })
        .filter(Boolean)
        .join(" ");
    }
    return { say: out };
  };

  const company = spec.company?.trim();
  const sched = scheduleOf(spec);
  const hoursVars = (l: Lang) => ({ hours: sched ? hoursText(sched.weekly, l) : "" });

  // Shared endings.
  const goodbye = uid("goodbye");
  add({ id: goodbye, type: "play", label: "Goodbye", prompt: say([{ key: "goodbye" }]), next: "hangup" });
  ids.add("hangup");
  add({ id: "hangup", type: "hangup", reason: "end" });

  // Destination nodes, built on demand and shared per target.
  const built = new Map<string, string>();
  const menuId = "menu";
  ids.add(menuId);
  let noAnswerId = "";
  const destination = (t: Target, labelHint: string): string => {
    if (t.type === "menu") return menuId;
    if (t.type === "hangup") return goodbye;
    const key = JSON.stringify(t);
    const hit = built.get(key);
    if (hit) return hit;
    const failure = () => noAnswerId || goodbye;
    let id: string;
    switch (t.type) {
      case "queue":
        id = uid(`queue_${t.queue}`);
        add({ id, type: "route", label: `Queue: ${t.queue}`, target: { kind: "queue", queue: t.queue }, timeout_s: 300, on_failure: failure() });
        break;
      case "extension":
        id = uid(`ext_${t.extension}`);
        add({ id, type: "route", label: `${labelHint || "Extension"} (${t.extension})`, target: { kind: "extension", extension: t.extension }, timeout_s: 30, on_failure: failure() });
        break;
      case "voicemail": {
        id = uid(`vm_${t.extension}`);
        const vm = uid(`vm_${t.extension}_box`);
        add({ id, type: "play", label: "Leave a message", prompt: say([{ key: "voicemail" }]), next: vm });
        add({ id: vm, type: "route", label: `Voicemail ${t.extension}`, target: { kind: "voicemail", extension: t.extension }, timeout_s: 120, on_failure: goodbye });
        break;
      }
      case "ai_agent":
        id = uid(`ai_${t.agent}`);
        add({
          id,
          type: "ai_agent",
          label: "AI assistant",
          agent: t.agent,
          instructions: `You are the receptionist${company ? ` of ${company}` : ""}. Answer simple questions, take messages, and hand the caller to a person when they ask for one or you cannot help.`,
          language: "caller",
          max_turns: 20,
          timeout_s: 600,
          outcomes: { resolved: goodbye, escalate: failure() === goodbye ? menuId : failure() },
          on_error: failure() === goodbye ? menuId : failure(),
        });
        break;
      case "external":
        id = uid(`fwd_${t.number.replace(/\D/g, "").slice(-6)}`);
        add({ id, type: "transfer", label: `Forward to ${t.number}`, to: t.number, timeout_s: 30, on_failure: failure() });
        break;
    }
    built.set(key, id);
    return id;
  };

  // "Nobody answered" handling first, so routes can point at it.
  noAnswerId = uid("no_answer");
  const naThen = spec.no_answer.then.type === "menu" ? { type: "hangup" as const } : spec.no_answer.then;
  const naPrompt = say([{ text: spec.no_answer.message, fallback: "no_answer" }]);
  const naNext = (() => {
    // Built after noAnswerId exists; a no-answer target never loops back to itself.
    const saved = noAnswerId;
    noAnswerId = "";
    const d = destination(naThen, "");
    noAnswerId = saved;
    return d;
  })();
  add({ id: noAnswerId, type: "play", label: "Nobody available", prompt: naPrompt, next: naNext });

  // Menu.
  const optionLines = (l: Lang) =>
    spec.options.map((o) => {
      const label = labelIn(o.label, l);
      if (!label) {
        untranslated.add(l);
        return tr("option", "en", { label: o.label, key: o.key });
      }
      return l === "ar" ? fill(W.option!.ar!, { label, key: o.key }) : fill(W.option!.en!, { label, key: o.key });
    });
  const menuPrompt: Prompt = { say: {} };
  for (const l of langs) {
    const lines = [...optionLines(l)];
    if (spec.direct_dial) lines.push(tr("direct", l));
    if (spec.repeat_key && spec.options.length) lines.push(tr("repeat", l, { key: spec.repeat_key }));
    menuPrompt.say![l] = lines.join(" ");
  }
  const options: Record<string, { next: string }> = {};
  for (const o of spec.options) options[o.key] = { next: destination(o.target, o.label) };
  if (spec.repeat_key && spec.options.length && !options[spec.repeat_key]) options[spec.repeat_key] = { next: menuId };
  const noInput = destination(spec.no_input.type === "menu" ? { type: "hangup" } : spec.no_input, "");
  const maxDigits = spec.direct_dial ? 6 : Math.max(1, ...spec.options.map((o) => o.key.length));
  if (spec.options.length) {
    add({
      id: menuId,
      type: "collect_dtmf",
      label: "Main menu",
      mode: "menu",
      prompt: menuPrompt,
      retry_prompt: say([{ key: "retry" }]),
      min_digits: 1,
      max_digits: maxDigits,
      timeout_ms: 5000,
      ...(spec.direct_dial ? { inter_digit_timeout_ms: 2000, direct_dial: { timeout_s: 30, on_failure: noAnswerId } } : {}),
      max_attempts: 3,
      options,
      on_failure: noInput,
    });
  } else if (spec.direct_dial) {
    // No departments yet: callers can still dial an extension, or wait for the default.
    add({
      id: menuId,
      type: "collect_dtmf",
      label: "Dial an extension",
      mode: "menu",
      prompt: say([{ key: "direct" }]),
      min_digits: 3,
      max_digits: 6,
      timeout_ms: 5000,
      inter_digit_timeout_ms: 2000,
      direct_dial: { timeout_s: 30, on_failure: noAnswerId },
      max_attempts: 1,
      options: { "#": { next: noInput } },
      on_failure: noInput,
    });
  } else {
    add({ id: menuId, type: "play", label: "Connecting", prompt: say([{ key: "transfer" }]), next: noInput });
  }

  // Greeting and language choice.
  const greetingText = spec.greeting && Object.keys(spec.greeting).length ? spec.greeting : undefined;
  const welcome = uid("welcome");
  const greetPrompt: Prompt = say([{ text: greetingText, fallback: company ? "welcome_co" : "welcome" }]);
  if (!greetingText && company) for (const l of langs) greetPrompt.say![l] = tr("welcome_co", l, { company });
  if (spec.greeting_audio && langs.every((l) => spec.greeting_audio![l])) greetPrompt.audio = { ...spec.greeting_audio };
  let afterWelcome = menuId;
  if (spec.language_menu && langs.length > 1) {
    const pick = uid("language");
    const opts: Record<string, { next: string; set: Record<string, string> }> = {};
    const lines: string[] = [];
    langs.forEach((l, i) => {
      const key = String(i + 1);
      opts[key] = { next: menuId, set: { language: l } };
      lines.push(fill((W.lang_choice![l] ?? `${l}: ${"{key}"}`) as string, { key }));
    });
    const p: Record<Lang, string> = {};
    for (const l of langs) p[l] = lines.join(" ");
    add({ id: pick, type: "collect_dtmf", label: "Language", mode: "menu", prompt: { say: p }, min_digits: 1, max_digits: 1, timeout_ms: 4000, max_attempts: 2, options: opts, on_failure: menuId });
    afterWelcome = pick;
  }
  add({ id: welcome, type: "play", label: "Greeting", prompt: greetPrompt, next: afterWelcome });

  // Hours.
  let start = welcome;
  if (sched) {
    const closedId = uid("after_hours");
    const closedPrompt: Prompt = { say: {} };
    for (const l of langs) {
      const custom = spec.after_hours.message?.[l];
      if (custom) closedPrompt.say![l] = custom;
      else if (spec.after_hours.message?.en && l !== "en") {
        untranslated.add(l);
        closedPrompt.say![l] = tr("closed_hours", l, hoursVars(l));
      } else closedPrompt.say![l] = tr(sched.weekly.length ? "closed_hours" : "closed", l, hoursVars(l));
    }
    add({ id: closedId, type: "play", label: "After hours", prompt: closedPrompt, next: destination(spec.after_hours.then.type === "menu" ? { type: "hangup" } : spec.after_hours.then, "") });
    const branches: Array<{ when: { schedule: string; is: "open" | "holiday" }; next: string }> = [];
    if (spec.holiday) {
      const holId = uid("holiday");
      add({
        id: holId,
        type: "play",
        label: "Holiday",
        prompt: say([{ text: spec.holiday.message, fallback: "holiday" }]),
        next: destination(spec.holiday.then.type === "menu" ? { type: "hangup" } : spec.holiday.then, ""),
      });
      branches.push({ when: { schedule: "business_hours", is: "holiday" }, next: holId });
    }
    branches.push({ when: { schedule: "business_hours", is: "open" }, next: welcome });
    const hoursId = uid("hours");
    add({ id: hoursId, type: "condition", label: "Open?", branches, else: closedId });
    start = hoursId;
  }
  const answer = uid("answer");
  add({ id: answer, type: "answer", next: start });

  for (const l of untranslated)
    notes.push(`Some ${l === "ar" ? "Arabic" : l} wording is standard text or English; check it, or record the prompts, before going live.`);

  const flow: Flow = {
    schema_version: SCHEMA_VERSION,
    name: spec.name,
    description: `Digital receptionist${company ? ` for ${company}` : ""}, set up by chat.`,
    languages: langs,
    default_language: langs[0]!,
    start: answer,
    emergency: ctx.emergency ?? DEFAULT_EMERGENCY,
    ...(sched ? { schedules: { business_hours: sched } } : {}),
    nodes: orderNodes(nodes, answer),
    meta: { generated_by: "receptionist-assistant", receptionist: spec },
  };
  flow.tests = buildTests(flow, spec, noAnswerId);
  return { flow, notes };
}

/** Put nodes in walk order from the start (nicer to read and to lay out). */
function orderNodes(nodes: FlowNode[], start: string): FlowNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: FlowNode[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    const n = byId.get(id);
    if (!n || seen.has(id)) return;
    seen.add(id);
    out.push(n);
    const r = n as unknown as Record<string, unknown>;
    for (const k of ["next", "on_failure", "on_error", "else"]) if (typeof r[k] === "string") visit(r[k] as string);
    if (n.type === "condition") n.branches.forEach((b) => visit(b.next));
    if (n.type === "collect_dtmf") {
      Object.values(n.options ?? {}).forEach((o) => visit(o.next));
      if (n.direct_dial) visit(n.direct_dial.on_failure);
    }
    if (n.type === "ai_agent") Object.values(n.outcomes).forEach(visit);
  };
  visit(start);
  for (const n of nodes) if (!seen.has(n.id)) out.push(n);
  // Simple top-down layout for the canvas.
  out.forEach((n, i) => (n.ui = { x: 80 + (i % 4) * 260, y: 60 + Math.floor(i / 4) * 140 }));
  return out;
}

function targetKey(t: Target): string | undefined {
  switch (t.type) {
    case "queue":
      return `queue:${t.queue}`;
    case "extension":
      return `extension:${t.extension}`;
    case "voicemail":
      return `voicemail:${t.extension}`;
    case "external":
      return t.number;
    default:
      return undefined;
  }
}

/** Events that let a scripted call finish at a target (AI agents need an outcome). */
function finishAt(t: Target): SimEvent[] {
  return t.type === "ai_agent" ? [{ agent_outcome: "resolved" }] : [];
}

function buildTests(flow: Flow, spec: ReceptionistSpec, noAnswer: string): FlowTest[] {
  const tests: FlowTest[] = [];
  const open = flow.schedules ? { schedules: { business_hours: "open" as const } } : {};
  const pre: SimEvent[] = spec.language_menu && spec.languages.length > 1 ? [{ dtmf: "1" }] : [];
  for (const o of spec.options.slice(0, 12)) {
    const k = targetKey(o.target);
    const events: SimEvent[] = [...pre, { dtmf: o.key }, ...finishAt(o.target)];
    if (k) tests.push({ name: `Press ${o.key}: ${o.label}`, scenario: { ...open, events }, expect: { outcome: o.target.type === "external" ? "transferred" : "routed", target: k } });
    else if (o.target.type === "ai_agent") tests.push({ name: `Press ${o.key}: ${o.label}`, scenario: { ...open, events }, expect: { outcome: "hangup" } });
  }
  const first = spec.options.find((o) => o.target.type === "queue" || o.target.type === "extension");
  if (first)
    tests.push({
      name: `Nobody answers ${first.label}`,
      scenario: { ...open, events: [...pre, { dtmf: first.key }, { route_result: "failed" }, ...finishAt(spec.no_answer.then)] },
      expect: { visits: [noAnswer] },
    });
  if (spec.direct_dial && spec.options.length)
    tests.push({ name: "Dial extension 1234 directly", scenario: { ...open, events: [...pre, { dtmf: "1234" }] }, expect: { outcome: "routed", target: "extension:1234" } });
  if (flow.schedules) {
    const ah = flow.nodes.find((n) => n.label === "After hours")!.id;
    tests.push({ name: "After hours", scenario: { schedules: { business_hours: "closed" }, events: finishAt(spec.after_hours.then) }, expect: { visits: [ah] } });
    if (spec.holiday) {
      const hol = flow.nodes.find((n) => n.label === "Holiday")!.id;
      tests.push({ name: "Public holiday", scenario: { schedules: { business_hours: "holiday" }, events: finishAt(spec.holiday.then) }, expect: { visits: [hol] } });
    } else tests.push({ name: "Public holiday (handled like after hours)", scenario: { schedules: { business_hours: "holiday" }, events: finishAt(spec.after_hours.then) }, expect: { visits: [ah] } });
  }
  if (spec.options.length)
    tests.push({ name: "Caller presses nothing", scenario: { ...open, events: [...pre, { no_input: true }, { no_input: true }, { no_input: true }, ...finishAt(spec.no_input)] }, expect: {} });
  return tests;
}
