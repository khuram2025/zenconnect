import { parseCsv } from "../lib/csv.js";
import {
  FileError, cleanEmail, emptySource, isObj, list, num, text, yes,
  type Dest, type SrcGroup, type SrcMenu, type SrcPerson, type SrcQueue, type Source, type Strategy,
} from "./model.js";

/**
 * 3CX exports. Two kinds:
 *  - the users CSV of the admin console;
 *  - JSON answers of the version 20 configuration API (OData `{"value": [...]}`), whose field names are in
 *    3CX's published API description.
 * Items are keyed by their 3CX number, which is unique across users, queues, groups and receptionists.
 */

type Rec = Record<string, unknown>;

const PASSWORDS = "Passwords and voicemail PINs in the file were not read. Everyone gets a new sign-in password.";

const squash = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
/** 3CX CSV header (letters and digits only) to our field. Only these columns are ever read. */
const CSV: Record<string, string> = {
  number: "number", extension: "number", extensionnumber: "number",
  firstname: "first", lastname: "last", displayname: "display",
  emailaddress: "email", email: "email",
  mobilenumber: "mobile", mobile: "mobile",
  enabled: "enabled", disabled: "disabled",
  recordcalls: "record", vmemailoptions: "vm", voicemailemailoptions: "vm",
  did: "did",
};

export const isThreeCxCsv = (header: string[]) => {
  const h = header.map(squash);
  return h.includes("number") && h.includes("firstname") && (h.includes("emailaddress") || h.includes("lastname"));
};

function vmMode(v: unknown): SrcPerson["voicemail_email"] {
  switch (squash(text(v))) {
    case "none": return "off";
    case "notification": return "notify";
    case "attachment": return "attach";
    case "attachmentanddelete": return "attach_delete";
    default: return undefined;
  }
}

function person(p: { number: string; first: string; last: string; display: string; email: unknown; mobile: unknown; enabled?: boolean; record?: boolean; vm?: SrcPerson["voicemail_email"] }): SrcPerson {
  const warnings: string[] = [];
  const email = cleanEmail(p.email);
  if (text(p.email) && !email) warnings.push(`The e-mail address "${text(p.email, 60)}" isn't valid`);
  return {
    key: p.number, number: p.number,
    name: text(p.display) || text([p.first, p.last].filter(Boolean).join(" ")) || p.number,
    ...(p.first ? { first_name: p.first.slice(0, 60) } : {}), ...(p.last ? { last_name: p.last.slice(0, 60) } : {}),
    ...(email ? { email } : {}), ...(text(p.mobile) ? { mobile: text(p.mobile, 32) } : {}),
    enabled: p.enabled ?? true,
    ...(p.record !== undefined ? { record_calls: p.record } : {}), ...(p.vm ? { voicemail_email: p.vm } : {}),
    warnings,
  };
}

export function readCsv(content: string, delimiter: string): Source {
  const rows = parseCsv(content, delimiter);
  const cols = (rows[0] ?? []).map((h) => CSV[squash(h)]);
  const out = emptySource("3cx");
  let secret = false;
  (rows[0] ?? []).forEach((h) => { if (/pass|pin|secret|auth/i.test(h)) secret = true; });
  let skipped = 0;
  for (const cells of rows.slice(1)) {
    const r: Record<string, string> = {};
    cols.forEach((k, i) => { if (k && !r[k]) r[k] = text(cells[i], 254); });
    if (!/^[0-9]{1,10}$/.test(r.number ?? "")) { skipped++; continue; }
    const off = yes(r.disabled);
    out.people.push(person({
      number: r.number!, first: r.first ?? "", last: r.last ?? "", display: r.display ?? "", email: r.email, mobile: r.mobile,
      enabled: yes(r.enabled) ?? (off === undefined ? true : !off), record: yes(r.record), vm: vmMode(r.vm),
    }));
    for (const d of (r.did ?? "").split(/[:;,|\s]+/)) if (/^\+?[0-9*]{3,20}$/.test(d)) out.numbers.push(d);
  }
  if (skipped) out.notes.push(`${skipped} row${skipped === 1 ? "" : "s"} without an extension number ${skipped === 1 ? "was" : "were"} left out.`);
  if (secret) out.notes.push(PASSWORDS);
  out.notes.push("Roles and departments are not moved: everyone becomes an agent, and you choose who is an administrator or supervisor.");
  return out;
}

const DEST: Record<string, "person" | "voicemail" | "queue" | "group" | "menu"> = {
  extension: "person", voicemail: "voicemail", voicemailofdestination: "voicemail", queue: "queue", ringgroup: "group", ivr: "menu",
};

/** A `Pbx.Destination` {To, Number, External}. */
function destination(v: unknown): Dest | undefined {
  if (!isObj(v)) return undefined;
  const to = squash(text(v.To));
  if (!to || to === "none") return { to: "hangup" };
  if (to === "external") return { to: "external", number: text(v.External, 40) || text(v.Number, 40) };
  const kind = DEST[to];
  const key = text(v.Number, 20);
  return kind && key ? { to: kind, key } : { to: "unsupported", what: text(v.To, 40) };
}

