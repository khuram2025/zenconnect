import { LineCounter, parseDocument } from "yaml";
import { parseCsv } from "../lib/csv.js";
import {
  FileError, cleanEmail, emptySource, isObj, list, num, text,
  type Dest, type Source, type SrcMenu, type SrcPerson, type SrcQueue, type Strategy,
} from "./model.js";

/**
 * Genesys Cloud exports: the CX as Code configuration export (Terraform JSON), the people CSV and
 * Architect call flows as YAML.
 *
 * Genesys gives queues no number to dial, so the preview gives each one a number. Queues are keyed by
 * name (call flows refer to them that way), people by e-mail address.
 */

type Rec = Record<string, unknown>;

export const lower = (s: string) => s.trim().toLowerCase();
const first = (v: unknown): Rec => (Array.isArray(v) ? (isObj(v[0]) ? v[0] : {}) : isObj(v) ? v : {});

// ---------------------------------------------------------------------------- people CSV

export const isPeopleCsv = (header: string[]) => {
  const h = header.map((x) => lower(x));
  return h.includes("name") && h.includes("email") && (h.includes("extension") || h.includes("queues") || h.includes("roles_divisions"));
};

export function readPeopleCsv(content: string, delimiter: string): Source {
  const rows = parseCsv(content, delimiter);
  const header = (rows[0] ?? []).map((h) => lower(h));
  const col = (cells: string[], name: string) => { const i = header.indexOf(name); return i < 0 ? "" : text(cells[i], 2000); };
  const out = emptySource("genesys");
  const queues = new Map<string, SrcQueue>();
  let bad = 0;
  let skills = false;
  for (const cells of rows.slice(1)) {
    const email = cleanEmail(col(cells, "email"));
    if (!email) { bad++; continue; }
    const ext = col(cells, "extension");
    out.people.push({
      key: email, number: /^[0-9]{1,10}$/.test(ext) ? ext : "", name: col(cells, "name").slice(0, 120) || email, email, enabled: true,
      warnings: ext && !/^[0-9]{1,10}$/.test(ext) ? [`The extension "${ext.slice(0, 20)}" isn't a number`] : [],
    });
    skills ||= col(cells, "skills") !== "";
    for (const q of col(cells, "queues").split(",").map((x) => x.trim().slice(0, 120)).filter(Boolean)) {
      const at = queues.get(lower(q)) ?? { key: lower(q), number: "", name: q, strategy: "longest_idle", members: [], supervisors: [], warnings: ["Only the name and members were in the file: check the ring time and service level"] } satisfies SrcQueue;
      at.members.push(email);
      queues.set(lower(q), at);
    }
  }
  out.queues.push(...queues.values());
  if (bad) out.notes.push(`${bad} row${bad === 1 ? "" : "s"} without a valid e-mail address ${bad === 1 ? "was" : "were"} left out.`);
  if (skills) out.notes.push("Skills are not moved: give agents their skills in Queues.");
  out.notes.push("Roles and divisions are not moved: everyone becomes an agent, and you choose who is an administrator or supervisor.");
  return out;
}

// ---------------------------------------------------------------------------- CX as Code JSON

/** `resource.<type>`: {label: {...}}, or the list form [{label: {...}}]. */
function resources(doc: Rec, type: string): Array<[string, Rec]> {
  const all = doc.resource;
  const out: Array<[string, Rec]> = [];
  for (const block of Array.isArray(all) ? all : [all]) {
    if (!isObj(block)) continue;
    for (const byLabel of Array.isArray(block[type]) ? (block[type] as unknown[]) : [block[type]]) {
      if (!isObj(byLabel)) continue;
      for (const [label, r] of Object.entries(byLabel)) out.push([label, first(r)]);
    }
  }
  return out;
}
/** "${genesyscloud_user.jane.id}" → "jane". */
const ref = (v: unknown, type: string): string | null =>
  new RegExp(`^\\$\\{(?:data\\.)?${type}\\.([A-Za-z0-9_-]+)\\.[a-z_]+\\}$`).exec(text(v, 300))?.[1] ?? null;

export const isTerraform = (v: unknown): v is Rec =>
  isObj(v) && (Array.isArray(v.resource) ? v.resource : [v.resource]).some((b) => isObj(b) && Object.keys(b).some((k) => k.startsWith("genesyscloud_")));

const EVALUATION: Record<string, Strategy> = { BEST: "most_skilled", ALL: "longest_idle", NONE: "longest_idle" };

