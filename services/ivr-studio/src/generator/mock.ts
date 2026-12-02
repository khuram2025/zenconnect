// Rule-based prompt-to-flow generator. It needs no model: it spots common
// IVR building blocks in the prompt (languages, business hours, verification,
// VIP routing, menu choices, callbacks, AI self-service) and assembles a
// complete, valid flow with failure paths and test calls. It is the fallback
// when no AI key is configured and the baseline the model-backed generator
// must beat.

import type {
  CollectDtmfNode,
  Flow,
  FlowNode,
  FlowTest,
  Lang,
  Prompt,
  Schedule,
  SimEvent,
} from "../flow/types.js";
import { SCHEMA_VERSION } from "../flow/types.js";
import { DEFAULT_EMERGENCY, type FlowGenerator, type GenerateRequest, type GeneratorOutput } from "./types.js";

type Text = Record<string, string>;

const LANGS: Array<{ code: Lang; words: RegExp; name: string; choice: string }> = [
  { code: "en", words: /\benglish\b/i, name: "English", choice: "For English, press {d}." },
  { code: "ar", words: /\barabic\b|عربي/i, name: "Arabic", choice: "للعربية، اضغط {d}." },
  { code: "ur", words: /\burdu\b/i, name: "Urdu", choice: "اردو کے لیے {d} دبائیں۔" },
  { code: "hi", words: /\bhindi\b/i, name: "Hindi", choice: "हिंदी के लिए {d} दबाएं।" },
  { code: "fr", words: /\bfrench\b/i, name: "French", choice: "Pour le français, appuyez sur {d}." },
];

const T: Record<string, Text> = {
  welcome: { en: "Thank you for calling.", ar: "شكراً لاتصالكم." },
  closed: { en: "Our offices are now closed. Our opening hours are {hours}.", ar: "مكاتبنا مغلقة حالياً. ساعات العمل {hours}." },
  closed_bye: { en: "Please call again during opening hours. Goodbye.", ar: "يرجى الاتصال خلال ساعات العمل. مع السلامة." },
  callback_offer: { en: "To ask us to call you back, press 1.", ar: "لطلب معاودة الاتصال بك، اضغط 1." },
  callback_done: { en: "Thank you. We will call you back on the next working day. Goodbye.", ar: "شكراً لك. سنعاود الاتصال بك في يوم العمل التالي. مع السلامة." },
  account: { en: "Please enter your account number, then press the hash key.", ar: "يرجى إدخال رقم حسابك ثم الضغط على علامة المربع." },
  dob: { en: "Please enter your date of birth as eight digits: day, month and year.", ar: "يرجى إدخال تاريخ ميلادك في ثمانية أرقام: اليوم والشهر والسنة." },
  retry: { en: "Sorry, I didn't get that.", ar: "عذراً، لم أتمكن من فهم ذلك." },
  verify_fail: { en: "We could not verify your details. Let me connect you to an agent.", ar: "لم نتمكن من التحقق من بياناتك. سأحولك إلى أحد الموظفين." },
  tech_error: { en: "Sorry, we are having a technical problem. Let me connect you to an agent.", ar: "عذراً، نواجه مشكلة تقنية. سأحولك إلى أحد الموظفين." },
  busy: { en: "All our agents are busy right now. Please try again later. Goodbye.", ar: "جميع موظفينا مشغولون حالياً. يرجى المحاولة لاحقاً. مع السلامة." },
  goodbye: { en: "Thank you for calling. Goodbye.", ar: "شكراً لاتصالك. مع السلامة." },
  option: { en: "For {label}, press {d}.", ar: "{label}، اضغط {d}." },
  operator: { en: "To speak to someone, press 0.", ar: "للتحدث مع أحد الموظفين، اضغط 0." },
  vip: { en: "Welcome back. Connecting you to your priority team.", ar: "أهلاً بعودتك. سنحولك إلى فريق الأولوية." },
};

interface IntentDef {
  slug: string;
  keys: RegExp;
  label: Text;
  /** Can an AI agent usually finish this without a person? */
  self_service: boolean;
}

