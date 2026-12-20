import { isDeepStrictEqual as equal } from "node:util";
import { clarify, type Plan, type RequestPlan, type Row, type Transport } from "./admin-actions.js";
import { NewTrunk, EditTrunk, trunkRuleErrors } from "./trunks.js";

type Context = {
  tid: string;
  uid: string;
  source: string;
  call: Transport;
  list: (k: string, fresh?: boolean) => Promise<Row[]>;
  ref: (k: string, value: string) => Promise<Row>;
};
const settings: Record<string, string> = {
  "max channels": "max_channels",
  "max inbound": "max_inbound",
  "max outbound": "max_outbound",
  "calls per second": "max_cps",
  "max call seconds": "max_call_s",
  "registration seconds": "register_expiry_s",
  transport: "transport",
  port: "port",
  codecs: "codecs",
  dtmf: "dtmf_mode",
  srtp: "srtp",
  "allow inbound": "allow_inbound",
  "allow outbound": "allow_outbound",
  "tls verification": "tls_verify",
  "inbound networks": "inbound_cidrs",
  "outbound prefix": "outbound_prefix",
  "caller id": "caller_id_number",
  "identity header": "identity_header",
};
export function advancedRequest(source: string): RequestPlan | undefined {
  const s = source
    .trim()
    .replace(/^(?:please |kindly |من فضلك )/i, "")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
  const plan = (resource: string, action: string, target: string, fields: Row = {}) => ({
    resource,
    action,
    target,
    fields,
    filter: "advanced",
  });
  let m = s.match(
    /^(?:(?:show|list) (?:the )?(?:steps (?:of|for|in) )?(?:ivr|flow) (.+?) (?:steps|nodes)|(?:show|list|اعرض) (?:steps (?:of|for|in)|خطوات) (?:ivr|flow|الرد الآلي) (.+))$/i,
  );
  if (m) return plan("ivr", "show", m[1] ?? m[2]!);
  m = s.match(/^(?:test|validate|run tests (?:on|for)|اختبر) (?:ivr|flow|الرد الآلي) (.+)$/i);
  if (m) return plan("ivr", "simulate", m[1]!);
  m = s.match(
    /^(?:simulate|try|حاكي) (?:ivr|flow|الرد الآلي) (.+?) (?:keys|digits|press|المفاتيح) ([\d*# -]{1,50}?)(?: (open|closed|holiday))?$/i,
  );
  if (m) return plan("ivr", "simulate", m[1]!, { keys: m[2]!.trim(), hours: m[3]?.toLowerCase() ?? "" });
  m = s.match(/^(?:publish|انشر) (?:ivr|flow|الرد الآلي) (.+?) (?:version|الإصدار|v)\s*(\d+)$/i);
  if (m) return plan("ivr", "publish", m[1]!, { version: Number(m[2]) });
  m = s.match(
    /^(?:set|change|update|اضبط|غير|عدل) (?:ivr|flow|الرد الآلي) (.+?) (?:step|node|الخطوة) ([a-z][\w-]*) (key [\d*#]+|timeout|attempts|silence|invalid input|failure|next|open|closed|holiday|otherwise|destination|english prompt|arabic prompt|مهلة|محاولات|مفتاح \d+) (?:to|إلى|الى) (.+)$/i,
  );
  if (m)
    return plan("ivr", "update", m[1]!, {
      step: m[2],
      field: m[3]!
        .toLowerCase()
        .replace("مهلة", "timeout")
        .replace("محاولات", "attempts")
        .replace("مفتاح", "key"),
      value: m[4],
    });
  m = s.match(/^create (?:an? )?ip trunk (.+?) at ([a-z0-9.-]+) port (\d+) transport (udp|tcp|tls)$/i);
  if (m)
    return plan("trunk", "create", m[1]!, { host: m[2], port: Number(m[3]), transport: m[4]!.toLowerCase() });
  m = s.match(/^(enable|disable|تفعيل|تعطيل|فعل|عطل) (?:sip )?(?:trunk|الترنك) (.+)$/i);
  if (m) return plan("trunk", "update", m[2]!, { enabled: /^(enable|تفعيل|فعل)$/i.test(m[1]!) });
  m = s.match(
    new RegExp(
      "^(?:set|update|change|اضبط|عدل) (?:sip )?(?:trunk|الترنك) (.+?) (" +
        Object.keys(settings).join("|") +
        ") (?:to|إلى|الى) (.+)$",
      "i",
    ),
  );
  if (m) return plan("trunk", "update", m[1]!, { field: settings[m[2]!.toLowerCase()], value: m[3] });
  m = s.match(/^(add|remove) (supervisor|quality|auditor|agent) role (to|from) user (\d{3,6})$/i);
  if (m && /add/i.test(m[1]!) === /to/i.test(m[3]!))
    return plan("user", "update", m[4]!, { role: m[2]!.toLowerCase(), add: /add/i.test(m[1]!) });
}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw clarify(message);
}
const rows = (items: Row[]) =>
  items.map((n) => ({
    step: n.id,
    type: n.type,
    destination:
      n.target?.queue ??
      n.target?.extension ??
      (n.options
        ? Object.entries(n.options)
            .map(([k, v]) => k + " → " + (v as Row).next)
            .join(", ")
        : (n.branches?.map((b: Row) => (b.when?.is ?? "condition") + " → " + b.next).join(", ") ??
          n.next ??
          "")),
    silence: n.on_no_input ?? n.on_timeout ?? "",
    invalid: n.on_invalid ?? "",
    fallback: n.on_failure ?? n.else ?? n.on_error ?? "",
    seconds: n.timeout_s ?? (n.timeout_ms ? n.timeout_ms / 1000 : ""),
    attempts: n.max_attempts ?? "",
  }));
export async function advancedPlan(p: RequestPlan, c: Context): Promise<Plan> {
  check(equal(p, advancedRequest(c.source)), "Use a single complete command from Tasks.");
  const { resource, action, target, fields: f } = p;
  const { call, tid, uid, ref, list } = c;
  const root = "/tenants/" + tid + "/";
  if (resource === "user") {
    const x = await ref("user", target);
    check(
      x.id !== uid && x.extension === target && !x.roles.includes("tenant_admin") && !x.disabled,
      "Choose an active non-admin account with its exact extension.",
    );
    const roles: string[] = f.add
      ? [...new Set<string>([...x.roles, f.role])]
      : x.roles.filter((r: string) => r !== f.role);
    check(
      roles.length && roles.length !== x.roles.length,
      "Check the existing roles. At least one must remain.",
    );
    return {
      title: "Update permissions · " + x.display_name,
      label: target,
      risk: true,
      state: [x.id, x.disabled, x.roles],
      before: { roles: x.roles },
      after: { roles },
      warning: "Changes this account’s company permissions.",
      write: { method: "PATCH", path: root + "users/" + x.id, body: { roles } },
      verify: async () => equal((await list("user", true)).find((y) => y.id === x.id)?.roles, roles),
    };
  }
  if (resource === "trunk") {
    const path = root + "trunks",
      create = action === "create";
    const x = create ? null : await ref("trunk", target);
    if (create)
      check(
        !(await list("trunk")).some((y) => y.name.toLowerCase() === target.toLowerCase()),
        "This trunk name is already used.",
      );
    let body: Row;
    if (!x)
      body = {
        name: target,
        ...f,
        auth_mode: "ip",
        register: false,
        enabled: false,
        caller_id_mode: "extension",
        is_default_outbound: false,
        inbound_cidrs: [],
      };
    else if ("enabled" in f) body = { enabled: f.enabled };
    else {
      const k = f.field,
        v = String(f.value).trim();
      check(
        !x.enabled || !["transport", "port", "inbound_cidrs"].includes(k),
        "Disable the trunk before editing the connection or trusted networks.",
      );
      check(
        !x.has_password || !["transport", "port"].includes(k),
        "Use the secure trunk form to review the credential and connection together.",
      );
      check(k !== "tls_verify" || v === "on", "TLS verification can only be enabled from a message.");
      if (k === "inbound_cidrs")
        check(
          !/(?:^|[,\s])(?:0\.0\.0\.0|::)|\/0(?:$|[,\s])/.test(v),
          "Specify only your carrier’s trusted addresses.",
        );
      const val =
        k === "codecs"
          ? v.toUpperCase().split(/[,\s]+/)
          : k === "inbound_cidrs"
            ? v.split(/[,\s]+/)
            : k === "caller_id_number" || k === "outbound_prefix"
              ? v
              : /^\d+$/.test(v)
                ? Number(v)
                : /^(on|off)$/i.test(v) && k !== "srtp"
                  ? v.toLowerCase() === "on"
                  : v.toLowerCase();
      body = { [k]: val, ...(k === "caller_id_number" ? { caller_id_mode: "trunk_number" } : {}) };
    }
    const parsed = (create ? NewTrunk : EditTrunk).safeParse(body);
    if (!parsed.success) throw clarify("Check the trunk fields. " + parsed.error.issues[0]?.message);
    body = parsed.data;
    const next = { ...x, ...body };
    const errors = trunkRuleErrors(next as Parameters<typeof trunkRuleErrors>[0]);
    check(!errors.length, errors[0]?.message ?? "Invalid connection");
    check(
      !next.enabled || next.auth_mode !== "register" || next.has_password,
      "Enter the carrier password in the secure form first.",
    );
    check(
      !next.enabled || next.transport !== "tls" || next.tls_verify,
      "Enable TLS verification before activation.",
    );
    if (body.caller_id_number)
      check(
        /^\+[1-9]\d{6,14}$/.test(body.caller_id_number),
        "Use a complete international number, starting with +.",
      );
    const keys = Object.keys(body);
    const before = x ? Object.fromEntries(keys.map((k) => [k, x[k]])) : {};
    check(!equal(before, body), "These trunk settings are already saved.");
    return {
      title: (create ? "Create disabled IP trunk" : "Change SIP trunk") + " · " + (x?.name ?? target),
      label: x?.name ?? target,
      risk: true,
      state: [x?.id, x?.updated_at],
      before,
      after: body,
      warning: create
        ? "No registration or routing. Add trusted carrier networks before enabling."
        : x?.enabled || next.enabled
          ? "This can affect live inbound and outbound calls. Saving configuration does not verify carrier connectivity."
          : "This trunk will remain disabled.",
      write: { path: x ? path + "/" + x.id : path, method: x ? "PATCH" : "POST", body },
      verify: async (out) => {
        const saved = await call(path + "/" + (x?.id ?? out.id));
        const canon = (v: string[]) =>
          v.map((s) => (s.includes(":") ? s.replace(/\/128$/, "") : s.replace(/\/32$/, "")));
        return keys.every((k) =>
          k === "inbound_cidrs" ? equal(canon(body[k]), canon(saved[k])) : equal(body[k], saved[k]),
        );
      },
    };
  }
  const flowRecord = await ref("ivr", target);
  const { id, name, latest_version: version, published_version: live } = flowRecord;
  check(version, "Save a draft first.");
  const base = "/svc/ivr-studio" + root + "ivr/",
    item = base + "flows/" + id,
    versions = item + "/versions";
  const flow = structuredClone((await call(versions + "/" + version)).definition);
  check(Array.isArray(flow?.nodes), "Cannot read the saved flow.");
  const nodes: Row[] = flow.nodes;
  const label = String(name),
    title = label + " · v" + version;
  if (action === "show")
    return {
      title,
      label,
      rows: rows(nodes),
      summary:
        nodes.length +
        " steps · " +
        (live ? "Live v" + live : "Unpublished") +
        ". Use the step ID in a change request.",
    };
  const publishing = action === "publish";
  const state: unknown[] = [id, version, live];
  let before: Row = {},
    after: Row = {};
  if (action === "update") {
    const node = nodes.find((n) => n.id === f.step);
    check(node, "Use an exact step ID from Show IVR " + target + " steps.");
    const field: string = f.field,
      v: string = f.value;
    const assign = (obj: Row, k: string, value: unknown) => {
      before = { step: f.step, [field]: obj[k] ?? "—" };
      obj[k] = value;
      after = { step: f.step, [field]: value };
    };
    if (field === "timeout" || field === "attempts") {
      check(/^\d+(?: seconds?| ثانية)?$/i.test(v) && parseInt(v) > 0, "Use a positive whole number.");
      const k =
        field === "attempts" ? "max_attempts" : node.type === "collect_dtmf" ? "timeout_ms" : "timeout_s";
      check(
        k in node && ["collect_dtmf", "route", "ai_agent", "transfer"].includes(node.type),
        "This step has no such setting.",
      );
      assign(node, k, parseInt(v) * (k === "timeout_ms" ? 1000 : 1));
      if (k === "timeout_ms") {
        before.timeout = before.timeout / 1000 + " seconds";
        after.timeout = after.timeout / 1000 + " seconds";
      }
    } else if (field.endsWith(" prompt")) {
      const lang = field === "english prompt" ? "en" : "ar";
      check(
        node.prompt && !node.prompt.audio?.[lang] && v.length <= 500,
        "Select a text prompt without a recording, up to 500 characters.",
      );
      assign((node.prompt.say ??= {}), lang, v);
    } else if (field === "destination") {
      const dest = v.match(/^(queue|extension|voicemail) (.+)$/i);
      check(node.type === "route" && dest, "Use queue, extension or voicemail followed by a name or number.");
      const kind = dest[1]!.toLowerCase();
      const match = await ref(kind === "queue" ? "queue" : "extension", dest[2]!);
      assign(
        node,
        "target",
        kind === "queue" ? { kind, queue: match.name } : { kind, extension: match.extension },
      );
      before.destination = [
        before.destination.kind,
        before.destination.queue ?? before.destination.extension,
      ].join(" ");
      after.destination = [kind, match.name ?? match.extension].join(" ");
      state.push(match.id);
    } else {
      const next = v.replace(/^(?:step|الخطوة) /i, "");
      check(next !== node.id && nodes.some((n) => n.id === next), "Choose another existing step ID.");
      if (field.startsWith("key ")) {
        const key = field.slice(4);
        check(node.mode === "menu" && node.type === "collect_dtmf", "Choose a keypad menu.");
        node.options ??= {};
        assign((node.options[key] ??= {}), "next", next);
      } else if (field === "silence" || field === "invalid input") {
        check(node.type === "collect_dtmf", "Choose a keypad step.");
        const k =
          field === "invalid input"
            ? "on_invalid"
            : node.on_no_input || !node.on_timeout
              ? "on_no_input"
              : "on_timeout";
        assign(node, k, next);
        if (k === "on_no_input" && node.on_timeout) node.on_timeout = next;
      } else if (field === "failure" || field === "next" || field === "otherwise") {
        const k = field === "failure" ? "on_failure" : field === "otherwise" ? "else" : "next";
        check(k in node, "This step has no such path.");
        assign(node, k, next);
      } else {
        const choices = node.branches?.filter((b: Row) => b.when?.schedule && b.when.is === field);
        check(
          choices?.length === 1,
          "This step needs exactly one matching schedule branch. Use otherwise for the default path.",
        );
        assign(choices[0], "next", next);
      }
    }
    check(!equal(before, after), "The step already has this value.");
    if (flow.meta?.receptionist) {
      delete flow.meta.receptionist;
      before.editor = "Digital receptionist";
      after.editor = "Custom IVR Studio flow";
    }
  }
  const context = {
    queues: [...new Set((await list("queue")).flatMap((q) => [q.name, q.number]).filter(Boolean))].sort(),
    extensions: (await list("extension")).map((e) => e.extension).sort(),
  };
  const validation = await call(base + "validate", "POST", { flow, context });
  check(
    validation.ok === true,
    "Validation failed. Inspect " + validation.errors + " issues in IVR Studio before continuing.",
  );
  if (f.keys) {
    const schedules = Object.keys(flow.schedules ?? {});
    check(!f.hours || schedules.length === 1, "Choose the individual schedules in Studio.");
    const scenario = {
      events: [
        ...f.keys.split(/\s+/).map((dtmf: string) => (dtmf === "-" ? { no_input: true } : { dtmf })),
        { no_input: true },
        { no_input: true },
        { no_input: true },
        { route_result: "answered" },
      ],
      ...(f.hours ? { schedules: { [schedules[0]!]: f.hours } } : {}),
    };
    const r = await call(base + "simulate", "POST", { flow, scenario });
    return {
      title,
      label,
      summary: "Simulation only · No call placed",
      rows: [
        {
          keys: f.keys,
          hours: f.hours || "current",
          outcome: r.outcome,
          target: r.target ?? "—",
          steps: r.visited_nodes?.join(" → "),
        },
      ],
    };
  }
  const tests = flow.tests?.length
    ? await call(base + "test", "POST", { flow })
    : { passed: 0, failed: 0, results: [] };
  const summary =
    "Valid · " +
    validation.warnings +
    " warnings · " +
    tests.passed +
    " tests passed · " +
    tests.failed +
    " failed" +
    (tests.coverage ? " · " + tests.coverage.percent + "% coverage" : "");
  state.push(summary);
  if (action === "simulate")
    return {
      title,
      label,
      summary,
      rows: tests.results.map((t: Row) => ({
        test: t.name,
        passed: t.ok,
        outcome: t.result?.outcome,
        target: t.result?.target ?? "—",
        steps: t.result?.visited_nodes?.join(" → "),
      })),
    };
  if (publishing) {
    check(version === f.version && version !== live, "Choose the latest unpublished version.");
    check(
      tests.failed === 0 && tests.passed > 0 && tests.passed === flow.tests.length,
      "Add test cases and resolve all failures before publishing.",
    );
    check(
      !nodes.some((n) => ["transfer", "http_tool"].includes(n.type)),
      "Review external destinations and integrations in IVR Studio before publishing.",
    );
    const numbers = [
      ...(await list("ivr_number"))
        .filter((n) => n.flow_id === id)
        .map((n) => n.number + (n.enabled ? "" : " (off)")),
      ...(await list("did"))
        .filter((d) => d.target_type === "ivr" && d.target_value === id)
        .map((d) => d.e164 + (d.enabled ? "" : " (off)")),
    ].sort();
    state.push(numbers);
    return {
      title: "Publish " + title,
      label,
      risk: true,
      before: { version: live ?? "None" },
      after: { version, numbers: numbers.join(", ") || "No direct assignments" },
      warning: summary + ". New calls including indirect routes will use this version.",
      state,
      write: { path: item + "/publish", method: "POST", body: { version, context } },
      verify: async () => (await call(item)).published_version === version,
    };
  }
  return {
    title: "Save draft · " + title + " → v" + (version + 1),
    label,
    risk: true,
    before,
    after,
    state,
    warning: summary + ". Live callers are unaffected. Publish separately after checking the draft.",
    write: { path: versions, method: "POST", body: { definition: flow } },
    verify: async (out) =>
      out.version === version + 1 && equal((await call(versions + "/" + out.version)).definition, flow),
  };
}
