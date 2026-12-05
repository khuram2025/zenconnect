// Rule-based understanding of chat messages about a digital receptionist. It
// needs no model: it recognises the usual ways people describe a front-door
// IVR ("press 1 for sales", "we're open Sunday to Thursday 8 to 5", "after
// hours send them to voicemail 1000", "closed on 2 December", "use +971...",
// "remove option 2", "change the greeting to ...") and edits the spec. A
// model behind the AI gateway does the same job better when a key exists;
// this is the fallback and the baseline.

import { parseHours } from "../generator/mock.js";
import type { Holiday, Lang } from "../flow/types.js";
import { HOLIDAY_PACKS, suggestHolidays } from "../holidays/index.js";
import { describeTarget, newSpec, type MenuOption, type ReceptionistSpec, type Target } from "./spec.js";

export interface AssistantContext {
  queues?: Array<{ name: string; number?: string | null }>;
  extensions?: Array<{ number: string; name?: string | null }>;
  schedules?: Array<{ id: string; name: string; timezone: string }>;
  numbers?: Array<{ id: string; e164: string; target_type?: string; target_value?: string; description?: string | null }>;
  agents?: string[];
  timezone?: string;
  country?: string;
  /** Id of the flow being edited, to tell "already ours" numbers apart. */
  flow_id?: string;
}

export type AssistantAction =
  | { type: "assign_number"; e164: string; did_id?: string; previous?: string }
  | { type: "add_holidays"; schedule_id: string; schedule_name?: string; holidays: Holiday[] }
  | { type: "publish" }
  | { type: "set_override"; schedule_id: string; mode: "open" | "closed" | "holiday"; until?: string; reason?: string }
  | { type: "clear_override"; schedule_id: string };

export interface ParseResult {
  spec: ReceptionistSpec;
  changes: string[];
  actions: AssistantAction[];
  /** Things we could not do, said back to the user. */
  problems: string[];
  /** The message asked for nothing we change (a question, "show me"). */
  understood: boolean;
}

