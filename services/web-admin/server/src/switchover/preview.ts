import { createHash } from "node:crypto";
import type { Tx } from "../lib/db.js";
import { compileFlow, spokenMenu, type Lang, type MenuPlan, type Resolved } from "./flow.js";
import { clamp, type Dest, type Source, type SrcGroup, type SrcMenu, type SrcPerson, type SrcQueue } from "./model.js";

/**
 * Works out what an import would do to this company, without doing it. Only new things are created:
 * people, queues, groups and menus that are already here are left exactly as they are, and are used as
 * destinations. So the same files can be imported again after a problem to finish the rest.
 */

export type Kind = "person" | "queue" | "group" | "menu";
export type Action = "create" | "exists" | "skip" | "blocked";

export interface Item {
  id: string;
  kind: Kind;
  name: string;
  /** Number on the old system ("" when it had none). */
  old_number: string;
  /** Number here ("" for a person who only signs in, or a menu reached from another menu). */
  number: string;
  action: Action;
  /** Whether the administrator can type another number. */
  can_renumber: boolean;
  /** Why it is blocked. */
  problem?: string;
  warnings: string[];
  details: string[];
}

export interface Choices {
  language: Lang;
  items: Record<string, { include?: boolean; number?: string }>;
}

export interface Created { number: string; id: string }

/** What is in the company now. */
export interface State {
  taken: Map<string, { kind: Kind | "paging" | "code"; name: string }>;
  emails: Map<string, { name: string; extension: string | null }>;
  extensions: Map<string, { name: string; email: string | null }>;
  queues: Array<{ id: string; name: string; display_name: string; number: string | null }>;
  groups: Array<{ id: string; name: string; number: string }>;
  menus: Array<{ number: string; name: string; flow_id: string }>;
  /** Names of every IVR, with or without a number: a new one needs its own. */
  flow_names: string[];
  emergency: string[];
  dialing: { country: string; national: string; international: string } | null;
}

export async function readState(c: Tx, tid: string): Promise<State> {
  const ext = await c.query<{ username: string; display_name: string | null; email: string | null; user_name: string | null }>(
    `SELECT s.username, s.display_name, u.email, u.display_name AS user_name FROM sip_subscribers s LEFT JOIN web_users u ON u.sip_subscriber_id = s.id`);
  const users = await c.query<{ email: string; display_name: string; extension: string | null }>(
    `SELECT u.email, u.display_name, s.username AS extension FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id`);
  const queues = (await c.query("SELECT id::text, name, display_name, number FROM acd_queues ORDER BY number NULLS LAST")).rows as State["queues"];
  const groups = (await c.query("SELECT id::text, name, number FROM ring_groups ORDER BY number")).rows as State["groups"];
  const menus = (await c.query("SELECT n.number, coalesce(n.name, f.name) AS name, n.flow_id::text FROM ivr_numbers n JOIN ivr_flows f ON f.id = n.flow_id ORDER BY n.number")).rows as State["menus"];
  const flow_names = (await c.query<{ name: string }>("SELECT name FROM ivr_flows")).rows.map((x) => x.name);
  const paging = (await c.query<{ number: string; name: string }>("SELECT number, name FROM paging_groups")).rows;
  const codes = (await c.query<{ code: string; key: string }>("SELECT code, key FROM pbx_feature_codes_v WHERE tenant_id = $1 AND code ~ '^[0-9]+$'", [tid])).rows;
  const emergency = (await c.query<{ n: string[] }>("SELECT pbx_emergency_numbers($1) AS n", [tid])).rows[0]?.n ?? ["112"];
  const d = (await c.query("SELECT country_code, national_prefix, international_prefix FROM tenant_dialing WHERE tenant_id = $1", [tid])).rows[0];
  const taken: State["taken"] = new Map();
  for (const x of codes) taken.set(x.code, { kind: "code", name: x.key.replace(/_/g, " ") });
  for (const x of paging) taken.set(x.number, { kind: "paging", name: x.name });
  for (const x of menus) taken.set(x.number, { kind: "menu", name: x.name });
  for (const x of groups) taken.set(x.number, { kind: "group", name: x.name });
  for (const x of queues) if (x.number) taken.set(x.number, { kind: "queue", name: x.display_name || x.name });
  for (const x of ext.rows) taken.set(x.username, { kind: "person", name: x.user_name ?? x.display_name ?? "" });
  return {
    taken, queues, groups, menus, flow_names, emergency,
    emails: new Map(users.rows.map((u) => [u.email, { name: u.display_name, extension: u.extension }])),
    extensions: new Map(ext.rows.map((x) => [x.username, { name: x.user_name ?? x.display_name ?? "", email: x.email }])),
    dialing: d ? { country: d.country_code, national: d.national_prefix, international: d.international_prefix } : null,
  };
}