const INTENTS: IntentDef[] = [
  { slug: "balance", keys: /\b(check(ing)? (their |the |your |account )?balance|balance enquir\w*|balance)\b/i, label: { en: "your balance", ar: "للاستعلام عن الرصيد" }, self_service: true },
  { slug: "lost_card", keys: /\b(lost|stolen|block(ing)?)( or stolen)? (a |their |your )?card\b/i, label: { en: "a lost or stolen card", ar: "للإبلاغ عن بطاقة مفقودة أو مسروقة" }, self_service: true },
  { slug: "order_status", keys: /\b(order status|track(ing)? (an |their |your )?order|delivery status)\b/i, label: { en: "order status", ar: "لمعرفة حالة الطلب" }, self_service: true },
  { slug: "appointments", keys: /\b(appointment|booking|reservation)s?\b/i, label: { en: "appointments", ar: "لحجز المواعيد" }, self_service: true },
  { slug: "sales", keys: /\bsales\b/i, label: { en: "sales", ar: "للمبيعات" }, self_service: false },
  { slug: "support", keys: /\b(technical support|tech support|support|help ?desk)\b/i, label: { en: "technical support", ar: "للدعم الفني" }, self_service: false },
  { slug: "billing", keys: /\b(billing|invoices?|payments?)\b/i, label: { en: "billing", ar: "للفواتير" }, self_service: false },
  { slug: "complaints", keys: /\bcomplaints?\b/i, label: { en: "complaints", ar: "للشكاوى" }, self_service: false },
  { slug: "hr", keys: /\b(human resources|hr)\b/i, label: { en: "human resources", ar: "للموارد البشرية" }, self_service: false },
];

const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "general";

interface Intent {
  digit: string;
  slug: string;
  label: Text;
  ai: boolean;
}

export class MockFlowGenerator implements FlowGenerator {
  readonly name = "mock-rules-v1";

  async generate(req: GenerateRequest): Promise<GeneratorOutput> {
    return buildFromPrompt(req);
  }
}