export function readTerraform(doc: Rec): Source {
  const out = emptySource("genesys");
  const users = new Map<string, string>();
  let secret = false;
  let skills = false;
  for (const [label, u] of resources(doc, "genesyscloud_user")) {
    const email = cleanEmail(u.email);
    if (!email) { out.notes.push(`The person "${text(u.name) || label}" has no valid e-mail address and was left out.`); continue; }
    users.set(label, email);
    secret ||= text(u.password) !== "";
    skills ||= list(u.routing_skills).length > 0;
    const phones = list(first(u.addresses).phone_numbers).filter(isObj);
    const work = phones.find((p) => /^[0-9]{1,10}$/.test(text(p.extension)) && !/^MOBILE$/i.test(text(p.type))) ?? phones.find((p) => /^[0-9]{1,10}$/.test(text(p.extension)));
    const mobile = phones.find((p) => /^MOBILE$/i.test(text(p.type)) && text(p.number));
    out.people.push({
      key: email, number: work ? text(work.extension, 10) : "", name: text(u.name) || email, email,
      ...(mobile ? { mobile: text(mobile.number, 32) } : {}),
      enabled: lower(text(u.state) || "active") !== "inactive", warnings: [],
    } satisfies SrcPerson);
  }
  for (const [label, q] of resources(doc, "genesyscloud_routing_queue")) {
    const name = text(q.name) || label;
    const call = first(q.media_settings_call);
    const warnings: string[] = [];
    const members: string[] = [];
    let missing = 0;
    const rows = list(q.members).filter(isObj).map((m) => ({ ring: num(m.ring_num) ?? 1, email: users.get(ref(m.user_id, "genesyscloud_user") ?? "") }));
    for (const m of rows.sort((a, b) => a.ring - b.ring)) { if (m.email) members.push(m.email); else missing++; }
    if (missing) warnings.push(`${missing} member${missing === 1 ? "" : "s"} ${missing === 1 ? "is" : "are"} not in the file`);
    if (list(q.bullseye_rings).length) warnings.push("Bullseye rings are not moved: members are in ring order");
    if (list(q.groups).length || list(q.teams).length || list(q.skill_groups).length) warnings.push("Members who come from a group, team or skill group are not in the file: add them in Queues");
    if (text(q.queue_flow_id)) warnings.push("The in-queue flow (music and messages) is not moved");
    if (list(q.agent_owned_routing).length || list(q.conditional_group_routing_rules).length || list(q.routing_rules).length) warnings.push("Preferred agent and conditional routing rules are not moved");
    const acw = num(q.acw_timeout_ms);
    const sla = num(call.service_level_duration_ms);
    const goal = num(call.service_level_percentage);
    out.queues.push({
      key: lower(name), number: "", name, strategy: EVALUATION[text(q.skill_evaluation_method).toUpperCase()] ?? "longest_idle", members, supervisors: [],
      ...(num(call.alerting_timeout_sec) ? { ring_seconds: num(call.alerting_timeout_sec) } : {}),
      ...(acw !== undefined ? { wrap_up_seconds: acw / 1000 } : {}),
      ...(sla ? { sla_seconds: sla / 1000 } : {}), ...(goal ? { sla_goal_pct: goal <= 1 ? goal * 100 : goal } : {}), warnings,
    });
  }
  for (const [label, i] of resources(doc, "genesyscloud_architect_ivr")) {
    const numbers = list(i.dnis).map((d) => text(d, 24)).filter((d) => /^\+?[0-9]{3,15}$/.test(d));
    out.numbers.push(...numbers);
    if (text(i.closed_hours_flow_id) || text(i.holiday_hours_flow_id) || text(i.schedule_group_id))
      out.notes.push(`Call route "${text(i.name) || label}" has opening hours: set them with Business hours, they are not moved.`);
  }
  const flows = resources(doc, "genesyscloud_flow");
  if (flows.length) out.notes.push(`${flows.length} call flow${flows.length === 1 ? " is" : "s are"} listed in this file only by name. Add ${flows.length === 1 ? "its" : "their"} YAML file${flows.length === 1 ? "" : "s"} to move the menus.`);
  if (secret) out.notes.push("Passwords in the file were not read. Everyone gets a new sign-in password.");
  if (skills) out.notes.push("Skills are not moved: give agents their skills in Queues.");
  if (out.people.length) out.notes.push("Roles and divisions are not moved: everyone becomes an agent, and you choose who is an administrator or supervisor.");
  if (!out.people.length && !out.queues.length && !out.numbers.length) throw new FileError("No Genesys people, queues or call routes were found in it");
  return out;
}

// ---------------------------------------------------------------------------- Architect YAML