/** What apply() needs for each item to create. */
export interface Plan {
  people: Array<{ id: string; number: string; src: SrcPerson; email: string | null; mobile: string | null }>;
  queues: Array<{ id: string; number: string; src: SrcQueue; members: string[]; supervisors: string[]; no_answer: Resolved | null }>;
  groups: Array<{ id: string; number: string; src: SrcGroup; members: string[]; no_answer: Resolved | null }>;
  flows: Array<{ id: string; number: string; name: string; menus: MenuPlan[] }>;
}
export interface Preview { items: Item[]; notes: string[]; counts: Record<Kind, Record<Action, number>>; numbers: string[]; revision: string }

const KIND_WORD: Record<string, string> = { person: "an extension", queue: "a queue", group: "a ring group", menu: "a phone menu", paging: "a paging group", code: "a dial code" };
const STRATEGY_WORD: Record<string, string> = { longest_idle: "Longest idle agent first", fewest_answered: "Agent with the fewest calls first", most_skilled: "Most skilled agent first", round_robin: "Agents in turn", hunt: "Agents in order", ring_all: "Rings everyone" };
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A number as people write it to +country form, or null when it can't be done without guessing. */
export function toE164(raw: string, d: State["dialing"]): string | null {
  let s = raw.replace(/[^\d+]/g, "");
  if (d && !s.startsWith("+") && s.startsWith(d.international) && d.international) s = `+${s.slice(d.international.length)}`;
  else if (!s.startsWith("+") && s.startsWith("00")) s = `+${s.slice(2)}`;
  else if (d && !s.startsWith("+") && d.national && s.startsWith(d.national) && s.length >= 8) s = `+${d.country}${s.slice(d.national.length)}`;
  return /^\+[1-9][0-9]{6,14}$/.test(s) ? s : null;
}