export function buildFromPrompt(req: GenerateRequest): GeneratorOutput {
  const prompt = req.prompt.trim();
  const notes: string[] = [];
  const ctx = req.context ?? {};

  // ---------- languages ----------
  let languages = (req.languages ?? []).filter((l) => typeof l === "string" && l);
  if (!languages.length) {
    languages = LANGS.filter((l) => l.words.test(prompt)).map((l) => l.code);
    if (!languages.length) languages = ["en"];
  }
  if (!languages.includes("en") && !LANGS.some((l) => l.code === languages[0])) languages.unshift("en");
  const t = (key: string, vars: Record<string, string> = {}): Text => {
    const src = T[key]!;
    const out: Text = {};
    for (const l of languages) out[l] = fill(src[l] ?? src.en!, vars);
    return out;
  };
  const untranslated = languages.filter((l) => l !== "en" && l !== "ar");
  if (untranslated.length) notes.push(`Prompts in ${untranslated.join(", ")} are English placeholders; add translations before publishing.`);

  // ---------- features ----------
  const wantsHours = /\b(after[- ]hours|out of hours|business hours|opening hours|office hours|closed|working hours|weekends?|holidays?)\b/i.test(prompt);
  const wantsCallback = /\bcall ?backs?\b/i.test(prompt);
  const wantsVerify = /\b(verify|verification|authenticat\w*|identify|account number|pin)\b/i.test(prompt);
  const wantsDob = /\b(date of birth|dob|birthday)\b/i.test(prompt);
  const wantsVip = /\b(vip|premium customers?|priority customers?|gold customers?)\b/i.test(prompt);
  // Self-service intents get an AI agent unless the admin rules AI out.
  const noAi = /\b(no|without|don't use|do not use)\s+(ai|a\.i\.|bots?|virtual agents?)\b/i.test(prompt);
  const namedQueue = prompt.match(/\b(?:to|into)\s+(?:the\s+)?([a-z][a-z0-9 _-]{1,30}?)\s+queue\b/i)?.[1];
  const premiumQueue = pickQueue(wantsVip ? namedQueue : undefined, ctx.queues, "premium");

  // ---------- intents ----------
  const intents: Intent[] = [];
  const used = new Set<string>();
  for (const m of prompt.matchAll(/press\s+(\d)\s+(?:for|to)\s+([^,.;]+?)(?=,|\.|;|\band\b|\bor\b|$)/gi)) {
    const digit = m[1]!;
    const phrase = m[2]!.trim();
    if (used.has(digit)) continue;
    const def = INTENTS.find((d) => d.keys.test(phrase));
    const slug = def?.slug ?? slugify(phrase);
    used.add(digit);
    intents.push({ digit, slug, label: def?.label ?? { en: phrase }, ai: !!def?.self_service && !noAi });
  }
  if (!intents.length) {
    const found = INTENTS.map((d) => ({ d, at: prompt.search(d.keys) })).filter((x) => x.at >= 0).sort((a, b) => a.at - b.at);
    let digit = 1;
    for (const { d } of found) {
      if (intents.some((i) => i.slug === d.slug)) continue;
      intents.push({ digit: String(digit++), slug: d.slug, label: d.label, ai: d.self_service && !noAi });
    }
  }
  const askOperator = !intents.some((i) => i.digit === "0");
  if (!intents.length) notes.push("No menu choices were recognised, so callers go straight to the general queue. Describe the choices (e.g. \"press 1 for sales\") to get a menu.");

  // ---------- assemble ----------
  const nodes: FlowNode[] = [];
  const add = <N extends FlowNode>(n: N): N => (nodes.push(n), n);
  const play = (id: string, key: string | Text, next: string, vars: Record<string, string> = {}) =>
    add({ id, type: "play", prompt: { say: typeof key === "string" ? t(key, vars) : key }, next });
  const queueOf = (slug: string) => pickQueue(slug, ctx.queues, slug);
  // With no menu, a queue named in the prompt ("send everyone to the reception queue") takes all calls.
  const generalQueue = pickQueue(!intents.length && !wantsVip && namedQueue ? namedQueue : "general", ctx.queues, "general");

  // Shared endings.
  play("busy", "busy", "hangup_busy");
  add({ id: "hangup_busy", type: "hangup", reason: "agents_busy" });
  play("goodbye", "goodbye", "hangup_done");
  add({ id: "hangup_done", type: "hangup", reason: "completed" });
  add({ id: "route_general", type: "route", label: "Any agent", target: { kind: "queue", queue: generalQueue }, timeout_s: 300, on_failure: "busy" });
  play("tech_error", "tech_error", "route_general");

  let schedule: Schedule | undefined;
  const hoursText = { en: "", ar: "" };
  if (wantsHours || wantsCallback) {
    const parsed = parseHours(prompt, languages.includes("ar"));
    schedule = { timezone: ctx.timezone ?? (languages.includes("ar") ? "Asia/Dubai" : "UTC"), weekly: parsed.weekly };
    hoursText.en = parsed.en;
    hoursText.ar = parsed.ar;
    if (!ctx.timezone) notes.push(`Business hours use the ${schedule.timezone} time zone; change it if your site is elsewhere.`);
    if (parsed.assumed) notes.push(`Opening hours were assumed to be ${parsed.en}; edit the "business_hours" schedule to match yours.`);
  }

  // Main menu (built first so earlier nodes can point at it).
  const menuId = intents.length ? "main_menu" : "route_general";
  if (intents.length) {
    const say: Text = {};
    for (const l of languages) {
      const parts = intents.map((i) => fill(T.option![l] ?? T.option!.en!, { label: i.label[l] ?? i.label.en!, d: i.digit }));
      if (askOperator) parts.push(T.operator![l] ?? T.operator!.en!);
      say[l] = parts.join(" ");
    }
    const options: CollectDtmfNode["options"] = {};
    for (const i of intents) options[i.digit] = { next: i.ai ? `agent_${i.slug}` : `route_${i.slug}` };
    if (askOperator) options["0"] = { next: "route_general" };
    add({
      id: "main_menu",
      type: "collect_dtmf",
      label: "Main menu",
      mode: "menu",
      prompt: { say },
      retry_prompt: { say: t("retry") },
      min_digits: 1,
      max_digits: 1,
      timeout_ms: 5000,
      max_attempts: 3,
      on_failure: "route_general",
      options,
    });
    for (const i of intents) {
      const q = queueOf(i.slug);
      if (!nodes.some((n) => n.id === `route_${i.slug}`))
        add({ id: `route_${i.slug}`, type: "route", label: `${i.label.en} queue`, target: { kind: "queue", queue: q }, timeout_s: 300, intent: i.slug, on_failure: "busy" });
      if (i.ai) {
        const agent = pickAgent(i.slug, ctx.agents);
        add({
          id: `agent_${i.slug}`,
          type: "ai_agent",
          label: `AI: ${i.label.en}`,
          agent,
          instructions: `Help the caller with ${i.label.en}. ${wantsVerify ? "The caller is already verified; their account details are in {{customer}}. " : ""}If you cannot finish the task, or the caller asks for a person, end with the "escalate" outcome.`,
          language: "caller",
          max_turns: 20,
          timeout_s: 300,
          ...(wantsVerify ? { inputs: ["customer"] } : {}),
          outcomes: { resolved: "goodbye", escalate: `route_${i.slug}` },
          on_error: `route_${i.slug}`,
        });
        if (!ctx.agents?.includes(agent)) notes.push(`AI agent profile "${agent}" does not exist yet; create it in the AI agent builder.`);
      }
    }
  }

  // VIP branch sits right before the menu.
  let afterIdentity = menuId;
  if (wantsVip) {
    add({ id: "route_vip", type: "route", label: "VIP queue", target: { kind: "queue", queue: premiumQueue }, timeout_s: 300, priority: 9, on_failure: menuId });
    play("vip_greeting", "vip", "route_vip");
    add({
      id: "vip_check",
      type: "condition",
      label: "VIP customer?",
      branches: [{ when: { var: "customer.tier", op: "eq", value: "vip" }, next: "vip_greeting" }],
      else: menuId,
    });
    afterIdentity = "vip_check";
    if (!wantsVerify) {
      add({
        id: "lookup_customer",
        type: "http_tool",
        label: "Look up caller",
        method: "GET",
        url: "https://crm.example.invalid/api/customers?phone={{caller_number}}",
        timeout_ms: 3000,
        save_as: "customer",
        next: "vip_check",
        on_error: menuId,
      });
      afterIdentity = "lookup_customer";
    }
    notes.push(`VIP callers are recognised by customer.tier = "vip" from the CRM lookup and sent to the "${premiumQueue}" queue.`);
  }

  // Verification.
  let afterWelcome = afterIdentity;
  if (wantsVerify) {
    play("verify_failed", "verify_fail", "route_general");
    add({
      id: "verify_check",
      type: "condition",
      label: "Verified?",
      branches: [{ when: { var: "customer.verified", op: "eq", value: true }, next: afterIdentity }],
      else: "verify_failed",
    });
    add({
      id: "verify_caller",
      type: "http_tool",
      label: "Verify caller",
      method: "POST",
      url: "https://crm.example.invalid/api/verify",
      body: wantsDob ? { account_number: "{{account_number}}", date_of_birth: "{{date_of_birth}}" } : { account_number: "{{account_number}}", caller_number: "{{caller_number}}" },
      timeout_ms: 3000,
      save_as: "customer",
      next: "verify_check",
      on_error: "tech_error",
    });
    if (wantsDob)
      add({
        id: "collect_dob",
        type: "collect_dtmf",
        label: "Date of birth",
        mode: "input",
        prompt: { say: t("dob") },
        retry_prompt: { say: t("retry") },
        min_digits: 8,
        max_digits: 8,
        timeout_ms: 8000,
        max_attempts: 3,
        save_as: "date_of_birth",
        pattern: "^(0[1-9]|[12][0-9]|3[01])(0[1-9]|1[0-2])(19|20)[0-9]{2}$",
        next: "verify_caller",
        on_failure: "verify_failed",
      });
    add({
      id: "collect_account",
      type: "collect_dtmf",
      label: "Account number",
      mode: "input",
      prompt: { say: t("account") },
      retry_prompt: { say: t("retry") },
      min_digits: 6,
      max_digits: 16,
      timeout_ms: 8000,
      terminator: "#",
      max_attempts: 3,
      save_as: "account_number",
      next: wantsDob ? "collect_dob" : "verify_caller",
      on_failure: "verify_failed",
    });
    afterWelcome = "collect_account";
    notes.push("Verification calls https://crm.example.invalid/api/verify, a placeholder. Point it at your CRM; it must return {\"verified\": true|false, \"tier\": ...}.");
  }

  play("welcome", "welcome", afterWelcome);
  let afterHours = "welcome";

  // Language choice.
  if (languages.length > 1) {
    const say = languages
      .map((l, i) => fill(LANGS.find((x) => x.code === l)?.choice ?? `${l}: press {d}.`, { d: String(i + 1) }))
      .join(" ");
    const both: Prompt = { say: Object.fromEntries(languages.map((l) => [l, say])) };
    add({
      id: "language_menu",
      type: "collect_dtmf",
      label: "Language",
      mode: "menu",
      prompt: both,
      min_digits: 1,
      max_digits: 1,
      timeout_ms: 5000,
      max_attempts: 2,
      on_failure: "welcome",
      options: Object.fromEntries(languages.map((l, i) => [String(i + 1), { next: "welcome", set: { language: l } }])),
    });
    afterHours = "language_menu";
  }

  // After-hours handling.
  let first = afterHours;
  if (schedule) {
    const closedText: Text = {};
    for (const l of languages) closedText[l] = fill(T.closed![l] ?? T.closed!.en!, { hours: l === "ar" ? hoursText.ar : hoursText.en });
    if (wantsCallback) {
      add({ id: "closed_bye", type: "play", prompt: { say: t("closed_bye") }, next: "hangup_closed" });
      play("callback_done", "callback_done", "hangup_callback");
      add({ id: "hangup_callback", type: "hangup", reason: "callback_requested" });
      add({
        id: "request_callback",
        type: "http_tool",
        label: "Request callback",
        method: "POST",
        url: "https://crm.example.invalid/api/callbacks",
        body: { phone: "{{caller_number}}", language: "{{language}}" },
        timeout_ms: 3000,
        next: "callback_done",
        on_error: "closed_bye",
      });
      add({
        id: "callback_offer",
        type: "collect_dtmf",
        label: "Offer callback",
        mode: "menu",
        prompt: { say: t("callback_offer") },
        min_digits: 1,
        max_digits: 1,
        timeout_ms: 5000,
        max_attempts: 2,
        on_failure: "closed_bye",
        options: { "1": { next: "request_callback" } },
      });
      add({ id: "closed", type: "play", label: "Closed message", prompt: { say: closedText }, next: "callback_offer" });
      notes.push("Callback requests go to https://crm.example.invalid/api/callbacks, a placeholder for your CRM or the callback queue.");
    } else {
      add({ id: "closed", type: "play", label: "Closed message", prompt: { say: closedText }, next: "closed_bye" });
      add({ id: "closed_bye", type: "play", prompt: { say: t("closed_bye") }, next: "hangup_closed" });
    }
    add({ id: "hangup_closed", type: "hangup", reason: "closed" });
    add({
      id: "hours_check",
      type: "condition",
      label: "Open now?",
      branches: [{ when: { schedule: "business_hours", is: "open" }, next: afterHours }],
      else: languages.length > 1 ? "closed_language_menu" : "closed",
    });
    if (languages.length > 1) {
      // Closed callers also choose a language first.
      const lm = nodes.find((n) => n.id === "language_menu") as CollectDtmfNode;
      add({
        ...lm,
        id: "closed_language_menu",
        label: "Language (closed)",
        on_failure: "closed",
        options: Object.fromEntries(Object.entries(lm.options!).map(([k, o]) => [k, { ...o, next: "closed" }])),
      });
    }
    first = "hours_check";
  }

  add({ id: "answer", type: "answer", next: first });

  // Order nodes in call order for readability (answer first).
  const order = ["answer", "hours_check", "language_menu", "welcome", "collect_account", "collect_dob", "verify_caller", "verify_check", "lookup_customer", "vip_check", "main_menu"];
  nodes.sort((a, b) => rank(order, a.id) - rank(order, b.id));

  const flow: Flow = {
    schema_version: SCHEMA_VERSION,
    name: titleFrom(prompt),
    description: prompt.length > 500 ? prompt.slice(0, 497) + "..." : prompt,
    languages,
    default_language: languages[0]!,
    start: "answer",
    emergency: ctx.emergency ?? DEFAULT_EMERGENCY,
    ...(schedule ? { schedules: { business_hours: schedule } } : {}),
    variables: {
      ...(wantsVerify ? { account_number: { description: "Account number entered by the caller" } } : {}),
      ...(wantsVerify || wantsVip ? { customer: { description: "CRM record: verified, tier, name" } } : {}),
    },
    nodes,
    meta: { generated_by: "mock-rules-v1", prompt },
  };
  if (!ctx.emergency) notes.push(`Emergency numbers ${DEFAULT_EMERGENCY.numbers.join(", ")} bypass this IVR using the default rules pack; set your country pack before publishing.`);

  flow.tests = buildTests(flow, { languages, intents, schedule, wantsVerify, wantsDob, wantsVip, wantsCallback, generalQueue, premiumQueue, queueOf, askOperator });
  return { flow, notes };
}

// ---------------- tests ----------------

interface TestPlan {
  languages: string[];
  intents: Intent[];
  schedule?: Schedule;
  wantsVerify: boolean;
  wantsDob: boolean;
  wantsVip: boolean;
  wantsCallback: boolean;
  generalQueue: string;
  premiumQueue: string;
  askOperator: boolean;
  queueOf: (s: string) => string;
}

function buildTests(flow: Flow, p: TestPlan): FlowTest[] {
  const tests: FlowTest[] = [];
  const open = p.schedule ? sampleTime(p.schedule, true) : undefined;
  const closed = p.schedule ? sampleTime(p.schedule, false) : undefined;
  const lang = (i: number): SimEvent[] => (p.languages.length > 1 ? [{ dtmf: String(i + 1) }] : []);
  const identity = (tier = "standard", verified = true): SimEvent[] => {
    const ev: SimEvent[] = [];
    if (p.wantsVerify) {
      ev.push({ dtmf: "12345678#" });
      if (p.wantsDob) ev.push({ dtmf: "15061985" });
      ev.push({ http_status: 200, body: { verified, tier } });
    } else if (p.wantsVip) ev.push({ http_status: 200, body: { tier } });
    return ev;
  };
  const base = (events: SimEvent[], now = open) => ({ ...(now ? { now } : {}), caller_number: "+971501234567", events });

  for (const i of p.intents) {
    tests.push({
      name: `Menu ${i.digit}: ${i.label.en}`,
      scenario: base([...lang(0), ...identity(), { dtmf: i.digit }, ...(i.ai ? [{ agent_outcome: "resolved" } as SimEvent] : [])]),
      expect: i.ai ? { outcome: "hangup", end_node: "hangup_done", visits: [`agent_${i.slug}`] } : { outcome: "routed", target: `queue:${p.queueOf(i.slug)}` },
    });
    if (i.ai)
      tests.push({
        name: `AI ${i.label.en} hands over to a person`,
        scenario: base([...lang(0), ...identity(), { dtmf: i.digit }, { agent_outcome: "escalate" }]),
        expect: { outcome: "routed", target: `queue:${p.queueOf(i.slug)}` },
      });
  }
  if (p.intents.length) {
    tests.push({
      name: "Caller says nothing at the menu and reaches an agent",
      scenario: base([...lang(0), ...identity(), { no_input: true }, { no_input: true }, { no_input: true }]),
      expect: { outcome: "routed", target: `queue:${p.generalQueue}` },
    });
    if (p.askOperator)
      tests.push({ name: "Press 0 for a person", scenario: base([...lang(0), ...identity(), { dtmf: "0" }]), expect: { outcome: "routed", target: `queue:${p.generalQueue}` } });
    const first = p.intents[0]!;
    if (!first.ai)
      tests.push({
        name: "Queue does not answer",
        scenario: base([...lang(0), ...identity(), { dtmf: first.digit }, { route_result: "failed" }]),
        expect: { outcome: "hangup", end_node: "hangup_busy" },
      });
  }
  if (!p.intents.length) {
    tests.push({ name: `Every caller reaches ${p.generalQueue}`, scenario: base([...lang(0), ...identity()]), expect: { outcome: "routed", target: `queue:${p.generalQueue}` } });
    tests.push({ name: "Queue does not answer", scenario: base([...lang(0), ...identity(), { route_result: "failed" }]), expect: { outcome: "hangup", end_node: "hangup_busy" } });
  }
  if (p.languages.length > 1 && p.intents.length)
    tests.push({
      name: `${p.languages[1]} caller uses the menu`,
      scenario: base([...lang(1), ...identity(), { dtmf: p.intents[0]!.digit }, ...(p.intents[0]!.ai ? [{ agent_outcome: "resolved" } as SimEvent] : [])]),
      expect: { visits: ["main_menu"], outcome: p.intents[0]!.ai ? "hangup" : "routed" },
    });
  if (p.wantsVip)
    tests.push({ name: "VIP caller goes to the priority queue", scenario: base([...lang(0), ...identity("vip")]), expect: { outcome: "routed", target: `queue:${p.premiumQueue}` } });
  if (p.wantsVerify) {
    tests.push({ name: "Caller fails verification", scenario: base([...lang(0), ...identity("standard", false)]), expect: { outcome: "routed", target: `queue:${p.generalQueue}`, visits: ["verify_failed"] } });
    tests.push({
      name: "CRM is down during verification",
      scenario: base([...lang(0), { dtmf: "12345678#" }, ...(p.wantsDob ? [{ dtmf: "15061985" } as SimEvent] : []), { http_error: "timeout" }]),
      expect: { outcome: "routed", visits: ["tech_error"] },
    });
  }
  if (closed) {
    if (p.wantsCallback)
      tests.push({ name: "After hours: caller asks for a callback", scenario: base([...lang(0), { dtmf: "1" }, { http_status: 201 }], closed), expect: { outcome: "hangup", end_node: "hangup_callback" } });
    tests.push({ name: "After hours: caller hangs up", scenario: base([...lang(0), ...(p.wantsCallback ? [{ no_input: true }, { no_input: true }] as SimEvent[] : [])], closed), expect: { outcome: "hangup", end_node: "hangup_closed" } });
  }
  // Dialled at the first prompt that takes digits.
  const emergencyNumber = flow.emergency.numbers[0];
  if (emergencyNumber && flow.nodes.some((n) => n.type === "collect_dtmf"))
    tests.push({ name: "Emergency number bypasses the IVR", scenario: base([{ dtmf: emergencyNumber }]), expect: { outcome: "emergency" } });
  return tests;
}

/** A Monday-to-Sunday time (as UTC ISO) inside or outside the schedule. */
function sampleTime(s: Schedule, open: boolean): string {
  const w = s.weekly[0]!;
  const dayIdx = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(w.days[0]!);
  // 2026-12-06 is a Sunday.
  const day = 6 + dayIdx;
  const [h, m] = (open ? w.open : "23:30").split(":").map(Number) as [number, number];
  const local = Date.UTC(2026, 11, day, h, m + (open ? 30 : 0));
  return new Date(local - tzOffsetMs(s.timezone, new Date(local))).toISOString();
}

function tzOffsetMs(tz: string, at: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return asUtc - at.getTime();
}

// ---------------- helpers ----------------

function fill(s: string, vars: Record<string, string>): string {
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}

function rank(order: string[], id: string): number {
  const i = order.indexOf(id);
  return i < 0 ? order.length : i;
}

function pickQueue(wanted: string | undefined, existing: string[] | undefined, fallback: string): string {
  const slug = slugify(wanted ?? fallback);
  if (!existing?.length) return slug;
  return existing.find((q) => slugify(q) === slug) ?? existing.find((q) => slugify(q).includes(slug) || slug.includes(slugify(q))) ?? slug;
}

function pickAgent(slug: string, existing: string[] | undefined): string {
  const want = `${slug}_agent`;
  return existing?.find((a) => a === want || a.includes(slug)) ?? want;
}

function titleFrom(prompt: string): string {
  const first = prompt.split(/[.\n]/)[0]!.trim();
  const words = first.split(/\s+/).slice(0, 8).join(" ");
  const t = words.length > 60 ? words.slice(0, 57) + "..." : words;
  return t ? `IVR: ${t}` : "New IVR";
}

const DAY_NAMES: Record<string, string> = { sun: "Sunday", mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday" };
const DAY_AR: Record<string, string> = { sun: "الأحد", mon: "الاثنين", tue: "الثلاثاء", wed: "الأربعاء", thu: "الخميس", fri: "الجمعة", sat: "السبت" };
const DAY_ORDER = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** "Sunday to Thursday 8am to 5pm", "weekdays 9:00-18:00", "monday-friday 9 to 5". */
export function parseHours(prompt: string, gulf: boolean): { weekly: Schedule["weekly"]; en: string; ar: string; assumed: boolean } {
  let days: string[] | undefined;
  let assumed = false;
  const dayRe = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s*(?:to|-|–|through|until)\s*(sun|mon|tue|wed|thu|fri|sat)[a-z]*/i;
  const dm = prompt.match(dayRe);
  if (dm) {
    const a = DAY_ORDER.indexOf(dm[1]!.toLowerCase());
    const b = DAY_ORDER.indexOf(dm[2]!.toLowerCase());
    days = [];
    for (let i = a; ; i = (i + 1) % 7) {
      days.push(DAY_ORDER[i]!);
      if (i === b || days.length > 7) break;
    }
  } else if (/\bweekdays\b/i.test(prompt)) days = gulf ? ["sun", "mon", "tue", "wed", "thu"] : ["mon", "tue", "wed", "thu", "fri"];

  let open: string | undefined;
  let close: string | undefined;
  const tm = prompt.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:to|-|–|until|till)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (tm) {
    const conv = (h: string, m: string | undefined, ap: string | undefined, isClose: boolean) => {
      let hh = Number(h);
      if (ap?.toLowerCase() === "pm" && hh < 12) hh += 12;
      if (ap?.toLowerCase() === "am" && hh === 12) hh = 0;
      if (!ap && isClose && hh <= 8) hh += 12; // "9 to 5"
      return `${String(hh).padStart(2, "0")}:${m ?? "00"}`;
    };
    open = conv(tm[1]!, tm[2], tm[3], false);
    close = conv(tm[4]!, tm[5], tm[6] ?? (tm[3] && Number(tm[4]) < Number(tm[1]) ? "pm" : undefined), true);
    if (!(open < close) || Number(open.slice(0, 2)) > 23 || Number(close.slice(0, 2)) > 24) open = close = undefined;
  }
  if (!days || !open || !close) assumed = true;
  days ??= gulf ? ["sun", "mon", "tue", "wed", "thu"] : ["mon", "tue", "wed", "thu", "fri"];
  open ??= gulf ? "08:00" : "09:00";
  close ??= gulf ? "17:00" : "17:00";
  const en = `${DAY_NAMES[days[0]!]} to ${DAY_NAMES[days[days.length - 1]!]}, ${open} to ${close}`;
  const ar = `من ${DAY_AR[days[0]!]} إلى ${DAY_AR[days[days.length - 1]!]}، من ${open} إلى ${close}`;
  return { weekly: [{ days, open, close }], en, ar, assumed };
}
