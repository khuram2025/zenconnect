import {advancedPlan} from "./admin-advanced.js";
import { operations } from "./admin-catalog.js";
import { operationalRead } from "./admin-conversation.js";
import { Problem } from "../lib/problem.js";
import { z } from "zod";
export type Row = Record<string, any>;
type Change = { method: "POST" | "PATCH" | "PUT" | "DELETE"; path: string; body?: Row };
export type Transport = (path: string, method?: Change["method"] | "GET", body?: Row) => Promise<Row>;
export type RequestPlan = { resource: string; action: string; target: string; fields: Row; filter?: string };
export const sections: Record<string, string> = {
  ...operations,
  overview: "overview",
  calls: "calls",
  user: "users",
  extension: "extensions",
  department: "departments",
  group: "departments",
  queue: "queues",
  agent: "queues",
  device: "phones",
  model: "phones",
  ivr: "ivr",
  receptionist: "receptionist",
  ivr_number: "ivr",
  schedule: "hours",
  trunk: "lines",
  did: "lines",
  inbound: "call-rules?tab=inbound",
  outbound: "call-rules?tab=outbound",
  rate: "call-rules?tab=rates",
  tariff: "call-rules?tab=rates",
  cost: "call-rules",
  help: "overview",
};
export const clarify = (message: string) => new Problem(422, "clarify", "More information needed", message);
export type Plan = {
  title: string;
  label: string;
  summary?: string;
  rows?: Row[];
  before?: Row;
  after?: Row;
  state?: unknown;
  write?: Change;
  risk?: boolean;
  warning?: string;
  verify?: (out: Row) => Promise<boolean>;
};
type Context = {
  tid: string;
  uid: string;
  call: Transport;
  source: string;
  stats: (type: string, period: string) => Promise<Row[]>;
};
const eq = (a: unknown, b: unknown) =>
  String(a ?? "")
    .trim()
    .toLowerCase() ===
  String(b ?? "")
    .trim()
    .toLowerCase();
const num = (v: string) => /^[0-9]{3,6}$/.test(v);
const unique = (a: string[]) => new Set(a).size === a.length;
const text = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^<>\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/u);
const digits = z.string().regex(/^\+?\d{1,15}$/);
const ext = z.string().regex(/^\d{3,6}$/);
const pos = (max: number, min = 0) => z.number().int().min(min).max(max);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Fields = z
  .object({
    version: pos(999999, 1),
    voicemail: z.boolean(),
    call_waiting: z.boolean(),
    name: text,
    number: digits,
    extension: ext,
    condition: z.enum(["busy", "offline", "no_answer"]),
    operator: ext,
    email: z.email().max(254),
    enabled: z.boolean(),
    language: z.enum(["en", "ar"]),
    schedule: text,
    department: text,
    flow: text,
    trunk: text,
    mac: z.string().regex(/^(?:[0-9a-f]{2}[:-]?){5}[0-9a-f]{2}$/i),
    model: text,
    profile: text,
    members: z.array(ext).min(1).max(30).refine(unique),
    strategy: z.enum(["ring_all", "round_robin", "hunt", "longest_idle", "fewest_answered", "most_skilled"]),
    ring_seconds: pos(300, 1),
    wait_seconds: pos(86400),
    wrap_seconds: pos(3600),
    sla_seconds: pos(3600, 1),
    max_waiting: pos(10000),
    default_priority: pos(9),
    short_abandon_seconds: pos(120),
    mailbox_limit_mb: pos(102400, 10),
    chat_capacity: pos(50),
    email_capacity: pos(50),
    whatsapp_capacity: pos(50),
    timezone: text,
    days: z
      .array(z.enum(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]))
      .min(1)
      .max(7)
      .refine(unique),
    open: time,
    close: time,
    holiday: text,
    date: z.iso.date(),
    end_date: z.iso.date(),
    greeting: text,
    options: z
      .array(
        z
          .object({ key: z.string().regex(/^\d$/), type: z.enum(["queue", "extension"]), value: ext })
          .strict(),
      )
      .min(1)
      .max(10),
    type: z.enum(["queue", "extension", "voicemail", "ring_group", "ivr"]),
    destination: text,
    state: z.enum(["open", "closed", "holiday"]),
    prefix: digits,
    block: z.boolean(),
    strip: pos(20),
    currency: z.string().regex(/^[A-Z]{3}$/),
    per_minute: z.number().nonnegative().max(1000000),
    connection_fee: z.number().nonnegative().max(1000000),
  })
  .partial()
  .strict();