export function build(src: Source, choices: Choices, state: State, created: Record<string, Created> = {}): { preview: Preview; plan: Plan } {
  const items: Item[] = [];
  const byId = new Map<string, Item>();
  const used = new Map<string, string>(); // number → what in this import has it
  const reservedForMenu = (n: string) => /^(30[0-9]{2}|70[0-9]{2}|9196|9300)$/.test(n) || state.emergency.includes(n);
  const valid: Record<Kind, { ok: (n: string) => boolean; rule: string }> = {
    person: { ok: (n) => /^[0-9]{3,6}$/.test(n) && !state.emergency.includes(n), rule: "An extension has 3 to 6 digits and can't be an emergency number" },
    group: { ok: (n) => /^[0-9]{3,6}$/.test(n) && !state.emergency.includes(n), rule: "A ring group number has 3 to 6 digits and can't be an emergency number" },
    queue: { ok: (n) => /^80[0-9]{2}$/.test(n), rule: "A queue number is between 8000 and 8099" },
    menu: { ok: (n) => /^[0-9]{4}$/.test(n) && !reservedForMenu(n), rule: "A menu number has 4 digits and can't be 30xx, 70xx, 9196, 9300 or an emergency number" },
  };
  const clash = (n: string): string | null => {
    const t = state.taken.get(n);
    if (t) return `${n} is already ${KIND_WORD[t.kind]} here${t.name ? ` (${t.name})` : ""}`;
    const u = used.get(n);
    return u ? `${n} is also given to ${u}` : null;
  };
  const free = (kind: Kind, n: string) => valid[kind].ok(n) && !clash(n);

  type Draft = { item: Item; auto: () => Iterable<string> };
  const waiting: Draft[] = [];
  const add = (kind: Kind, key: string, name: string, old: string, warnings: string[], here: { number: string } | null, auto: () => Iterable<string>, optional = false): Item => {
    const id = `${kind}:${key}`;
    const pick = choices.items[id];
    const item: Item = { id, kind, name, old_number: old, number: "", action: "create", can_renumber: true, warnings: [...warnings], details: [] };
    items.push(item);
    byId.set(id, item);
    if (here) { item.action = "exists"; item.number = here.number; item.can_renumber = false; return item; }
    if (pick?.include === false) { item.action = "skip"; return item; }
    const want = pick?.number ?? "";
    if (want) {
      item.number = want;
      const why = !valid[kind].ok(want) ? valid[kind].rule : clash(want);
      if (why) { item.action = "blocked"; item.problem = why; } else used.set(want, name);
    } else if (old && free(kind, old)) {
      item.number = old;
      used.set(old, name);
    } else if (!(optional && !old)) waiting.push({ item, auto });
    return item;
  };

  function* range(a: number, b: number) { for (let n = a; n <= b; n++) yield String(n); }
  /** Extension 10 becomes 110: the digits people know stay at the end. */
  function* longer(old: string) { if (/^[0-9]{1,2}$/.test(old)) for (const p of "123456789") yield p + old.padStart(2, "0"); }

  // ---- numbers: people first, because theirs are the ones everybody knows
  const mails = new Set<string>();
  const people: Array<{ item: Item; src: SrcPerson; email: string | null }> = [];
  for (const p of src.people) {
    const done = created[`person:${p.key}`];
    const byNumber = p.number ? state.extensions.get(p.number) : undefined;
    const byMail = p.email ? state.emails.get(p.email) : undefined;
    // What an earlier try made counts only while it is still there.
    let here: { number: string } | null = done && (done.number ? state.extensions.has(done.number) : byMail) ? { number: done.number } : null;
    if (!here && byNumber && (p.email && byNumber.email ? p.email === byNumber.email : same(byNumber.name, p.name))) here = { number: p.number };
    if (!here && byMail && (same(byMail.name, p.name) || !p.number)) here = { number: byMail.extension ?? "" };
    const item = add("person", p.key, p.name, p.number, p.warnings, here, () => longer(p.number), true);
    let email = p.email ?? null;
    if (item.action !== "exists") {
      if (email && byMail) { item.warnings.push(`${email} already signs in here as ${byMail.name}: this extension is created without a sign-in`); email = null; }
      else if (email && mails.has(email)) { item.warnings.push(`${email} is used by more than one person: this extension is created without a sign-in`); email = null; }
      else if (!email && item.action === "create") item.warnings.push("No e-mail address: the extension is created without a sign-in");
      if (email && item.action === "create") mails.add(email);
    } else if (!item.number) item.warnings.push("Already signs in here, but has no extension: give them one in Users");
    people.push({ item, src: p, email });
  }
  for (const g of src.groups) add("group", g.key, g.name, g.number, g.warnings,
    state.groups.find((x) => x.id === created[`group:${g.key}`]?.id || (x.number === g.number && same(x.name, g.name))) ?? null, () => longer(g.number));
  const queueHere = (q: SrcQueue) => {
    const done = created[`queue:${q.key}`];
    const x = state.queues.find((y) => y.id === done?.id) ?? state.queues.find((y) => same(y.display_name || y.name, q.name));
    return x ? { number: x.number ?? "" } : null;
  };
  for (const q of src.queues) add("queue", q.key, q.name, q.number, q.warnings, queueHere(q), () => range(8000, 8099));
  const flows = new Map<string, SrcMenu[]>();
  for (const m of src.menus) flows.set(m.flow, [...(flows.get(m.flow) ?? []), m]);
  const mainOf = (flow: string) => { const ms = flows.get(flow)!; return ms.find((m) => m.main) ?? ms[0]!; };
  for (const [flow, ms] of flows) {
    const m = mainOf(flow);
    const done = created[`menu:${flow}`];
    const here = state.menus.find((x) => x.flow_id === done?.id) ?? state.menus.find((x) => same(x.name, m.flow_name));
    const item = add("menu", flow, m.flow_name, m.number, ms.flatMap((x) => x.warnings.map((w) => (ms.length > 1 ? `${x.name}: ${w}` : w))), here ?? null, () => range(8100, 8999));
    if (ms.length > 1) item.details.push(`${ms.length} menus in one IVR`);
    for (const x of ms) if (x.recording) item.warnings.push(`Upload the recording "${x.recording}" again: until then ZenConnect reads the options out`);
  }
  for (const { item, auto } of waiting) {
    let got = "";
    for (const n of auto()) if (free(item.kind, n)) { got = n; break; }
    if (!got) {
      item.action = "blocked";
      item.problem = item.old_number ? clash(item.old_number) ?? valid[item.kind].rule : "There is no free number left: type one";
      if (item.kind === "person" || item.kind === "group") item.problem += ". Type another number";
      item.number = item.old_number;
      continue;
    }
    item.number = got;
    used.set(got, item.name);
    if (item.old_number) item.warnings.push(`The number changes from ${item.old_number} to ${got}`);
  }

  // ---- destinations
  const usable = (id: string) => { const i = byId.get(id); return i && (i.action === "create" || i.action === "exists") ? i : null; };
  const why = (id: string, what: string) => { const i = byId.get(id); return !i ? `${what} is not in the files` : i.action === "skip" ? `${i.name} is left out` : i.action === "blocked" ? `${i.name} has no number yet` : `${i.name} has no extension`; };
  const extensionOf = (key: string) => { const i = usable(`person:${key}`); return i?.number ? i : null; };
  const resolve = (d: Dest, flow: string | null): Resolved | string => {
    switch (d.to) {
      case "hangup": case "repeat": return { kind: d.to };
      case "unsupported": return `${d.what} can't be moved`;
      case "external": { const n = toE164(d.number, state.dialing); return n ? { kind: "external", number: n, label: n } : `the outside number ${d.number || "(empty)"} needs a country code`; }
      case "person": case "voicemail": { const i = extensionOf(d.key); return i ? { kind: d.to === "person" ? "extension" : "voicemail", number: i.number, label: i.name } : why(`person:${d.key}`, `Extension ${d.key}`); }
      case "queue": { const i = usable(`queue:${d.key}`); return i?.number ? { kind: "queue", number: i.number, label: i.name } : why(`queue:${d.key}`, `Queue ${d.key}`); }
      case "group": { const i = usable(`group:${d.key}`); return i ? { kind: "group", number: i.number, label: i.name } : why(`group:${d.key}`, `Ring group ${d.key}`); }
      case "menu": {
        const m = src.menus.find((x) => x.key === d.key);
        if (!m) return `Menu ${d.key} is not in the files`;
        if (m.flow === flow) return { kind: "node", menu: m.key, label: m.name };
        const i = usable(`menu:${m.flow}`);
        return i?.number ? { kind: "ivr", number: i.number, label: i.name } : why(`menu:${m.flow}`, `Menu ${d.key}`);
      }
    }
  };
  const show = (r: Resolved) => r.kind === "hangup" ? "ends the call" : r.kind === "repeat" ? "plays the menu again" : r.kind === "node" ? r.label : r.kind === "voicemail" ? `voicemail of ${r.label} (${r.number})` : r.kind === "external" ? r.number : `${r.label} (${r.number})`;
  const members = (keys: string[], item: Item) => {
    const out: string[] = [];
    let lost = 0;
    for (const k of keys) { const i = extensionOf(k); if (!i) lost++; else if (!out.includes(i.number)) out.push(i.number); }
    if (lost && item.action === "create") item.warnings.push(`${plural(lost, "member")} can't be added: not in the files, left out, or without an extension`);
    return out;
  };
  /** Destination when a queue or group isn't answered; a warning and nothing when it can't be moved. */
  const noAnswer = (d: Dest | undefined, item: Item, allowed: Array<Resolved["kind"]>): Resolved | null => {
    if (!d || item.action !== "create") return null;
    const r = resolve(d, null);
    const bad = typeof r === "string" ? r : !allowed.includes(r.kind) ? "that kind of destination isn't available here" : r.kind !== "hangup" && "number" in r && r.number === item.number ? "it points at itself" : null;
    if (bad) { item.warnings.push(`When nobody answers: ${bad}. Set it by hand`); return null; }
    item.details.push(`Nobody answers: ${show(r as Resolved)}`);
    return r as Resolved;
  };

  const plan: Plan = { people: [], queues: [], groups: [], flows: [] };
  for (const { item, src: p, email } of people) {
    if (p.email) item.details.push(p.email);
    if (item.action !== "create") continue;
    if (!item.number && !email) { item.action = "blocked"; item.problem = "There is no extension and no e-mail address: type an extension"; continue; }
    if (!item.number) item.warnings.push("No extension: they can sign in but have no phone until you type a number");
    if (!p.enabled) item.details.push("Sign-in switched off");
    if (p.voicemail_email && p.voicemail_email !== "off") item.details.push("Voicemail by e-mail");
    if (p.record_calls) item.details.push("Calls recorded");
    const mobile = p.mobile ? toE164(p.mobile, state.dialing) : null;
    if (p.mobile && !mobile) item.warnings.push(`The mobile number ${p.mobile} needs a country code and is left out`);
    plan.people.push({ id: item.id, number: item.number, src: p, email, mobile });
  }
  // A person with neither a number nor an address was blocked above; destinations below see that.
  for (const q of src.queues) {
    const item = byId.get(`queue:${q.key}`)!;
    if (item.action !== "create") continue;
    const m = members(q.members, item);
    item.details.push(STRATEGY_WORD[q.strategy]!, plural(m.length, "agent"));
    const no_answer = noAnswer(q.no_answer, item, ["extension", "voicemail", "queue", "group", "ivr", "hangup"]);
    plan.queues.push({ id: item.id, number: item.number, src: q, members: m, supervisors: members(q.supervisors, { ...item, warnings: [] }).slice(0, 20), no_answer });
  }
  for (const g of src.groups) {
    const item = byId.get(`group:${g.key}`)!;
    if (item.action !== "create") continue;
    const m = members(g.members, item).slice(0, 100);
    item.details.push(g.strategy === "hunt" ? "Rings members in order" : "Rings everyone", plural(m.length, "member"));
    const no_answer = noAnswer(g.no_answer, item, ["extension", "voicemail", "queue", "group", "external", "hangup"]);
    plan.groups.push({ id: item.id, number: item.number, src: g, members: m, no_answer });
  }
  for (const [flow, ms] of flows) {
    const item = byId.get(`menu:${flow}`)!;
    if (item.action !== "create") continue;
    const plans = ms.map((m): MenuPlan => {
      const at = ms.length > 1 ? `${m.name}: ` : "";
      const options: MenuPlan["options"] = [];
      for (const o of m.options) {
        const r = resolve(o.dest, flow);
        if (typeof r === "string") { item.warnings.push(`${at}key ${o.digit} is left out: ${r}`); continue; }
        options.push({ digit: o.digit, label: o.label || ("label" in r ? r.label : ""), dest: r });
        item.details.push(`${at}${o.digit}: ${show(r)}`);
      }
      const silent = m.no_input ? resolve(m.no_input, flow) : ({ kind: "hangup" } as Resolved);
      if (typeof silent === "string") item.warnings.push(`${at}no key pressed: ${silent}. The call ends instead`);
      const wrong = m.invalid ? resolve(m.invalid, flow) : null;
      if (typeof wrong === "string") item.warnings.push(`${at}wrong key: ${wrong}. The caller is treated as if no key was pressed`);
      const p: MenuPlan = { menu: m, options, no_input: typeof silent === "string" ? { kind: "hangup" } : silent, invalid: typeof wrong === "string" ? null : wrong };
      if (p.no_input.kind !== "hangup") item.details.push(`${at}No key: ${show(p.no_input)}`);
      if (m.direct_dial) item.details.push(`${at}Callers can dial an extension`);
      item.details.push(`${at}Callers hear: "${spokenMenu(p, choices.language)}"`);
      return p;
    });
    plan.flows.push({ id: item.id, number: item.number, name: mainOf(flow).flow_name, menus: plans });
  }

  const counts = Object.fromEntries((["person", "queue", "group", "menu"] as Kind[]).map((k) => [k, Object.fromEntries((["create", "exists", "skip", "blocked"] as Action[]).map((a) => [a, items.filter((i) => i.kind === k && i.action === a).length]))])) as Preview["counts"];
  // Everything the administrator approved, so that apply can refuse if the company changed meanwhile.
  const revision = createHash("sha256").update(JSON.stringify([items, choices.language])).digest("hex").slice(0, 32);
  return { preview: { items, notes: src.notes, counts, numbers: src.numbers, revision }, plan };
}