/** Architect writes a value as {lit: x}, {tts: "..."} or {exp: "..."}; only fixed values can be moved. */
const lit = (v: unknown): unknown => (isObj(v) && "lit" in v ? v.lit : undefined);
const litName = (v: unknown): string => { const x = lit(v); return isObj(x) ? text(x.name) : text(x); };
const speech = (v: unknown): string => (isObj(v) ? text(v.tts, 1000) : "");
const seconds = (v: unknown): number | undefined => { const x = lit(v); return isObj(x) ? num(x.seconds) ?? (num(x.ms) !== undefined ? num(x.ms)! / 1000 : undefined) : undefined; };
const DTMF: Record<string, string> = { star: "*", asterisk: "*", pound: "#", hash: "#" };
const digitOf = (v: unknown) => { const s = lower(text(v)).replace(/^digit_/, ""); return /^[0-9*#]$/.test(s) ? s : DTMF[s] ?? ""; };

export const readYaml = (content: string): unknown => {
  const doc = parseDocument(content, { lineCounter: new LineCounter(), logLevel: "silent" });
  if (doc.errors.length) throw new FileError(`It isn't valid YAML (line ${doc.errors[0]!.linePos?.[0].line ?? "?"})`);
  // Aliases can make a small file expand into a huge one.
  try { return doc.toJS({ maxAliasCount: 100 }); } catch { throw new FileError("It repeats itself too many times to be read"); }
};
export const isArchitect = (v: unknown): v is Rec => isObj(v) && isObj(v.inboundCall);

/** The last part of "/inboundCall/menus/menu[Main Menu_10]" or "./menus/menu[mainMenu]". */
const target = (v: unknown): string => /\[([^\]]+)\]\s*$/.exec(text(v, 300))?.[1] ?? "";

export function readArchitect(doc: Rec, file: string): Source {
  const out = emptySource("genesys");
  const f = doc.inboundCall as Rec;
  const flowName = text(f.name) || file.replace(/\.[^.]+$/, "").slice(0, 120);
  const flow = lower(flowName);
  const menus = list(f.menus).filter(isObj).map((m) => first(m.menu));
  const tasks = new Map(list(f.tasks).filter(isObj).map((t) => first(t.task)).flatMap((t) => [[text(t.refId), t], [text(t.name), t]] as Array<[string, Rec]>));
  const refs = new Map(menus.flatMap((m, i) => [[text(m.refId), i], [text(m.name), i]] as Array<[string, number]>).filter(([k]) => k));
  const key = (i: number) => `${flow}#${i}`;
  const jump = (r: unknown): Dest => { const i = refs.get(target(r)); return i === undefined ? { to: "unsupported", what: "a menu that is not in the file" } : { to: "menu", key: key(i) }; };

  /** A task or choice made only of messages and one transfer has a clear destination; anything else is logic. */
  const fromActions = (actions: unknown[], what: string, depth = 0): Dest => {
    for (const a of actions) {
      if (!isObj(a)) continue;
      const [type, v] = Object.entries(a)[0] ?? [];
      const o = first(v);
      switch (type) {
        case "playAudio": continue;
        case "disconnect": return { to: "hangup" };
        case "transferToAcd": return toQueue(o);
        case "transferToUser": return toUser(o, "person");
        case "transferToVoicemail": return toUser(o, "voicemail");
        case "transferToNumber": return toNumber(o);
        case "jumpToMenu": return jump(o.targetMenuRef);
        case "jumpToTask": { const t = tasks.get(target(o.targetTaskRef)); return t && depth < 5 ? fromActions(list(t.actions), what, depth + 1) : { to: "unsupported", what }; }
        default: return { to: "unsupported", what };
      }
    }
    return { to: "hangup" };
  };
  const toQueue = (o: Rec): Dest => { const n = litName(o.targetQueue); return n ? { to: "queue", key: lower(n) } : { to: "unsupported", what: "a queue chosen while the call runs" }; };
  const toUser = (o: Rec, to: "person" | "voicemail"): Dest => { const n = litName(o.targetUser); return n ? { to, key: lower(n) } : { to: "unsupported", what: "a person chosen while the call runs" }; };
  const toNumber = (o: Rec): Dest => { const n = text(lit(o.targetNumber), 40).replace(/^tel:/i, ""); return n ? { to: "external", number: n } : { to: "unsupported", what: "a number worked out while the call runs" }; };

  const choice = (type: string, o: Rec): Dest => {
    switch (type) {
      case "menuDisconnect": return { to: "hangup" };
      case "menuTransferToAcd": return toQueue(o);
      case "menuTransferToUser": return toUser(o, "person");
      case "menuTransferToVoicemail": return toUser(o, "voicemail");
      case "menuTransferToNumber": return toNumber(o);
      case "menuJumpToMenu": case "menuSubMenu": return jump(o.targetMenuRef);
      case "menuRepeatMenu": return { to: "repeat" };
      case "menuTask": return fromActions(list(first(o.task).actions), `the task "${text(o.name) || "unnamed"}"`);
      case "menuJumpToTask": { const t = tasks.get(target(o.targetTaskRef)); return t ? fromActions(list(t.actions), `the task "${text(t.name) || "unnamed"}"`) : { to: "unsupported", what: "a task that is not in the file" }; }
      case "menuTransferToFlow": return { to: "unsupported", what: "another call flow" };
      default: return { to: "unsupported", what: type.replace(/^menu/, "").replace(/([A-Z])/g, " $1").trim().toLowerCase() || "something unknown" };
    }
  };

  const startRef = target(f.startUpRef);
  let start = refs.get(startRef);
  const startTask = start === undefined ? tasks.get(startRef) : undefined;
  if (startTask) {
    const d = fromActions(list(startTask.actions), "logic");
    if (d.to === "menu") start = menus.findIndex((_, i) => key(i) === d.key);
    else out.notes.push(`Call flow "${flowName}" starts with logic (${text(startTask.name) || "a task"}) that is not moved: callers start at the first menu.`);
  }
  if (!menus.length) out.notes.push(`Call flow "${flowName}" has no menus, so there is nothing to move from it. Build it again in IVRs.`);
  if (start === undefined || start < 0) start = 0;

  const flowMenu = first(f.settingsMenu);
  const greeting = speech(f.initialGreeting);
  menus.forEach((m, i) => {
    const own = first(m.settingsMenu);
    const setting = <T>(name: string, read: (v: unknown) => T | undefined): T | undefined => read(own[name]) ?? read(flowMenu[name]);
    const warnings: string[] = [];
    const options: SrcMenu["options"] = [];
    for (const c of list(m.choices).filter(isObj)) {
      const [type, v] = Object.entries(c)[0] ?? ["", {}];
      const o = first(v);
      const digit = digitOf(o.dtmf);
      const label = text(o.name, 80);
      if (!digit) { warnings.push(`"${label || type}" has no key (speech only) and is left out`); continue; }
      if (options.some((x) => x.digit === digit)) { warnings.push(`Key ${digit} was listed twice: the first one is used`); continue; }
      options.push({ digit, label, dest: choice(type, o) });
    }
    const said = speech(m.audio);
    const words = [i === start ? greeting : "", said].filter(Boolean).join(" ");
    if (isObj(m.audio) && !said) warnings.push("What callers hear is a recording or is worked out while the call runs: ZenConnect reads the options until you upload one");
    const wait = setting("menuSelectionTimeout", seconds);
    const repeat = setting("repeatCount", (x) => num(lit(x)));
    out.menus.push({
      key: key(i), flow, flow_name: flowName, main: i === start, number: "", name: text(m.name) || flowName,
      // {{...}} is a value filled in during the call; the words around it would make no sense without it.
      ...(said && !/\{\{|\$\{/.test(words) ? { text: words } : {}),
      options, ...(wait ? { timeout_seconds: wait } : {}), attempts: (repeat ?? 2) + 1, no_input: { to: "hangup" },
      direct_dial: setting("listenForExtensionDialing", (x) => { const l = lit(x); return typeof l === "boolean" ? l : undefined; }) ?? false, warnings,
    });
  });
  if (list(f.states).length || isObj(f.settingsBotFlow)) out.notes.push(`Call flow "${flowName}" also has states or a bot, which are not moved.`);
  return out;
}

/** Flows name people, not addresses: find the person once every file is read. */
export function settlePeople(s: Source): void {
  const byName = new Map<string, string[]>();
  for (const p of s.people) byName.set(lower(p.name), [...(byName.get(lower(p.name)) ?? []), p.key]);
  const fix = (d: Dest | undefined): Dest | undefined => {
    if (!d || (d.to !== "person" && d.to !== "voicemail") || s.people.some((p) => p.key === d.key)) return d;
    const hits = byName.get(d.key) ?? [];
    return hits.length === 1 ? { to: d.to, key: hits[0]! } : { to: "unsupported", what: hits.length ? `"${d.key}", a name more than one person has` : `"${d.key}", who is not in the files` };
  };
  for (const m of s.menus) { for (const o of m.options) o.dest = fix(o.dest)!; m.no_input = fix(m.no_input); m.invalid = fix(m.invalid); }
}