const valid: Record<string, string> = {
  user: "name email extension language enabled",
  extension: "name number ring_seconds voicemail call_waiting schedule condition type destination",
  agent: "name extension enabled chat_capacity email_capacity whatsapp_capacity",
  skill: "name",
  channel: "enabled",
  device: "name model mac profile extension enabled",
  queue:
    "number name members strategy ring_seconds wait_seconds wrap_seconds sla_seconds max_waiting default_priority short_abandon_seconds type destination enabled",
  group: "number name members strategy department ring_seconds enabled",
  department: "name schedule operator members",
  schedule: "name timezone days open close date end_date holiday",
  ivr: "name language greeting options schedule version",
  receptionist: "name language greeting options schedule version",
  ivr_number: "number flow enabled",
  inbound: "name number type destination schedule state enabled",
  outbound: "name prefix trunk block extension strip enabled",
  did: "number type destination trunk enabled",
  trunk: "enabled",
  tariff: "name currency",
  rate: "prefix per_minute connection_fee",
  cost: "number extension",
};
const cols: Record<string, string> = {
  user: "extension display_name roles disabled language",
  extension: "extension display_name user_name",
  agent: "extension display_name enabled capacity",
  skill: "name description",
  campaign: "name mode status queue_number ai_voice max_attempts",
  channel: "name kind enabled status last_checked_at",
  ai_agent: "name agent_id status draft_version published_version",
  device: "label model mac state",
  model: "id name vendor max_lines",
  queue:
    "number display_name strategy channels enabled ring_timeout_seconds max_wait_seconds wrap_up_seconds sla_seconds max_waiting default_priority short_abandon_seconds overflow recording members",
  group: "number name strategy ring_seconds enabled member_list",
  department: "name member_count hours_mode operator_extension language",
  schedule: "name timezone weekly holidays",
  ivr: "name published_version latest_version",
  receptionist: "name published_version latest_version",
  ivr_number: "number name language enabled",
  trunk: "name kind enabled transport max_channels allow_inbound allow_outbound",
  did: "e164 trunk_name target_type target_value enabled",
  inbound: "name priority enabled schedule_state target_type target_value",
  outbound: "name priority action enabled prefixes from_extensions lengths",
  tariff: "name currency is_default",
  rate: "prefix per_minute connection_fee first_increment next_increment",
};
const keys: Record<string, string> = {
  user: "extension email display_name",
  extension: "extension",
  agent: "extension display_name",
  device: "mac label",
  model: "id name",
  ivr_number: "number name",
  queue: "number name display_name",
  group: "number name",
  did: "e164",
  rate: "prefix",
};
function project(r: string, x: Row) {
  const row: Row = {};
  for (const k of (cols[r] ?? "name").split(" "))
    if (x[k] != null && !(k === "target_value" && x.target_type === "ivr"))
      row[k] = k === "members" ? x[k].length : x[k];
  return row;
}
export function literal(s: string, value: unknown) {
  const v = String(value).trim();
  if (!v) return false;
  const e = v.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  return new RegExp("(^|[^\\p{L}\\p{N}_+])" + e + "(?=$|[^\\p{L}\\p{N}_])", "iu").test(s);
}
function ensure(b: unknown, problem: string): asserts b {
  if (!b) throw clarify(problem);
}
const readable = (s: string) => s.replace(/_/g, " ");
export async function checkSaved(p: Plan, out: Row, _call: Transport) {
  return p.verify ? await p.verify(out) : false;
}
export async function prepare(input: RequestPlan, ctx: Context): Promise<Plan> {
  const { tid, uid, call, source } = ctx;
  const web = "/tenants/" + tid + "/",
    acd = "/svc/acd" + web,
    ivr = "/svc/ivr-studio" + web + "ivr/",
    dev = "/svc/device-provisioning" + web,
    rule = web + "call-rules/";
  const paths: Record<string, string> = {
    user: web + "users",
    extension: web + "extensions",
    department: web + "departments",
    group: web + "ring-groups",
    trunk: web + "trunks",
    did: web + "dids",
    queue: acd + "queues",
    agent: acd + "agents",
    skill: acd + "skills",
    campaign: "/svc/dialer" + web + "campaigns",
    channel: "/svc/channels" + web + "channel_accounts",
    ai_agent: web + "ai-agents",
    device: dev + "devices",
    model: "/svc/device-provisioning/phone-models",
    profile: dev + "profiles",
    ivr: ivr + "flows",
    receptionist: ivr + "flows",
    ivr_number: ivr + "numbers",
    schedule: ivr + "schedules",
    outbound: rule + "outbound",
    inbound: rule + "inbound",
    tariff: rule + "rate-tables",
  };
  const { resource: r, action: a, target } = input;
  ensure(
    Object.hasOwn(sections, r),
    "Give one specific request, such as “Show my queues” or “Create department Support”.",
  );
  const resource = readable(r);
  const state: unknown[] = [];
  const cache = new Map<string, Row[]>();
  const list = async (k: string, fresh = false): Promise<Row[]> => {
    let rows = cache.get(k);
    if (!rows || fresh) {
      const url = paths[k];
      ensure(url, "Choose a supported area.");
      const res = await call(
        url +
          (["ivr", "receptionist", "queue", "agent", "device", "campaign", "skill"].includes(k)
            ? "?limit=200"
            : ""),
      );
      ensure(
        Array.isArray(res.items) && !res.next_cursor,
        "Open the full settings page to check this list. I could not verify all records.",
      );
      rows = (res.items as Row[]).filter(
        (x) => k !== "receptionist" || x.description?.startsWith("Digital receptionist"),
      );
      cache.set(k, rows);
    }
    return rows;
  };
  const ref = async (k: string, value: string): Promise<Row> => {
    ensure(value, "Give the exact " + readable(k) + " name or number.");
    const records = await list(k);
    let hits = records.filter((x) =>
      (keys[k] ?? "name").split(" ").some((key) => x[key] != null && eq(x[key], value)),
    );
    if (!hits.length && ["ivr", "receptionist"].includes(k) && num(value)) {
      const n = (await list("ivr_number")).find((x) => x.number === value);
      hits = records.filter((x) => x.id === n?.flow_id);
    }
    ensure(
      hits.length === 1,
      !hits.length
        ? "No matching " + readable(k) + " found. Check the exact name or number."
        : "Several entries match. Use a unique name or number.",
    );
    const x = hits[0]!;
    state.push([k, x.id, x.version, x.updated_at, x.latest_version, x.published_version]);
    return x;
  };
  if(input.filter==="advanced") return advancedPlan(input,{tid,uid,call,source,list,ref});
  const parsed = Fields.safeParse(input.fields);
  if (!parsed.success)
    throw clarify(
      "Check the format of " +
        String(parsed.error.issues[0]?.path[0] ?? "the requested fields") +
        ". Include the exact name, number and units.",
    );
  const f: Row = parsed.data;
  const fields = Object.keys(f);
  const need = (s: string) => {
    const missing = s.split(" ").filter((k) => f[k] == null);
    ensure(!missing.length, "Please specify " + missing.map(readable).join(", ") + ".");
  };
  const allow = (s: string) => {
    const invalid = fields.filter((k) => !s.split(" ").includes(k));
    ensure(!invalid.length, "Use the settings editor for " + invalid.join(", ") + ". No changes made.");
  };
  const answer = (title: string, rows: Row[], summary?: string): Plan => ({
    title,
    rows,
    label: "",
    summary: summary ?? rows.length + " matching " + resource + " record" + (rows.length === 1 ? "" : "s"),
  });
  if (a === "list" || a === "show") {
    ensure(!fields.length, "Give the exact name or number to inspect.");
    if (target) ensure(literal(source, target), "Repeat the exact target in your request.");
    const answerNow = await operationalRead(input, tid, call, list, ref);
    if (answerNow) return answerNow;
  }
  if (r === "mailbox" && a === "update") {
    allow("mailbox_limit_mb");
    need("mailbox_limit_mb");
    ensure(
      !target && literal(source, f.mailbox_limit_mb) && /\bMB\b/i.test(source),
      "Specify the company voicemail limit in MB.",
    );
    const path = web + "voicemail-policy",
      x = await call(path);
    ensure(
      x.configured && Number.isInteger(x.version) && !x.purge_enabled,
      "Review the initial policy or automatic deletion in Dial codes and voicemail.",
    );
    ensure(x.mailbox_limit_mb !== f.mailbox_limit_mb, "This limit is already set.");
    const body = {
      version: x.version,
      operator_transfer: x.operator_transfer,
      retention_days: x.retention_days,
      purge_enabled: false,
      mailbox_limit_mb: f.mailbox_limit_mb,
    };
    return {
      title: "Update company voicemail limit",
      label: "voicemail",
      risk: true,
      state: body,
      before: { mailbox_limit_mb: x.mailbox_limit_mb },
      after: f,
      warning: "Applies to every mailbox. Retention and operator settings stay the same.",
      write: { method: "PUT", path, body },
      verify: async () => {
        const saved = await call(path);
        return Object.entries(body).every(([k, v]) => k === "version" || saved[k] === v);
      },
    };
  }
  if (r === "overview") {
    ensure(a === "list" && !fields.length && !target, "Ask for the company overview.");
    const areas = [
      "user",
      "extension",
      "department",
      "group",
      "queue",
      "agent",
      "ivr_number",
      "schedule",
      "did",
      "trunk",
    ];
    return answer(
      "Company overview",
      await Promise.all(
        areas.map(async (area) => ({ area: readable(area), total: (await list(area)).length })),
      ),
      "Live configuration totals",
    );
  }
  if (r === "calls" || (r === "cost" && a !== "simulate")) {
    ensure(a === "list" && !fields.length && !target, "Ask for the last 30 days of company calls or costs.");
    const period = reportPeriod(source);
    const totals = await ctx.stats(r, period);
    if (!totals.length)
      return answer(
        r === "calls" ? "No call records found" : "No charge records found",
        [],
        period +
          " · " +
          (r === "calls"
            ? "No call records were returned for this period."
            : "No pricing data was returned. Carrier charges may still apply."),
      );
    return answer(
      r === "calls" ? "Call activity" : "Call charges",
      totals,
      period +
        " · " +
        (r === "calls" ? "Grouped by direction" : "By currency. Unrated calls are excluded from totals."),
    );
  }
  allow(valid[r] ?? "");
  for (const k of fields) {
    const v = f[k];
    if (
      [
        "condition",
        "type",
        "strategy",
        "days",
        "language",
        "state",
        "enabled",
        "block",
        "voicemail",
        "call_waiting",
      ].includes(k)
    )
      continue;
    const values = k === "options" ? v.flatMap((x: Row) => [x.key, x.value]) : Array.isArray(v) ? v : [v];
    for (const value of values)
      ensure(
        literal(source, value),
        "Please include the exact " + readable(k) + " in your request. I could not verify it.",
      );
  }
  if (target) ensure(literal(source, target), "Repeat the exact target in your request.");
  if (r === "cost") {
    need("number extension");
    await ref("extension", f.extension);
    const res = await call(rule + "test", "POST", { extension: f.extension, number: f.number });
    const safe = Object.fromEntries(
      Object.entries(res).filter(
        ([k, v]) =>
          !k.endsWith("_id") &&
          ["boolean", "string", "number"].includes(typeof v) &&
          !/password|token|secret|auth|headers/i.test(k),
      ),
    );
    ensure(Object.keys(safe).length, "Open the call rules editor for the full simulation.");
    return answer(
      "Routing simulation",
      [safe],
      "No call placed. Calculations use saved call rules and rates.",
    );
  }
  if (r === "rate") paths.rate = paths.tariff + "/" + (await ref("tariff", target)).id + "/rates";
  const path = paths[r]!;
  const create = a === "create",
    read = a === "list" || a === "show";
  ensure(
    path && (create || read || ["delete", "update", "add", "remove", "publish"].includes(a)),
    "That operation is unavailable here.",
  );
  if (read && (r === "rate" || !target)) {
    ensure(
      (a === "list" || r === "rate") && !fields.length,
      "Which exact " + resource + " do you want to inspect?",
    );
    const rows = await list(r);
    return answer(
      resource[0]!.toUpperCase() + resource.slice(1) + " directory",
      rows.map((x) => project(r, x)),
    );
  }
  ensure(
    !create || r === "rate" || !target || [f.name, f.number, f.extension, f.email, f.mac].includes(target),
    "Specify only the new record.",
  );
  const current = create ? null : await ref(r, target);
  const id = current ? String(current.id) : "";
  const item = path + "/" + id;
  const label = current
    ? String(current.number ?? current.extension ?? current.e164 ?? current.name ?? current.mac ?? target)
    : String(f.number ?? f.extension ?? f.email ?? f.name ?? f.mac ?? f.prefix ?? "");
  const title = a[0]!.toUpperCase() + a.slice(1) + " " + resource + " · " + label;
  const details = current && ["group", "department", "schedule"].includes(r) ? await call(item) : current;
  const before: Row = current ? project(r, details!) : {};
  if (current && r === "extension") {
    const settings = await call(item + "/settings");
    state.push([settings.updated_at, settings.schedule_id]);
    if (f.condition || read) before.when_available = settings.forwarding?.available;
    for (const key of ["ring_seconds", "call_waiting", "voicemail_enabled", "hours_mode"])
      before[key] = settings[key];
  }
  if (details && r === "queue") {
    const agents = await list("agent");
    before.members = (details.members ?? []).map(
      (m: string) => agents.find((x) => x.id === m)?.extension ?? "Unlinked agent",
    );
  }
  if (details && read && r === "queue") {
    const members = (await list("agent")).filter((x) => details.members?.includes(x.id));
    before.agent_status = members.map((a) => ({
      extension: a.extension,
      name: a.display_name,
      status: !a.enabled ? "disabled" : (a.live?.state ?? "unknown"),
    }));
  }
  if (details && r === "group")
    before.members = (details.members ?? []).map((m: Row) => m.extension ?? m.external_number);
  if (details && r === "department") {
    const people = details.members ?? (await call(item + "/members")).items;
    before.members = people?.map((m: Row) => m.extension ?? m.display_name) ?? [];
    state.push(people?.map((x: Row) => [x.user_id, x.role]));
  }
  if (read && r === "agent" && details) before.queue_status = details.live?.state ?? "Unknown";
  if (read) {
    ensure(!fields.length, "Ask for one complete record using its exact name or number.");
    if (r === "ivr" || r === "receptionist") {
      before.numbers = (await list("ivr_number")).filter((n) => n.flow_id === id).map((n) => n.number);
      if (current?.latest_version) {
        const version = await call(item + "/versions/" + current.latest_version);
        before.menus = (version.definition?.nodes ?? [])
          .filter((n: Row) => n.type === "collect_dtmf")
          .map((n: Row) => ({
            menu: n.label ?? n.id,
            keys: Object.fromEntries(Object.entries(n.options ?? {}).map(([k, v]) => [k, (v as Row).next])),
            timeout_seconds: n.timeout_ms / 1000,
          }));
      }
    }
    return answer(
      resource + " · " + label,
      Object.entries(before).map(([field, value]) => ({ field: readable(field), value })),
      "Verified against current company settings",
    );
  }
  ensure(!["model", "ai_agent", "campaign"].includes(r), "Use the native controls for this action.");
  if (current && r === "user")
    ensure(
      id !== uid && !current.roles?.some((v: string) => v !== "agent"),
      "Manage your own account and privileged users in Users.",
    );
  const body: Row = {},
    after: Row = { ...f };
  let write: Change = { method: create ? "POST" : "PATCH", path: create ? path : item, body };
  let risk = !create || ["did", "group", "ivr_number", "device", "rate", "user"].includes(r);
  let warning = "Check the target and values before you approve.";
  let verify: Plan["verify"];
  const move = (k: string, d = k) => {
    if (f[k] !== undefined) body[d] = f[k];
  };
  if (a === "publish") {
    ensure((r === "ivr" || r === "receptionist") && current, "Choose the exact IVR or receptionist.");
    allow("version");
    need("version");
    ensure(
      current.latest_version === f.version && current.published_version !== f.version,
      "Specify the current unpublished draft version.",
    );
    const v = await call(item + "/versions/" + f.version);
    ensure(v.definition?.meta?.receptionist, "Custom canvas flows must be reviewed in IVR Studio.");
    const spec = v.definition.meta.receptionist;
    ensure(
      !JSON.stringify(v.definition.nodes).includes('"external"'),
      "Review external transfer paths in the IVR editor.",
    );
    const run = await call(ivr + "test", "POST", { flow: v.definition });
    ensure(run.passed > 0 && run.failed === 0, "Publish is blocked until every test passes.");
    const destinations = (await list("ivr_number")).filter((n) => n.flow_id === id).map((n) => n.number);
    return {
      title,
      label,
      state,
      before,
      after: {
        version: f.version,
        menu: spec.options,
        tests_passed: run.passed,
        assigned_numbers: destinations,
      },
      risk: true,
      warning: "Publishing changes how new calls are handled. Review the exact menu destinations.",
      write: {
        method: "POST",
        path: item + "/publish",
        body: {
          version: f.version,
          context: {
            queues: (await list("queue")).map((q) => q.name),
            extensions: (await list("extension")).map((x) => x.extension),
          },
        },
      },
      verify: async () => (await call(item)).published_version === f.version,
    };
  }
  ensure(f.version === undefined, "Version selection applies to publishing only.");
  if (a === "delete") {
    ensure(
      !fields.length && /^(?:please |kindly )?(?:delete\b|احذف |حذف )/iu.test(source),
      "Use an explicit delete instruction with the exact target.",
    );
    ensure(
      ["group", "department", "queue", "schedule", "tariff", "outbound", "inbound", "ivr_number"].includes(r),
      "Use the original settings editor for this deletion.",
    );
    ensure(
      !before.enabled && !before.members?.length && !before.is_default,
      "Disable or empty this item before deleting it.",
    );
    return {
      title,
      label,
      before,
      after: { status: "Permanently deleted" },
      state,
      risk: true,
      warning: "This cannot be undone. Check dependent routing first.",
      write: { method: "DELETE", path: item },
      verify: async () => !(await list(r, true)).some((x) => String(x.id) === id),
    };
  }
  ensure(fields.length > 0, "Specify the new value you want to apply.");
  const membership = a === "add" || a === "remove";
  ensure(
    !membership || (fields.length === 1 && f.members && ["department", "group", "queue"].includes(r)),
    "Specify a department, ring group or queue and exact member extensions.",
  );
  if (f.enabled !== undefined) {
    const on = /\b(enable|activate|turn on|enabled|active)\b|فعل|فعّل|تفعيل|شغل/iu.test(source);
    const off = /\b(disable|deactivate|turn off|disabled|inactive)\b|عطل|تعطيل|أوقف|اوقف/iu.test(source);
    ensure(on !== off && f.enabled === on, "State explicitly whether to enable or disable this item.");
  }
  if (create) {
    if (["extension", "queue", "group", "ivr_number"].includes(r) || (r === "user" && f.extension)) {
      const n = r === "user" ? f.extension : f.number;
      ensure(
        n && num(n) && !/^(30\d\d|70\d\d|9196|9300|112|911|999)$/.test(n),
        "Give an unused internal number outside the reserved ranges.",
      );
      const all = await Promise.all(["extension", "group", "ivr_number", "queue"].map((k) => list(k)));
      ensure(
        !all.flat().some((x) => x.number === n || x.extension === n),
        "This number is already in use. Choose another number.",
      );
    }
    const entries = await list(r);
    ensure(
      !entries.some(
        (x) =>
          (f.name && [x.name, x.display_name, x.label].some((t) => eq(t, f.name))) ||
          (f.email && eq(x.email, f.email)) ||
          (f.mac && eq(x.mac, f.mac)) ||
          (r === "did" && eq(x.e164, f.number)) ||
          (r === "rate" && eq(x.prefix, f.prefix)),
      ),
      "An entry with this name or identifier already exists.",
    );
  }
  if (["queue", "group"].includes(r) && f.members) {
    if (!create) {
      ensure(membership, "Use add or remove for members to preserve the rest of the list.");
      const old: string[] = before.members;
      ensure(old.every(num), "Use the full editor for groups containing external or unlinked members.");
      ensure(
        f.members.every((n: string) => old.includes(n) === (a === "remove")),
        "Check current membership. No duplicate additions or missing removals are allowed.",
      );
      after.members = a === "add" ? old.concat(f.members) : old.filter((n) => !f.members.includes(n));
    }
    body.members = await Promise.all(
      after.members.map(async (n: string) =>
        r === "queue" ? (await ref("agent", n)).id : { extension_id: (await ref("extension", n)).id },
      ),
    );
  }
  if (r === "extension") {
    if (create) {
      allow("name number");
      need("number name");
      move("number", "extension");
      move("name", "display_name");
    } else if (f.name) {
      allow("name");
      move("name", "display_name");
    } else {
      if (f.condition || f.type || f.destination) {
        allow("type destination condition");
        need("type destination condition");
        ensure(
          ["extension", "queue", "voicemail"].includes(f.type) &&
            literal(source, f.condition.replace("_", " ")) &&
            literal(source, f.type + " " + f.destination),
          "Give the condition and exact destination, e.g. Set extension 1001 no answer to queue 8003.",
        );
        const dest = await ref(f.type === "queue" ? "queue" : "extension", f.destination);
        ensure(
          (f.type === "voicemail" || dest.id !== id) && dest.enabled !== false,
          "Choose a different active destination.",
        );
        const rule = before.when_available;
        ensure(
          rule?.ring && !rule[f.condition]?.internal,
          "This rule needs review of the internal or non-ringing paths in Users.",
        );
        body.forwarding = { available: { ...rule, [f.condition]: { type: f.type, value: f.destination } } };
        after.status = "Available";
        warning =
          "Applies to the Available profile. Check any profiles that inherit these rules and avoid forwarding loops.";
      } else allow("ring_seconds voicemail call_waiting schedule");
      if (f.ring_seconds !== undefined)
        ensure(f.ring_seconds >= 5 && f.ring_seconds <= 120, "Extension ring time must be 5 to 120 seconds.");
      move("ring_seconds");
      move("voicemail", "voicemail_enabled");
      move("call_waiting");
      if (f.schedule) {
        body.hours_mode = "company";
        body.schedule_id = (await ref("schedule", f.schedule)).id;
      }
      write = { path: item + "/settings", method: "PUT", body };
      verify = async () => {
        const current = await call(item + "/settings");
        return Object.entries(body).every(([k, v]) =>
          k === "forwarding"
            ? same(current.forwarding?.available, body.forwarding.available)
            : same(current[k], v),
        );
      };
    }
  } else if (r === "user") {
    if (create) {
      allow("name email extension language");
      need("name email");
      ensure(
        !/\badmin(?:istrator)?\b|\bsupervisor\b|مدير|مشرف/i.test(source.replace(f.email, "")),
        "Privileged roles must be assigned from Users.",
      );
      after.role = "agent";
      const csv = (line: string[]) => line.map((x) => '"' + x.replace(/"/g, '""') + '"').join(",");
      const fields = [
        "email",
        "display_name",
        "roles",
        ...(f.extension ? ["extension"] : []),
        ...(f.language ? ["language"] : []),
      ];
      const values = [
        f.email,
        f.name,
        "agent",
        ...(f.extension ? [f.extension] : []),
        ...(f.language ? [f.language] : []),
      ];
      const payload = { csv: csv(fields) + "\n" + csv(values) + "\n", create_only: true, dry_run: true };
      const check = (await call(web + "users/import", "POST", payload)).results?.[0];
      ensure(
        check?.action === "create" && (!f.extension || check.extension_action === "create"),
        "ZCC could not validate this new user. Check email and extension availability.",
      );
      write = { method: "POST", path: web + "users/import", body: { ...payload, dry_run: false } };
      verify = async (out) =>
        out.applied === true &&
        (await list("user", true)).some(
          (x) =>
            eq(x.email, f.email) &&
            x.display_name === f.name &&
            (!f.extension || x.extension === f.extension) &&
            x.roles?.join() === "agent",
        );
      warning =
        "An agent login will be created. Save the generated password when it appears. No invitation is sent.";
    } else {
      allow("name language enabled extension");
      move("name", "display_name");
      move("language");
      if (f.enabled !== undefined) body.disabled = !f.enabled;
      if (f.extension) {
        const x = await ref("extension", f.extension);
        ensure(
          !x.user_id && !current?.extension,
          "Only an unassigned number and an unlinked user can be linked here.",
        );
        body.sip_subscriber_id = x.id;
      }
    }
  } else if (r === "agent") {
    if (create) {
      need("extension");
      await ref("extension", f.extension);
      move("extension");
      ensure(
        !(await list("agent")).some((x) => x.extension === f.extension),
        "An agent already uses this extension.",
      );
    } else allow("name enabled chat_capacity email_capacity whatsapp_capacity");
    for (const ch of ["chat", "email", "whatsapp"])
      if (f[ch + "_capacity"] !== undefined) {
        ensure(!create && literal(source, ch), "Specify an existing agent and channel.");
        body.capacity ??= { ...current!.capacity };
        body.capacity[ch] = f[ch + "_capacity"];
      }
    move("name", "display_name");
    move("enabled");
  } else if (r === "skill") {
    ensure(
      create && /^[a-z][a-z0-9_]{0,39}$/.test(f.name ?? ""),
      "Create a skill with a lowercase name, such as lang_ar.",
    );
    move("name");
  } else if (r === "channel") {
    ensure(
      !create && current && typeof f.enabled === "boolean",
      "Use Messaging channels to set up an account.",
    );
    move("enabled");
    warning = "This changes messaging availability for this account.";
  } else if (r === "device") {
    if (create) {
      allow("mac model name extension profile");
      need("mac model extension");
      await ref("extension", f.extension);
      const model = await ref("model", f.model);
      body.mac = f.mac.replace(/[:-]/g, "").toLowerCase();
      body.label = f.name ?? "";
      body.model = model.id;
      body.lines = [{ extension: f.extension }];
      body.profile_id = f.profile ? (await ref("profile", f.profile)).id : "";
      body.keys = [];
      after.profile = f.profile ?? "Default";
      warning =
        "Provisioning can rotate the SIP password and disconnect existing devices on that extension. Activation stays in Desk phones.";
    } else {
      allow("name enabled");
      move("name", "label");
      if (f.enabled !== undefined) body.disabled = !f.enabled;
    }
  } else if (r === "department") {
    if (create) need("name");
    move("name");
    if (f.schedule) {
      body.schedule_id = (await ref("schedule", f.schedule)).id;
      body.hours_mode = "schedule";
    }
    if (f.operator) {
      await ref("extension", f.operator);
      body.operator_extension = f.operator;
    }
    if (f.members) {
      const ids = await Promise.all(f.members.map(async (n: string) => (await ref("user", n)).id));
      if (create) body.members = ids.map((user_id) => ({ user_id, role: "member" }));
      else {
        ensure(membership, "Specify whether to add or remove these members.");
        const members: Row[] = details?.members ?? [];
        ensure(
          ids.every((x) => members.some((m) => m.user_id === x) === (a === "remove")),
          "Check membership. Duplicate additions and missing removals are not allowed.",
        );
        if (a === "remove") {
          ensure(
            ids.length === 1 && members.find((m) => m.user_id === ids[0])?.role === "member",
            "Remove one ordinary member at a time.",
          );
          write = { method: "DELETE", path: item + "/members/" + ids[0] };
        } else write = { method: "POST", path: item + "/members", body: { user_ids: ids, role: "member" } };
        after.members =
          a === "add"
            ? before.members.concat(f.members)
            : before.members.filter((x: string) => !f.members.includes(x));
        verify = async () => {
          const next = (await call(item)).members;
          return ids.every((id) => next.some((m: Row) => m.user_id === id) === (a === "add"));
        };
      }
    }
  } else if (r === "queue" || r === "group") {
    if (create) {
      need("number name");
      move("number");
    } else ensure(!f.number, "Use the full editor to renumber an existing destination.");
    move("enabled");
    move("strategy");
    if (r === "queue") {
      if (create) {
        ensure(/^80\d\d$/.test(f.number), "Voice queues need a free number from 8000 to 8099.");
        body.name = "queue_" + f.number;
        after.routing_name = body.name;
        body.channels = ["voice"];
        body.strategy ??= "longest_idle";
        after.strategy = body.strategy;
      }
      if (f.ring_seconds !== undefined)
        ensure(f.ring_seconds >= 5 && f.ring_seconds <= 120, "Queue ringing must be 5–120 seconds.");
      move("name", "display_name");
      move("ring_seconds", "ring_timeout_seconds");
      move("wait_seconds", "max_wait_seconds");
      move("wrap_seconds", "wrap_up_seconds");
      for (const field of ["sla_seconds", "max_waiting", "default_priority", "short_abandon_seconds"])
        move(field);
      if (f.type || f.destination) {
        need("type destination");
        ensure(
          ["extension", "voicemail"].includes(f.type) &&
            /overflow|after waiting|بعد الانتظار|التحويل عند/i.test(source) &&
            (f.type === "voicemail" ? /voicemail|البريد الصوتي/i : /extension|تحويلة/i).test(source),
          "Give the overflow extension or voicemail destination.",
        );
        await ref("extension", f.destination);
        body.overflow = { type: f.type, value: f.destination };
        warning =
          "Overflow follows the queue's wait and no-agent rules. Check maximum wait and availability.";
      }
    } else {
      ensure(
        !["longest_idle", "most_skilled", "fewest_answered"].includes(f.strategy),
        "Choose ring all, hunt or round robin.",
      );
      move("name");
      move("ring_seconds");
      if (f.department) body.department_id = (await ref("department", f.department)).id;
      if (create) {
        need("members");
        body.strategy ??= "ring_all";
        after.strategy = body.strategy;
        after.ring_seconds = body.ring_seconds ?? 20;
      }
    }
  } else if (r === "schedule") {
    if (create) need("name timezone days open close");
    if (f.timezone) {
      try {
        new Intl.DateTimeFormat("en", { timeZone: f.timezone });
      } catch {
        throw clarify("Use an IANA timezone such as Asia/Riyadh.");
      }
    }
    Object.assign(body, {
      name: f.name ?? details?.name,
      timezone: f.timezone ?? details?.timezone,
      weekly: details?.weekly ?? [],
      holidays: details?.holidays ?? [],
      description: details?.description ?? null,
    });
    if (f.days || f.open || f.close) {
      if (create || f.days) {
        need("days open close");
        ensure(f.open < f.close, "Use a start time before the end time.");
        if (!create)
          ensure(
            /replace (?:the |all )?(?:weekly|hours|schedule)|استبدل/i.test(source),
            "To replace every weekly window, say Replace weekly hours and give the schedule, days and times. To preserve existing days, specify only opening or closing time.",
          );
        body.weekly = [{ days: f.days, open: f.open, close: f.close }];
        warning =
          "Replaces all weekly windows. Unlisted days close. Linked departments and published menus will use this schedule.";
      } else {
        allow("open close");
        ensure(
          !/\b(?:sun|mon|tue|wed|thu|fri|sat)(?:day|sday|nesday|rsday|urday)?\b|today|tomorrow|weekend|holiday|السبت|الأحد|الاثنين|الثلاثاء|الأربعاء|الخميس|الجمعة|اليوم|غدا/iu.test(
            source,
          ),
          "A day-specific change needs the weekly editor. Other days must be preserved.",
        );
        ensure(
          body.weekly.length === 1,
          "This schedule has multiple windows or no weekly hours. Choose the exact window in Business hours.",
        );
        const w = { ...body.weekly[0], ...f };
        ensure(w.open < w.close, "Closing time must be later than opening time.");
        ensure(!same(w, body.weekly[0]), "This schedule already uses that time.");
        body.weekly = [w];
        warning =
          "Changes the time on the existing working days only. Holidays and timezone stay the same. Every route sharing this schedule will use the new hours.";
      }
    }
    if (f.date || f.holiday || f.end_date) {
      need("date holiday");
      ensure(!f.end_date || f.end_date >= f.date, "Check the holiday dates.");
      ensure(
        !body.holidays.some((x: Row) => x.date <= (f.end_date ?? f.date) && (x.end_date ?? x.date) >= f.date),
        "This holiday overlaps an existing holiday.",
      );
      body.holidays = [
        ...body.holidays,
        { name: f.holiday, date: f.date, ...(f.end_date ? { end_date: f.end_date } : {}) },
      ];
    }
    if (!create) write.method = "PUT";
    after.weekly = body.weekly;
    after.holidays = body.holidays;
    after.timezone = body.timezone;
    await call(ivr + "schedules/preview", "POST", {
      schedule: { timezone: body.timezone, weekly: body.weekly, holidays: body.holidays },
    });
  } else if (r === "ivr" || r === "receptionist") {
    let spec: Row = {
      kind: "receptionist",
      version: 1,
      name: f.name,
      languages: [f.language ?? "en"],
      options: [],
      direct_dial: false,
      repeat_key: null,
      no_input: { type: "hangup" },
      hours: { mode: "always" },
      after_hours: { then: { type: "hangup" } },
      holiday: null,
      no_answer: { then: { type: "hangup" } },
      numbers: [],
    };
    if (create) need("name options");
    else {
      allow("options greeting schedule");
      const v = await call(item + "/versions/" + current!.latest_version);
      ensure(
        v.definition?.meta?.receptionist,
        "Open the IVR canvas to edit this custom flow. Chat supports safe edits to receptionist menus.",
      );
      spec = v.definition.meta.receptionist;
      before.options = spec.options;
      before.greeting = spec.greeting;
    }
    if (f.schedule)
      spec.hours = {
        mode: "shared",
        schedule_id: (await ref("schedule", f.schedule)).id,
        schedule_name: f.schedule,
      };
    if (f.greeting) {
      ensure(spec.languages.length === 1, "Use the bilingual greeting editor.");
      spec.greeting = { [spec.languages[0]]: f.greeting };
    }
    if (f.options) {
      ensure(unique(f.options.map((x: Row) => x.key)), "Give each menu key a single destination.");
      spec.options = spec.options.filter((x: Row) => !f.options.some((n: Row) => n.key === x.key));
      for (const o of f.options) {
        const dest = await ref(o.type, o.value);
        spec.options.push({
          key: o.key,
          label: dest.display_name ?? o.value,
          target:
            o.type === "queue"
              ? { type: "queue", queue: dest.name }
              : { type: "extension", extension: o.value },
        });
      }
    }
    const compiled = await call(ivr + "assistant", "POST", {
      spec,
      messages: [],
      context: {
        queues: (await list("queue")).map((x) => ({ name: x.name, number: x.number })),
        extensions: (await list("extension")).map((x) => ({ number: x.extension })),
      },
    });
    ensure(
      compiled.validation?.ok && compiled.test_run?.failed === 0 && compiled.flow?.meta?.receptionist,
      "IVR validation or route simulation failed. Check the menu in IVR Studio.",
    );
    after.tests_passed = compiled.test_run.passed;
    after.status = "Draft only";
    after.options = compiled.flow.meta.receptionist.options;
    after.languages = compiled.flow.meta.receptionist.languages;
    after.direct_dial = compiled.flow.meta.receptionist.direct_dial;
    ensure(
      spec.options.every((o: Row) =>
        after.options.some((v: Row) => v.key === o.key && same(v.target, o.target)),
      ),
      "The IVR compiler changed a requested key. Review the menu in IVR Studio.",
    );
    body.definition = compiled.flow;
    if (create) {
      body.name = f.name;
      body.description =
        (r === "receptionist" ? "Digital receptionist" : "IVR") + " · Created with Admin assistant";
    } else write = { method: "POST", path: item + "/versions", body };
    warning =
      "Saves a validated draft only. Review recordings and publish in IVR Studio before routing calls.";
    verify = async (out) => {
      const fid = create ? out.id : id;
      const v = await call(path + "/" + fid + "/versions/" + (create ? 1 : current!.latest_version + 1));
      return (
        same(v.definition?.nodes, compiled.flow.nodes) &&
        same(v.definition?.meta?.receptionist, compiled.flow.meta.receptionist)
      );
    };
  } else if (r === "ivr_number") {
    if (create) {
      need("number flow");
      ensure(/^\d{4}$/.test(f.number), "IVR numbers use four digits.");
      move("number");
    } else allow("flow enabled");
    if (f.flow) {
      const flow = await ref("ivr", f.flow);
      ensure(flow.published_version, "Publish this flow in IVR Studio first.");
      body.flow_id = flow.id;
    }
    move("enabled");
  } else if (r === "trunk") {
    ensure(!create && f.enabled === false, "To connect a carrier or edit its credentials, use Voice & chat.");
    body.enabled = false;
    warning = "This will stop new calls using this trunk.";
  } else if (r === "did" || r === "inbound") {
    if (create) need(r === "did" ? "number trunk type destination" : "name number type destination");
    if (r === "did") {
      if (create) {
        ensure(/^\+[1-9]\d{6,14}$/.test(f.number), "Use an international number with + and country code.");
        body.e164 = f.number;
      } else allow("type destination enabled trunk");
      if (f.trunk) body.trunk_id = (await ref("trunk", f.trunk)).id;
    } else {
      move("name");
      if (f.number) body.did_ids = [(await ref("did", f.number)).id];
      if (f.schedule || f.state) {
        need("schedule state");
        body.schedule_id = (await ref("schedule", f.schedule)).id;
        body.schedule_state = f.state;
      }
      ensure(f.type !== "ring_group", "Use a direct DID mapping for ring groups.");
    }
    if (f.type || f.destination) {
      need("type destination");
      const k = f.type === "ring_group" ? "group" : f.type === "voicemail" ? "extension" : f.type;
      const dest = await ref(k, f.destination);
      if (k === "ivr") ensure(dest.published_version, "Publish the IVR in the editor first.");
      body.target_type = f.type;
      body.target_value = k === "ivr" ? dest.id : (dest.number ?? dest.extension);
      ensure(body.target_value, "Choose a dialable destination.");
    }
    move("enabled");
    if (create) {
      ensure(f.enabled !== true, "Save a disabled draft first.");
      after.enabled = body.enabled = false;
    }
  } else if (r === "outbound") {
    if (create) {
      need("name prefix");
      ensure(f.enabled !== true, "Stage the rule before enabling it.");
      after.enabled = body.enabled = false;
      if (f.block === true) {
        ensure(
          !f.trunk && !f.strip && /block|deny|حظر|منع/i.test(source),
          "Give an explicit block instruction without a trunk.",
        );
        body.action = "block";
      } else {
        need("trunk");
        const tr = await ref("trunk", f.trunk);
        body.action = "route";
        body.routes = [{ trunk_id: tr.id, strip: f.strip ?? 0 }];
      }
      after.action = body.action;
    } else allow("enabled name prefix extension");
    move("name");
    move("enabled");
    if (f.prefix) body.prefixes = [f.prefix];
    if (f.extension) {
      await ref("extension", f.extension);
      body.from_extensions = [f.extension];
    }
    if (!create && f.enabled)
      ensure(
        current?.action === "block",
        "Enable live outbound routes in the call rules editor after carrier review.",
      );
  } else if (r === "tariff") {
    if (create) need("name currency");
    else allow("name");
    move("name");
    move("currency");
  } else if (r === "rate") {
    ensure(create, "Use a new prefix or edit existing rates in Call rules.");
    need("prefix per_minute");
    ensure(/^\+\d{1,14}$/.test(f.prefix), "Use an international prefix such as +966.");
    Object.assign(body, f, { create_only: true });
    after.table = target;
    after.currency = (await ref("tariff", target)).currency;
  } else throw clarify("Use the linked settings editor for this action.");
  if (!create) {
    ensure(details, "Record unavailable.");
    if (write.body === body && Object.keys(body).every((k) => same(details[k], body[k])))
      throw clarify("This record already has those settings.");
  }
  ensure(label && (!write.body || Object.keys(write.body).length), "Give the target and its new value.");
  if (!verify)
    verify = async (out) => {
      const saved = await list(r, true);
      const refId = create ? (out.id ?? out.device?.id) : id;
      let found = saved.find((x) => refId != null && String(x.id) === String(refId));
      if (!found && create)
        found = saved.find((x) =>
          f.prefix && r === "rate"
            ? x.prefix === f.prefix
            : f.number
              ? [x.extension, x.e164, x.number].includes(f.number)
              : f.mac
                ? x.mac === body.mac
                : f.extension
                  ? x.extension === f.extension
                  : x.name === f.name,
        );
      if (!found) return false;
      if (["department", "group", "schedule", "device"].includes(r))
        found = await call(path + "/" + found.id);
      for (const [k, v] of Object.entries(body)) {
        if (k === "create_only") continue;
        if (k === "members" && r === "department") {
          if (!v.every((m: Row) => found!.members?.some((x: Row) => x.user_id === m.user_id))) return false;
        } else if (k === "members" && r === "group") {
          if (
            !same(
              found!.members?.map((x: Row) => x.extension),
              after.members,
            )
          )
            return false;
        } else if (k === "routes" && r === "outbound") {
          if (
            !v.every(
              (m: Row, i: number) =>
                found!.routes?.[i]?.trunk_id === m.trunk_id && Number(found!.routes?.[i]?.strip) === m.strip,
            )
          )
            return false;
        } else if (k === "disabled" && r === "device") {
          if ((found!.state === "disabled") !== v) return false;
        } else if (k === "lines" && r === "device") {
          if (found!.lines?.[0]?.extension !== f.extension) return false;
        } else if (k === "profile_id" && v === "") continue;
        else if (typeof v === "number" && typeof found![k] === "string" && Number(found![k]) === v) continue;
        else if (!same(found![k], v)) return false;
      }
      return true;
    };
  return { title, label, state, before, after, write, risk, warning, verify };
}
function same(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b))
    return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(b).every((k) => Object.hasOwn(a, k) && same(a[k], b[k]))
  );
}

export function reportPeriod(message: string) {
  const periods: Array<[RegExp, string]> = [
    [/\btoday\b|اليوم/i, "Today (Riyadh)"],
    [/\byesterday\b|أمس|امس/i, "Yesterday (Riyadh)"],
    [/\b(?:last|past) 7 days?\b|آخر 7 أيام/i, "Last 7 days"],
    [/\b(?:last|past) 30 days?\b|آخر 30 يوم/i, "Last 30 days"],
  ];
  const found = periods.filter(([re]) => re.test(message));
  if (
    found.length > 1 ||
    /\b(week|month|year|hours?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|since|before|after|between|\d+ days?)\b|الأسبوع|السنة|الشهر|[0-9]{4}[-/]\d/i.test(
      message.replace(/\b(?:last|past) (?:30|7) days?\b/gi, ""),
    )
  )
    throw clarify(
      "Use today, yesterday, the last 7 days or the last 30 days. Reports supports custom dates.",
    );
  return found[0]?.[1] ?? "Last 30 days";
}