export const longestExtension = (state: State, plan: Plan) => Math.max(3, ...[...state.extensions.keys(), ...plan.people.map((p) => p.number)].map((n) => n.length));
export const flowOf = (f: Plan["flows"][number], lang: Lang, state: State, longest: number) => compileFlow(f.name, f.menus, lang, state.emergency, longest);

/** The queue as the ACD's API takes it, without its overflow (which may point at things not made yet). */
export function queueBody(q: Plan["queues"][number], name: string, agents: string[], lang: Lang): Record<string, unknown> {
  const s = q.src;
  return {
    name, display_name: s.name, number: q.number, channels: ["voice"], strategy: s.strategy, members: agents, supervisor_extensions: q.supervisors, prompt_language: lang,
    ...(s.ring_seconds ? { ring_timeout_seconds: clamp(s.ring_seconds, 5, 120) } : {}),
    ...(s.max_wait_seconds ? { max_wait_seconds: clamp(s.max_wait_seconds, 0, 86_400) } : {}),
    ...(s.max_waiting ? { max_waiting: clamp(s.max_waiting, 0, 10_000) } : {}),
    ...(s.sla_seconds ? { sla_seconds: clamp(s.sla_seconds, 0, 3600) } : {}),
    ...(s.sla_goal_pct ? { service_level_goal_pct: clamp(s.sla_goal_pct, 1, 100) } : {}),
    ...(s.wrap_up_seconds !== undefined ? { wrap_up_seconds: clamp(s.wrap_up_seconds, 0, 3600) } : {}),
    ...(s.recording ? { recording: s.recording } : {}),
  };
}

/** An IVR name nobody has yet: "Main menu", then "Main menu (2)". */
export function flowName(name: string, used: Set<string>): string {
  let n = name.slice(0, 110);
  for (let i = 2; used.has(n); i++) n = `${name.slice(0, 110)} (${i})`;
  used.add(n);
  return n;
}

/** snake_case name the ACD needs, unique in the company. */
export function queueName(display: string, used: Set<string>): string {
  const base = (display.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+|_+$/g, "") || "queue").slice(0, 34).replace(/_+$/, "");
  let n = base;
  for (let i = 2; used.has(n); i++) n = `${base}_${i}`;
  used.add(n);
  return n;
}