/** `ForwardType` + `ForwardDN` of a digital receptionist. */
function forward(type: unknown, dn: unknown): Dest {
  const t = squash(text(type));
  const key = text(dn, 40);
  if (t === "endcall") return { to: "hangup" };
  if (t === "repeatprompt") return { to: "repeat" };
  const kind = DEST[t];
  if (kind && key) return { to: kind, key };
  return { to: "unsupported", what: ({ callbyname: "Call by name", custominput: "Custom input" } as Record<string, string>)[t] ?? (text(type, 40) || "Unknown") };
}

const STRATEGY: Record<string, [Strategy, string?]> = {
  ringall: ["ring_all"], hunt: ["hunt"], longestwaiting: ["longest_idle"], fewestanswered: ["fewest_answered"], nextagent: ["round_robin"],
  huntrandomstart: ["round_robin", "Random start became round robin"],
  leasttalktime: ["longest_idle", "Least talk time became longest idle"],
  huntby3s: ["hunt", "Hunt by threes became ringing one agent at a time"],
  first3available: ["hunt", "First three available became ringing one agent at a time"],
};

const hasRoute = (v: unknown) => isObj(v) && isObj(v.Route) && !["", "none"].includes(squash(text(v.Route.To)));
function routes(r: Rec): string[] {
  const w: string[] = [];
  if (hasRoute(r.OutOfOfficeRoute) || hasRoute(r.HolidaysRoute) || hasRoute(r.BreakRoute))
    w.push("Office hours, break and holiday routing is not moved: set it with Business hours");
  return w;
}

function queue(r: Rec): SrcQueue {
  const warnings = routes(r);
  const p = squash(text(r.PollingStrategy));
  const [strategy, note] = STRATEGY[p] ?? (p.startsWith("skillbased")
    ? (["most_skilled", "Skill groups are not moved: give agents their skills in Queues"] as [Strategy, string])
    : (["longest_idle", p ? `The ring order "${text(r.PollingStrategy, 40)}" became longest idle` : undefined] as [Strategy, string?]));
  if (note) warnings.push(note);
  if (r.EnableIntro === true && text(r.IntroFile)) warnings.push(`Upload the greeting "${text(r.IntroFile, 60)}" again`);
  if (list(r.ComfortPrompts).length && r.ComfortPromptsEnabled !== false) warnings.push("Upload the waiting messages again");
  if (text(r.OnHoldFile)) warnings.push("The hold music file is not in the export");
  if (r.PriorityQueue === true) warnings.push("Queue priority is not moved");
  const rec = squash(text(r.Recording));
  if (rec === "asktooptin") warnings.push("Asking callers to agree to recording became letting them opt out: check that this is allowed where you are");
  const pos = (v: unknown) => { const n = num(v); return n !== undefined && n > 0 ? n : undefined; };
  const no_answer = destination(r.ForwardNoAnswer);
  return {
    key: text(r.Number, 20), number: text(r.Number, 20), name: text(r.Name) || `Queue ${text(r.Number, 20)}`, strategy,
    members: list(r.Agents).filter(isObj).map((a) => text(a.Number, 20)).filter(Boolean),
    supervisors: list(r.Managers).filter(isObj).map((a) => text(a.Number, 20)).filter(Boolean),
    ring_seconds: pos(r.RingTimeout), max_wait_seconds: pos(r.MasterTimeout), max_waiting: pos(r.MaxCallersInQueue),
    sla_seconds: pos(r.SLATime), wrap_up_seconds: pos(r.WrapUpTime),
    ...(rec === "allowtooptout" || rec === "asktooptin" ? { recording: "opt_out" as const } : rec === "disabled" ? { recording: "off" as const } : {}),
    ...(no_answer ? { no_answer } : {}), warnings,
  };
}

function group(r: Rec): SrcGroup {
  const s = squash(text(r.RingStrategy));
  const no_answer = destination(r.ForwardNoAnswer);
  return {
    key: text(r.Number, 20), number: text(r.Number, 20), name: text(r.Name, 80) || `Ring group ${text(r.Number, 20)}`,
    strategy: s === "hunt" ? "hunt" : "ring_all",
    members: list(r.Members).filter(isObj).map((a) => text(a.Number, 20)).filter(Boolean),
    ...(num(r.RingTime) ? { ring_seconds: num(r.RingTime) } : {}), ...(no_answer ? { no_answer } : {}), warnings: routes(r),
  };
}