const COUNTRY_WORDS: Record<string, RegExp> = {
  ae: /\b(uae|emirates|emirati|dubai|abu dhabi)\b/i,
  sa: /\b(saudi|ksa|riyadh|jeddah)\b/i,
  qa: /\b(qatar|doha)\b/i,
  kw: /\b(kuwait)\b/i,
  bh: /\b(bahrain|manama)\b/i,
  om: /\b(oman|muscat)\b/i,
  pk: /\b(pakistan|karachi|lahore|islamabad)\b/i,
  eg: /\b(egypt|cairo)\b/i,
  us: /\b(us|usa|united states|america|american)\b/i,
  gb: /\b(uk|united kingdom|england|britain|british)\b/i,
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const NUM_WORDS: Record<string, string> = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
const E164_RE = /(?:\+|00)[1-9][\d\s().-]{6,18}\d/;
const LOCAL_NUMBER_RE = /\b0\d[\d\s-]{6,12}\d\b/;
const TITLE = (s: string) => s.replace(/\s+/g, " ").trim();
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function e164(raw: string, country?: string): string | undefined {
  let d = raw.replace(/[^\d+]/g, "");
  if (d.startsWith("00")) d = "+" + d.slice(2);
  if (d.startsWith("+")) return /^\+[1-9]\d{6,14}$/.test(d) ? d : undefined;
  // Local number: only for countries we know the code of.
  const cc: Record<string, string> = { ae: "971", sa: "966", qa: "974", kw: "965", bh: "973", om: "968", pk: "92", eg: "20", gb: "44", us: "1" };
  if (country && cc[country] && d.startsWith("0")) {
    const n = `+${cc[country]}${d.slice(1)}`;
    return /^\+[1-9]\d{6,14}$/.test(n) ? n : undefined;
  }
  return undefined;
}

const CODES: Array<[string, string]> = [["971", "ae"], ["966", "sa"], ["974", "qa"], ["965", "kw"], ["973", "bh"], ["968", "om"], ["92", "pk"], ["20", "eg"], ["44", "gb"], ["1", "us"]];
function countryOfNumbers(texts: string[]): string | undefined {
  for (const t of texts) {
    const m = t.match(/(?:\+|00)(\d{1,3})/);
    if (m) for (const [cc, c] of CODES) if (m[1]!.startsWith(cc)) return c;
  }
  return undefined;
}

/** Split into sentences, keeping quoted text intact. */
function sentences(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      cur += ch;
      if (ch === q || (q === "“" && ch === "”")) q = null;
      continue;
    }
    if (ch === '"' || ch === "“") {
      q = ch;
      cur += ch;
      continue;
    }
    const next = text[i + 1] ?? "";
    if (ch === "\n" || ch === ";" || ((ch === "." || ch === "!" || ch === "?") && (next === " " || next === "\n" || next === ""))) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function quoted(s: string): string | undefined {
  const m = s.match(/["“']([^"”']{2,500})["”']/);
  return m ? m[1]!.trim() : undefined;
}

const isArabic = (s: string) => /[؀-ۿ]/.test(s);

function queueByName(ctx: AssistantContext, name: string): string | undefined {
  const n = name.toLowerCase().trim();
  const q = (ctx.queues ?? []).find((x) => x.name.toLowerCase() === n || x.name.toLowerCase() === n.replace(/s$/, "") || `${x.name.toLowerCase()}s` === n);
  return q?.name;
}

function extensionByName(ctx: AssistantContext, name: string): string | undefined {
  const n = name.toLowerCase().trim();
  if (!n) return undefined;
  return (ctx.extensions ?? []).find((x) => x.name && (x.name.toLowerCase() === n || x.name.toLowerCase().split(/\s+/)[0] === n))?.number;
}

/** Where a phrase sends the call, if it says. */
export function parseTarget(rest: string, ctx: AssistantContext, label?: string): Target | undefined {
  const r = rest.toLowerCase();
  let m;
  if ((m = r.match(/^\s*(?:at\s+|on\s+)?#?(\d{2,8})\s*$/))) return { type: "extension", extension: m[1]! };
  if ((m = r.match(/voice ?mail(?:\s*box)?(?:\s*(?:of|for|at|on))?(?:\s*(?:ext(?:ension)?\.?|box|#))?\s*(\d{2,8})/)))
    return { type: "voicemail", extension: m[1]! };
  if ((m = r.match(/(\d{2,8})(?:'s)?\s*voice ?mail/))) return { type: "voicemail", extension: m[1]! };
  if (/\bvoice ?mail\b|leave a message/.test(r)) {
    const ext = r.match(/\b(\d{3,6})\b/)?.[1] ?? ctx.extensions?.[0]?.number;
    return ext ? { type: "voicemail", extension: ext } : undefined;
  }
  if (/\b(ai|virtual (assistant|agent|receptionist)|bot|chatbot|digital (assistant|agent))\b/.test(r)) return { type: "ai_agent", agent: ctx.agents?.[0] ?? "receptionist" };
  if (/\b(hang ?up|end the call|disconnect|say goodbye)\b/.test(r)) return { type: "hangup" };
  if (/\b(back to the menu|main menu|repeat the menu|menu again)\b/.test(r)) return { type: "menu" };
  if ((m = rest.match(E164_RE)) || (/\b(mobile|cell|forward|transfer|outside|external)\b/.test(r) && (m = rest.match(LOCAL_NUMBER_RE)))) {
    const n = e164(m[0], ctx.country);
    if (n) return { type: "external", number: n };
  }
  if ((m = r.match(/\b(?:ext(?:ension)?\.?|x)\s*#?\s*(\d{2,8})\b/))) return { type: "extension", extension: m[1]! };
  if ((m = r.match(/\bqueue\s+(?:number\s+)?(80\d\d)\b/))) {
    const q = (ctx.queues ?? []).find((x) => x.number === m![1]);
    return { type: "queue", queue: q?.name ?? m[1]! };
  }
  if ((m = r.match(/(?:the\s+)?["']?([a-z][\w .&-]{0,40}?)["']?\s+queue\b/)) || (m = r.match(/\bqueue\s+(?:called\s+|named\s+)?["']?([a-z][\w .&-]{0,40}?)["']?(?:$|[,.])/))) {
    const name = m[1]!.replace(/^(the|a|an|our)\s+/, "").trim();
    if (name) return { type: "queue", queue: queueByName(ctx, name) ?? name };
  }
  if ((m = r.match(/\b(\d{3,6})\b/)) && /\b(to|at|on|rings?|goes)\b/.test(r) && !/\b(press|key|option)\s*\d{3,6}/.test(r)) return { type: "extension", extension: m[1]! };
  // A person's name that matches an extension ("to Sara", or just "Sara").
  if ((m = r.match(/\bto\s+([a-z]+)\b/)) || (m = r.match(/^\s*([a-z]+)\s*$/))) {
    const ext = extensionByName(ctx, m[1]!);
    if (ext) return { type: "extension", extension: ext };
  }
  if (label) {
    const q = queueByName(ctx, label);
    if (q) return { type: "queue", queue: q };
    const ext = extensionByName(ctx, label);
    if (ext) return { type: "extension", extension: ext };
  }
  return undefined;
}

/** "Sales", "the billing team" -> "billing". */
function cleanLabel(s: string): string {
  return TITLE(
    s
      .replace(/["“”]/g, "")
      .replace(/^(?:the|our|a|an)\s+/i, "")
      .replace(/\s+(?:team|department|dept\.?|desk)$/i, (m) => (/(front|help)/i.test(s) ? m : ""))
      .replace(/[,.;:]+$/, ""),
  ).toLowerCase();
}

function splitLabelAndTarget(text: string): { label: string; rest: string } {
  // "sales which goes to extension 1001", "support -> queue support", "billing (ext 1005)"
  const m = text.match(/^(.*?)(?:\s*(?:->|=>|→|:)\s*|\s+(?:which|that|who)\s+(?:goes|go|rings?|is)\s+|\s+(?:goes|go|rings?|routes?|forwards?|transfers?)\s+(?:to\s+)?|\s+(?:to|at|on)\s+(?=(?:ext|extension|queue|voice ?mail|\+|00|\d{3})))(.*)$|^(.*?)\s*\((.*)\)\s*$/i);
  if (m) return { label: (m[1] ?? m[3] ?? "").trim(), rest: (m[2] ?? m[4] ?? "").trim() };
  return { label: text.trim(), rest: "" };
}

function setOption(spec: ReceptionistSpec, key: string, label: string, target: Target | undefined, ctx: AssistantContext, changes: string[], problems: string[]) {
  const clean = cleanLabel(label);
  const existing = spec.options.find((o) => o.key === key);
  const t: Target | undefined = target ?? (clean ? (existing && existing.label === clean ? existing.target : { type: "queue", queue: queueByName(ctx, clean) ?? clean }) : undefined);
  if (!t) return problems.push(`I couldn't tell where option ${key} should go.`);
  if (key === spec.repeat_key) spec.repeat_key = null;
  const opt: MenuOption = { key, label: clean || existing?.label || `option ${key}`, target: t };
  const i = spec.options.findIndex((o) => o.key === key);
  if (i >= 0) spec.options[i] = opt;
  else spec.options.push(opt);
  spec.options.sort((a, b) => (a.key === "0" ? 10 : Number(a.key)) - (b.key === "0" ? 10 : Number(b.key)));
  changes.push(`Option ${key}: ${opt.label} → ${describeTarget(t)}${t.type === "queue" && ctx.queues && !queueByName(ctx, t.queue) ? " (no queue with that name yet: create it on the Queues page)" : ""}.`);
}

function nextFreeKey(spec: ReceptionistSpec): string | undefined {
  for (const k of ["1", "2", "3", "4", "5", "6", "7", "8"]) if (!spec.options.some((o) => o.key === k) && k !== spec.repeat_key) return k;
  return undefined;
}

/** "25 December", "Dec 25th 2026", "2026-12-25", "2 to 3 December", "Dec 2-3". */
export function parseDates(s: string, now: Date): Array<{ date: string; end_date?: string }> {
  const out: Array<{ date: string; end_date?: string }> = [];
  const y0 = now.getUTCFullYear();
  const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const upcoming = (m: number, d: number, y?: number) => {
    if (y) return iso(y, m, d);
    const thisYear = iso(y0, m, d);
    return thisYear >= now.toISOString().slice(0, 10) ? thisYear : iso(y0 + 1, m, d);
  };
  let m;
  const isoRe = /\b(\d{4})-(\d{2})-(\d{2})(?:\s*(?:to|-|–|until|through)\s*(\d{4})-(\d{2})-(\d{2}))?/g;
  while ((m = isoRe.exec(s))) out.push({ date: iso(+m[1]!, +m[2]!, +m[3]!), ...(m[4] ? { end_date: iso(+m[4], +m[5]!, +m[6]!) } : {}) });
  if (out.length) return out;
  const mon = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
  // "2-3 December 2026", "2 to 3 Dec"
  const dmy = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*(?:to|-|–|and|until)\\s*(\\d{1,2})(?:st|nd|rd|th)?)?\\s+(?:of\\s+)?${mon}(?:,?\\s+(\\d{4}))?`, "gi");
  while ((m = dmy.exec(s))) {
    const mo = MONTHS.indexOf(m[3]!.slice(0, 3).toLowerCase()) + 1;
    const y = m[4] ? +m[4] : undefined;
    const d1 = upcoming(mo, +m[1]!, y);
    out.push({ date: d1, ...(m[2] ? { end_date: `${d1.slice(0, 8)}${String(+m[2]).padStart(2, "0")}` } : {}) });
  }
  if (out.length) return out;
  // "December 25th, 2026", "Dec 2-3"
  const mdy = new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*(?:to|-|–|and|until)\\s*(\\d{1,2})(?:st|nd|rd|th)?)?(?:,?\\s+(\\d{4}))?`, "gi");
  while ((m = mdy.exec(s))) {
    const mo = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()) + 1;
    const y = m[4] ? +m[4] : undefined;
    const d1 = upcoming(mo, +m[2]!, y);
    out.push({ date: d1, ...(m[3] ? { end_date: `${d1.slice(0, 8)}${String(+m[3]).padStart(2, "0")}` } : {}) });
  }
  return out.filter((d) => !Number.isNaN(Date.parse(d.date)) && (!d.end_date || d.end_date >= d.date));
}

function holidayName(s: string): string {
  const m = s.match(/\bfor\s+(?:the\s+)?([A-Z][\w' -]{2,40}?)(?:\s+(?:on|from)\b|\s*$|\s*[,.])/) ?? s.match(/["“]([^"”]{2,60})["”]/);
  return m ? TITLE(m[1]!) : "Closed";
}

/** Apply one chat message to the spec. */
export function applyMessage(input: ReceptionistSpec | undefined, text: string, ctx: AssistantContext, now = new Date()): ParseResult {
  let spec = structuredClone(input ?? newSpec());
  const changes: string[] = [];
  const actions: AssistantAction[] = [];
  const problems: string[] = [];
  let understood = false;
  const country = ctx.country ?? Object.entries(COUNTRY_WORDS).find(([, re]) => re.test(text))?.[0] ?? countryOfNumbers([text, ...(ctx.numbers ?? []).map((n) => n.e164)]);
  const c2: AssistantContext = { ...ctx, country };

  // Whole-message commands.
  if (/^\s*(start over|reset|clear everything|new receptionist)\b/i.test(text)) {
    spec = newSpec(spec.name);
    return { spec, changes: ["Started over with an empty receptionist."], actions, problems, understood: true };
  }

  for (const raw of sentences(text)) {
    const s = raw.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/gi, (w) => NUM_WORDS[w.toLowerCase()]!);
    const lower = s.toLowerCase();
    let m: RegExpMatchArray | null;
    let handled = false;
    const done = () => ((handled = true), (understood = true));

    // Publish / go live.
    if (/\b(publish|go live|make it live|activate it|put it live|turn it on)\b/i.test(s) && !/\bdon'?t\b/i.test(s)) {
      actions.push({ type: "publish" });
      done();
    }

    // Name of the flow.
    if ((m = s.match(/\b(?:name|call|rename)\s+(?:it|this|the (?:ivr|flow|receptionist|menu))\s+(?:to\s+)?["“']?([^"”']{2,80}?)["”']?$/i))) {
      spec.name = TITLE(m[1]!);
      changes.push(`Named it "${spec.name}".`);
      done();
      continue;
    }

    // Company.
    if ((m = s.match(/\b(?:we are|we're|this is|our company is|company(?: name)? is|business is called|company called|it'?s for)\s+["“']?([A-Za-z0-9][\w&.' -]{1,60}?)["”']?(?:\s*(?:,|\.|$|-|—)|\s+and\b)/i))) {
      const co = TITLE(m[1]!).replace(/[,.]$/, "");
      if (/^[A-Z0-9]/.test(co) && !/^(open|closed|available|a |an |the )/i.test(co) && co.split(" ").length <= 6) {
        spec.company = co;
        changes.push(`Company name: ${co}.`);
        done();
      }
    }

    // Greeting.
    if (/\b(greeting|welcome message|greet|welcome (?:callers|them)|first thing (?:they|callers) hear)\b/i.test(s)) {
      const q = quoted(s) ?? s.match(/\b(?:greeting|welcome message)\s+(?:to|should be|is|:)\s+(.{3,300})$/i)?.[1];
      if (q) {
        const lang: Lang = isArabic(q) ? "ar" : "en";
        spec.greeting = { ...(spec.greeting ?? {}), [lang]: q.trim() };
        if (lang === "ar" && !spec.languages.includes("ar")) spec.languages.push("ar");
        changes.push(`Greeting (${lang === "ar" ? "Arabic" : "English"}): "${q.trim()}"`);
        done();
        continue;
      }
    }

    // Languages.
    if (/\barabic\b|عربي/i.test(s) && /\b(add|also|both|bilingual|and english|english and|support|in arabic|languages?)\b/i.test(s) && !/\b(remove|without|no arabic|drop)\b/i.test(s)) {
      if (!spec.languages.includes("ar")) {
        spec.languages = [...new Set(["en", ...spec.languages, "ar"])];
        changes.push("Languages: English and Arabic.");
      }
      if (/\b(choose|pick|select|language menu|press \d for arabic|let (?:them|callers) choose)\b/i.test(s)) {
        spec.language_menu = true;
        changes.push("Callers pick their language first (1 English, 2 Arabic).");
      }
      done();
    } else if (/\b(english only|only english|remove arabic|no arabic|drop arabic|without arabic)\b/i.test(s)) {
      spec.languages = ["en"];
      spec.language_menu = false;
      changes.push("Languages: English only.");
      done();
    }

    // Hours.
    if (/\b(24\/7|24 ?x ?7|24 hours|always open|open all the time|never close)\b/i.test(s)) {
      spec.hours = { mode: "always" };
      changes.push("Hours: always open, so there is no after-hours path.");
      done();
      continue;
    }
    const sharedRef = (ctx.schedules ?? []).find((x) => new RegExp(`\\b${x.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(s));
    if (sharedRef && /\b(use|hours|schedule|follow)\b/i.test(s)) {
      spec.hours = { mode: "shared", schedule_id: sharedRef.id, schedule_name: sharedRef.name };
      changes.push(`Hours: the shared "${sharedRef.name}" schedule (its holidays and the "closed now" switch apply too).`);
      done();
      continue;
    }
    const dayish = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b|\bweekdays?\b/i.test(s);
    const timeish = /\b\d{1,2}(:\d\d)?\s*(am|pm)?\s*(?:to|-|–|until|till)\s*\d{1,2}(:\d\d)?\s*(am|pm)?\b|\b\d{1,2}(:\d\d)?\s*(am|pm)\b/i.test(s);
    const hoursLike =
      ((dayish && timeish) || (/\b(open|hours|working|business|office)\b/i.test(s) && (dayish || timeish))) &&
      !/\bafter[- ]hours|outside|when (?:we(?:'re| are) )?closed|closed (?:on|for)|holiday|\bpress\b/i.test(s) &&
      parseDates(s, now).length === 0;
    if (hoursLike) {
      const gulf = ["ae", "sa", "qa", "kw", "bh", "om"].includes(country ?? "") || spec.languages.includes("ar");
      const parsed = parseHours(s, gulf);
      const extraDays = /\b(sat|saturday)s?\b.*\b(\d{1,2})(?::\d\d)?\s*(?:am|pm)?\s*(?:to|-|until)\s*(\d{1,2})/i.test(s) && !/sat[a-z]*\s*(?:to|-)/i.test(s);
      const tz = ctx.timezone ?? (country ? HOLIDAY_PACKS[country]?.timezone : undefined) ?? (gulf ? "Asia/Dubai" : "UTC");
      const holidays = spec.hours.mode === "own" ? spec.hours.holidays : [];
      spec.hours = { mode: "own", timezone: tz, weekly: parsed.weekly, holidays };
      changes.push(`Hours: ${parsed.en} (${tz})${parsed.assumed ? ", partly assumed: correct me if that's wrong" : ""}.`);
      if (extraDays) problems.push("I only took the first set of hours. Tell me the other days separately, e.g. \"Saturday 9 to 1\".");
      done();
      continue;
    }

    // Holidays: a country's public holidays.
    if (/\b(public|national|bank|official)\s+holidays?\b/i.test(s) && country && !/\bon holidays?\b/i.test(lower.replace(/public holidays?/, ""))) {
      const year = now.getUTCFullYear();
      const all = [...(suggestHolidays(country, year) ?? []), ...(suggestHolidays(country, year + 1) ?? [])].filter((h) => (h.end_date ?? h.date) >= now.toISOString().slice(0, 10));
      const estimated = all.some((h) => h.estimated);
      const list = all.map(({ estimated: _e, ...h }) => h);
      if (spec.hours.mode === "shared") {
        actions.push({ type: "add_holidays", schedule_id: spec.hours.schedule_id, schedule_name: spec.hours.schedule_name, holidays: list });
        changes.push(`Suggested ${list.length} ${HOLIDAY_PACKS[country]!.name} public holidays for the shared schedule (confirm below).${estimated ? " Islamic dates are estimates until they are announced." : ""}`);
      } else if (spec.hours.mode === "own") {
        if (spec.hours.timezone === "UTC") spec.hours.timezone = HOLIDAY_PACKS[country]!.timezone;
        const have = new Set(spec.hours.holidays.map((h) => h.date));
        spec.hours.holidays.push(...list.filter((h) => !have.has(h.date)));
        spec.hours.holidays.sort((a, b) => a.date.localeCompare(b.date));
        changes.push(`Added ${list.length} ${HOLIDAY_PACKS[country]!.name} public holidays.${estimated ? " Islamic dates are estimates; adjust them when they are announced." : ""}`);
      } else problems.push("Set opening hours first; holidays only matter when you are not open around the clock.");
      if (!spec.holiday && /\b(message|say|play)\b/i.test(s)) spec.holiday = { then: spec.after_hours.then };
      done();
      continue;
    }

    // Holidays: specific dates.
    if (/\b(closed|off|holiday|shut|not working)\b/i.test(s) && !/\bafter[- ]hours\b/i.test(s)) {
      const dates = parseDates(s, now);
      if (dates.length) {
        const name = holidayName(s);
        const halfDay = s.match(/\b(?:open|only)\s+(?:from\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?\s*(?:to|-|until|till)\s*(\d{1,2})(?::(\d\d))?\s*(am|pm)?/i);
        const hol: Holiday[] = dates.map((d) => ({ name, ...d }));
        if (halfDay) {
          const p = parseHours(`mon ${halfDay[0]!.replace(/^(open|only)\s+(from\s+)?/i, "")}`, false);
          for (const h of hol) h.hours = [{ open: p.weekly[0]!.open, close: p.weekly[0]!.close }];
        }
        if (/\bevery year|yearly|annually\b/i.test(s)) for (const h of hol) h.recurring = "yearly";
        if (spec.hours.mode === "shared") {
          actions.push({ type: "add_holidays", schedule_id: spec.hours.schedule_id, schedule_name: spec.hours.schedule_name, holidays: hol });
          changes.push(`Holiday for the shared schedule: ${hol.map((h) => `${h.name} ${h.date}${h.end_date ? ` to ${h.end_date}` : ""}`).join(", ")} (confirm below).`);
        } else {
          if (spec.hours.mode === "always") {
            problems.push("You're set to always open, so I added the holiday but you also need opening hours for it to matter.");
            spec.hours = { mode: "own", timezone: ctx.timezone ?? "UTC", weekly: [{ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], open: "00:00", close: "24:00" }], holidays: [] };
          }
          spec.hours.holidays.push(...hol);
          spec.hours.holidays.sort((a, b) => a.date.localeCompare(b.date));
          changes.push(`Holiday: ${hol.map((h) => `${h.name} ${h.date}${h.end_date ? ` to ${h.end_date}` : ""}${h.hours ? ` (open ${h.hours[0]!.open}-${h.hours[0]!.close})` : ""}`).join(", ")}.`);
        }
        done();
        continue;
      }
    }

    // Closed right now / emergency switch.
    if ((m = s.match(/\b(close|closed|shut)\s+(?:the (?:lines?|office|phones?)\s+)?(?:now|right now|immediately|for (?:today|the rest of the day))\b/i)) || /\bemergency (?:closure|closing|mode)\b/i.test(s)) {
      if (spec.hours.mode === "shared") {
        const end = new Date(now);
        end.setUTCHours(23, 59, 0, 0);
        actions.push({ type: "set_override", schedule_id: spec.hours.schedule_id, mode: "closed", ...(/today|rest of the day/i.test(s) ? { until: end.toISOString() } : {}), reason: quoted(s) ?? "Closed by chat" });
        changes.push(`"Closed now" for the "${spec.hours.schedule_name ?? "shared"}" schedule: confirm below. Calls get the after-hours treatment until you reopen.`);
      } else problems.push('The "closed now" switch works on shared schedules. Pick or create one on the Business hours page, then tell me to use it.');
      done();
      continue;
    }
    if (/\b(re-?open|open again|back to normal|end the (?:closure|emergency))\b/i.test(s)) {
      if (spec.hours.mode === "shared") {
        actions.push({ type: "clear_override", schedule_id: spec.hours.schedule_id });
        changes.push("Back to normal hours: confirm below.");
        done();
        continue;
      }
    }

    // After hours / holidays / nobody answers / no input behaviour.
    const behaviour = (re: RegExp) => re.test(s);
    if (behaviour(/\b(after[- ]hours|outside (?:of )?(?:business |office |working |opening )?hours|when (?:we(?:'re| are) |the office is )?closed|at night|out of hours)\b/i)) {
      const t = parseTarget(s.replace(/\b\d{1,2}(:\d\d)?\s*(am|pm)\b/gi, ""), c2);
      const q = quoted(s);
      if (t) spec.after_hours.then = t;
      if (q) spec.after_hours.message = { ...(spec.after_hours.message ?? {}), [isArabic(q) ? "ar" : "en"]: q };
      if (t || q) {
        changes.push(`After hours: ${q ? `"${q}", then ` : ""}${describeTarget(spec.after_hours.then)}.`);
        if (spec.hours.mode === "always") problems.push("You're set to always open; tell me your opening hours so the after-hours path is used.");
        done();
        continue;
      }
    }
    if (behaviour(/\b(on|during|for) (?:public |national |bank )?holidays?\b/i)) {
      const t = parseTarget(s, c2);
      const q = quoted(s);
      if (/\bsame as after[- ]hours\b/i.test(s)) {
        spec.holiday = null;
        changes.push("Holidays: same as after hours.");
      } else {
        spec.holiday = { ...(spec.holiday ?? { then: spec.after_hours.then }), ...(t ? { then: t } : {}), ...(q ? { message: { [isArabic(q) ? "ar" : "en"]: q } } : {}) };
        changes.push(`Holidays: ${q ? `"${q}", then ` : "a holiday message, then "}${describeTarget(spec.holiday.then)}.`);
      }
      done();
      continue;
    }
    if (behaviour(/\b(no ?one|nobody|no-one) (?:answers|picks up|is available)|\b(busy|don'?t answer|doesn'?t answer|not answered|no answer)\b/i)) {
      const t = parseTarget(s, c2);
      const q = quoted(s);
      if (t) spec.no_answer.then = t;
      if (q) spec.no_answer.message = { [isArabic(q) ? "ar" : "en"]: q };
      if (t || q) {
        changes.push(`When nobody answers: ${describeTarget(spec.no_answer.then)}.`);
        done();
        continue;
      }
    }
    if (behaviour(/\b(don'?t press|doesn'?t press|press(?:es)? nothing|no input|no selection|don'?t choose|stay on the line|silent)\b/i)) {
      const t = parseTarget(s, c2);
      if (t) {
        spec.no_input = t;
        changes.push(`If the caller presses nothing: ${describeTarget(t)}.`);
        done();
        continue;
      }
    }

    // Direct dial.
    if (/\b(dial|enter|reach|type|press)\b.*\bextensions?\b.*\b(directly|any ?time|themselves)\b|\bextension dialing\b|\bdial[- ]by[- ]extension\b/i.test(s)) {
      const off = /\b(don'?t|do not|no|disable|stop|turn off|without)\b/i.test(s);
      spec.direct_dial = !off;
      changes.push(off ? "Callers can no longer dial extensions directly." : "Callers can dial an extension number at the menu.");
      done();
      continue;
    }

    // Repeat key.
    if ((m = s.match(/\b(?:press|key)\s*([0-9*#])\s*(?:to|for)\s*(?:repeat|hear (?:it|them|the options) again|replay)/i)) || (m = s.match(/\brepeat(?: the)?(?: menu| options)?\s+(?:on|with)\s+([0-9*#])/i))) {
      const k = m[1]!;
      spec.options = spec.options.filter((o) => o.key !== k);
      spec.repeat_key = k;
      changes.push(`Press ${k} to hear the options again.`);
      done();
      continue;
    }

    // Remove an option.
    if ((m = s.match(/\b(?:remove|delete|drop|take out|get rid of)\s+(?:the\s+)?(?:option|key|button|press)?\s*(\d)\b/i)) || (m = s.match(/\b(?:remove|delete|drop|take out|get rid of)\s+(?:the\s+)?([a-z][\w &-]{1,40}?)\s*(?:option|menu option|choice)?$/i))) {
      const k = m[1]!;
      const i = /^\d$/.test(k) ? spec.options.findIndex((o) => o.key === k) : spec.options.findIndex((o) => o.label === cleanLabel(k));
      if (i >= 0) {
        const [o] = spec.options.splice(i, 1);
        changes.push(`Removed option ${o!.key} (${o!.label}).`);
      } else problems.push(`There is no option "${k}" to remove.`);
      done();
      continue;
    }

    // Swap / move keys: "make billing option 3", "move sales to 2".
    if ((m = s.match(/\b(?:make|move|put)\s+(?:the\s+)?([a-z][\w &-]{1,40}?)\s+(?:to\s+)?(?:option|key|press)\s*(\d)\b/i))) {
      const o = spec.options.find((x) => x.label === cleanLabel(m![1]!));
      if (o) {
        const other = spec.options.find((x) => x.key === m![2]);
        if (other) other.key = o.key;
        o.key = m[2]!;
        spec.options.sort((a, b) => (a.key === "0" ? 10 : Number(a.key)) - (b.key === "0" ? 10 : Number(b.key)));
        changes.push(`${cap(o.label)} is now option ${o.key}${other ? `; ${other.label} moved to ${other.key}` : ""}.`);
        done();
        continue;
      }
    }

    // Re-route an option by name: "send billing calls to extension 1005", "route option 2 to voicemail 1001".
    if ((m = s.match(/\b(?:send|route|point|forward|change|switch|put)\s+(?:all\s+)?(?:the\s+)?(?:option\s*(\d)|([a-z][\w &-]{1,40}?))(?:\s+calls?)?\s+(?:to|so (?:it|they) (?:goes?|rings?) to)\s+(.+)$/i))) {
      const key = m[1] ?? spec.options.find((o) => o.label === cleanLabel(m![2] ?? ""))?.key;
      const t = parseTarget(m[3]!, c2);
      if (key && t && spec.options.some((o) => o.key === key)) {
        const o = spec.options.find((x) => x.key === key)!;
        setOption(spec, key, o.label, t, c2, changes, problems);
        done();
        continue;
      }
    }

    // Menu options, possibly several per sentence: "press 1 for sales, 2 for support (ext 1002) and 0 for the operator".
    const clauses = s.split(/,\s*|\s+and\s+(?=(?:press\s*)?\d\b)|\s+and\s+(?=(?:option|key)\s*\d)/i);
    let gotOption = false;
    for (const cl of clauses) {
      const rev = cl.match(/^(?:and\s+|then\s+)?(?:for|to reach|to speak to|to talk to)\s+(.+?),?\s+(?:press|dial|push|hit)\s*([0-9])\b\s*(.*)$/i) ?? cl.match(/^(?:and\s+)?([a-z][\w &-]{1,40}?)\s+(?:on|=|is|gets?)\s+(?:key\s*|option\s*|press\s*)?([0-9])\b\s*(.*)$/i);
      if (rev && !/\b(open|hours|am|pm)\b/i.test(cl)) {
        const { label, rest } = splitLabelAndTarget(rev[1]!);
        const extra = [rest, rev[3]].filter(Boolean).join(" ");
        setOption(spec, rev[2]!, label, extra ? parseTarget(extra, c2, cleanLabel(label)) : parseTarget("", c2, cleanLabel(label)), c2, changes, problems);
        gotOption = true;
        continue;
      }
      const om = cl.match(/(?:^|\b)(?:press(?:ing)?|option|key|dial|push|hit)?\s*#?\s*([0-9])\s*(?:\)|\.|:|-|=|→|->|for|to reach|to speak (?:to|with)|to talk to|to get|goes to|is)\s+(.+)$/i);
      if (om && !/\b\d{2,}\s*(am|pm)\b/i.test(cl)) {
        const { label, rest } = splitLabelAndTarget(om[2]!);
        const t = rest ? parseTarget(rest, c2, cleanLabel(label)) : parseTarget(om[2]!, c2, cleanLabel(label));
        const lab = t && (t.type === "extension" || t.type === "voicemail" || t.type === "external") && !rest ? cleanLabel(label.replace(/\b(?:at\s+)?(?:ext(?:ension)?\.?|x)\s*\d+|\bvoice ?mail\b.*$|\+?\d[\d\s-]{6,}/gi, "")) || cleanLabel(label) : cleanLabel(label);
        setOption(spec, om[1]!, lab, t, c2, changes, problems);
        gotOption = true;
      }
    }
    if (gotOption) {
      done();
      continue;
    }

    // Operator / receptionist on 0.
    if (/\b(operator|receptionist|reception|front desk|talk to (?:a |someone|somebody|a person|a human))\b/i.test(s) && !/\bvirtual\b/i.test(s) && !/\bpress\s*[1-9]\b/i.test(s)) {
      const t = parseTarget(s, c2) ?? spec.options.find((o) => o.key === "0")?.target;
      const key = s.match(/\b(?:press|key|dial)\s*([0-9])\b/i)?.[1] ?? "0";
      if (t) {
        setOption(spec, key, "operator", t, c2, changes, problems);
        done();
        continue;
      }
    }

    // "Add an option for billing (to extension 1005)", "options: sales, support and billing".
    if ((m = s.match(/\b(?:add|create|include)\s+(?:an?\s+)?(?:new\s+)?(?:option|choice|department|menu item)\s+(?:for\s+)?(.+)$/i))) {
      const { label, rest } = splitLabelAndTarget(m[1]!);
      const key = s.match(/\b(?:on|as|with)\s+(?:key|option|press)?\s*(\d)\b/i)?.[1] ?? nextFreeKey(spec);
      if (!key) problems.push("The menu has no free keys left.");
      else setOption(spec, key, label.replace(/\s+(?:on|as|with)\s+(?:key|option|press)?\s*\d\s*$/i, ""), parseTarget(rest || m[1]!, c2, cleanLabel(label)), c2, changes, problems);
      done();
      continue;
    }
    if ((m = s.match(/\b(?:options?|departments?|menu(?: items)?|choices)\s*(?:are|:|should be|for|with|include)\s+(.+)$/i)) && !/\d\s*(?:for|:)/.test(m[1]!)) {
      const labels = m[1]!.split(/,\s*|\s+and\s+|\s*&\s*/).map(cleanLabel).filter((x) => x && x.length < 40);
      for (const l of labels) {
        const existing = spec.options.find((o) => o.label === l);
        const key = existing?.key ?? nextFreeKey(spec);
        if (key) setOption(spec, key, l, existing?.target, c2, changes, problems);
      }
      if (labels.length) {
        done();
        continue;
      }
    }

    // AI assistant for everything else.
    if (/\b(ai|virtual (?:assistant|receptionist|agent))\b/i.test(s) && /\b(other|else|questions|anything|answer)\b/i.test(s)) {
      const key = s.match(/\bpress\s*(\d)\b/i)?.[1] ?? nextFreeKey(spec);
      if (key) setOption(spec, key, "virtual assistant", { type: "ai_agent", agent: ctx.agents?.[0] ?? "receptionist" }, c2, changes, problems);
      done();
      continue;
    }

    // Numbers to assign.
    const nm = s.match(E164_RE) ?? (/\b(number|did|line)\b/i.test(s) ? s.match(LOCAL_NUMBER_RE) : null);
    if (nm && /\b(number|did|line|assign|use|ring|calls? (?:to|on)|main)\b/i.test(s) && !/\b(forward|transfer|mobile)\b/i.test(s)) {
      const n = e164(nm[0], country);
      if (!n) problems.push(`"${nm[0]}" doesn't look like a full international number. Write it with the country code, e.g. +971 4 123 4567.`);
      else {
        const did = (ctx.numbers ?? []).find((x) => x.e164 === n);
        if (ctx.numbers && !did) problems.push(`${n} is not one of your numbers yet. Add it on the Phone lines page first (with the trunk it arrives on), then tell me again.`);
        else {
          if (!spec.numbers.includes(n)) spec.numbers.push(n);
          const prev = did?.target_type && !(did.target_type === "ivr" && did.target_value === ctx.flow_id) ? `${did.target_type} ${did.target_value}` : undefined;
          actions.push({ type: "assign_number", e164: n, ...(did ? { did_id: did.id } : {}), ...(prev ? { previous: prev } : {}) });
          changes.push(`Number ${n} will ring this receptionist once it is published${prev ? ` (it rings ${prev} today)` : ""}.`);
        }
      }
      done();
      continue;
    }

    if (!handled && /\?$|\b(show|summary|what do (?:we|i) have|current setup|how does it look)\b/i.test(s)) understood = true;
  }
  return { spec, changes, actions, problems, understood };
}