function menu(r: Rec): SrcMenu {
  const number = text(r.Number, 20);
  const name = text(r.Name) || `Menu ${number}`;
  const options: SrcMenu["options"] = [];
  const warnings = routes(r);
  for (const f of list(r.Forwards).filter(isObj)) {
    // "Key1", "1" and "D1" have all been seen for the key in descriptions of this field.
    const digit = /([0-9*#])$/.exec(text(f.Input, 20))?.[1];
    if (!digit) { warnings.push(`A key written as "${text(f.Input, 20)}" was not understood`); continue; }
    if (options.some((o) => o.digit === digit)) { warnings.push(`Key ${digit} was listed twice: the first one is used`); continue; }
    options.push({ digit, label: "", dest: forward(f.ForwardType, f.ForwardDN) });
  }
  const invalid = text(r.InvalidKeyForwardDN, 20);
  return {
    key: number, flow: number, flow_name: name, main: true, number, name,
    ...(text(r.PromptFilename) ? { recording: text(r.PromptFilename, 80) } : {}),
    options, ...(num(r.Timeout) ? { timeout_seconds: num(r.Timeout) } : {}), attempts: 1,
    no_input: text(r.TimeoutForwardType) ? forward(r.TimeoutForwardType, r.TimeoutForwardDN) : { to: "hangup" },
    ...(invalid ? { invalid: { to: "unsupported" as const, what: `number ${invalid}` }, } : {}),
    direct_dial: r.TransferEnable !== false, warnings,
  };
}

type Kind = "user" | "queue" | "group" | "menu" | "other";
function kindOf(r: Rec): Kind {
  if ("PollingStrategy" in r || "MasterTimeout" in r) return "queue";
  if ("RingStrategy" in r) return "group";
  if ("Forwards" in r || "IVRType" in r || "TimeoutForwardType" in r) return "menu";
  if ("FirstName" in r || "LastName" in r || "EmailAddress" in r) return "user";
  return "other";
}

/** Every record in an API answer or in a bundle of answers ({"users": {...}, "queues": {...}}). */
function records(v: unknown, depth = 0): Rec[] {
  if (Array.isArray(v)) return v.flatMap((x) => records(x, depth + 1));
  if (!isObj(v) || depth > 4) return [];
  if (kindOf(v) !== "other") return [v];
  return Object.values(v).flatMap((x) => (isObj(x) || Array.isArray(x) ? records(x, depth + 1) : []));
}

export const isThreeCxJson = (v: unknown) => records(v).length > 0;

export function readJson(v: unknown): Source {
  const out = emptySource("3cx");
  let secret = false;
  let bad = 0;
  for (const r of records(v)) {
    if (!/^[0-9]{1,10}$/.test(text(r.Number, 20))) { bad++; continue; }
    switch (kindOf(r)) {
      case "user":
        secret ||= ["AuthPassword", "AccessPassword", "DeskphonePassword", "VMPIN", "AuthID"].some((k) => text(r[k]) !== "");
        out.people.push(person({
          number: text(r.Number, 20), first: text(r.FirstName, 60), last: text(r.LastName, 60), display: text(r.DisplayName), email: r.EmailAddress, mobile: r.Mobile,
          enabled: r.Enabled !== false, record: typeof r.RecordCalls === "boolean" ? r.RecordCalls : undefined,
          vm: r.VMEnabled === false ? "off" : vmMode(r.VMEmailOptions),
        }));
        break;
      case "queue": out.queues.push(queue(r)); break;
      case "group":
        if (squash(text(r.RingStrategy)) === "paging") out.notes.push(`Paging group ${text(r.Number, 20)} (${text(r.Name, 80)}) is not moved: create it in Departments and groups.`);
        else out.groups.push(group(r));
        break;
      case "menu": {
        const t = squash(text(r.IVRType));
        if (t && t !== "default") out.notes.push(`Digital receptionist ${text(r.Number, 20)} (${text(r.Name, 80)}) runs a script or a wake-up service and is not moved.`);
        else out.menus.push(menu(r));
        break;
      }
      default:
    }
  }
  if (!out.people.length && !out.queues.length && !out.groups.length && !out.menus.length && !out.notes.length) throw new FileError("No 3CX users, queues, ring groups or receptionists were found in it");
  if (bad) out.notes.push(`${bad} record${bad === 1 ? "" : "s"} without a number ${bad === 1 ? "was" : "were"} left out.`);
  if (secret) out.notes.push(PASSWORDS);
  if (out.people.length) out.notes.push("Roles and departments are not moved: everyone becomes an agent, and you choose who is an administrator or supervisor.");
  return out;
}

/** 3CX gives the wrong-key destination as a bare number: find out what it is once every file is read. */
export function settleNumbers(s: Source): void {
  const kinds: Array<["person" | "queue" | "group" | "menu", Array<{ key: string }>]> = [["person", s.people], ["queue", s.queues], ["group", s.groups], ["menu", s.menus]];
  for (const m of s.menus) {
    const n = m.invalid?.to === "unsupported" ? /^number (\d+)$/.exec(m.invalid.what)?.[1] : undefined;
    if (!n) continue;
    const hit = kinds.find(([, items]) => items.some((x) => x.key === n));
    if (hit) m.invalid = { to: hit[0], key: n };
  }
}
