import { clarify, type RequestPlan, type Row, type Transport } from "./admin-actions.js";

// This context contains the intent and exact user input only. Never put service responses in a prompt.
export type Focus = { resource: string; target: string };
export type Next = { request: RequestPlan; source: string };
export type Choice = { title: string; choices: string[]; resource: string; resume?: string };
export type Memory = { message: string; pending?: RequestPlan; focus?: Focus; resume?: string };
const read = (resource: string, source: string, target = "", filter?: string): Next => ({
  source,
  request: { resource, target, action: target ? "show" : "list", fields: {}, filter },
});
const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const show = (r: string, t: string) => "Show " + r.replace("_", " ") + " " + t;
const statuses: [RegExp, string][] = [
  [/\b(?:offline|logged out|signed out|inactive)\b|غير متصل|غير نشط/i, "offline"],
  [/\b(?:online|logged in|signed in|active)\b|متصل|نشط/i, "active"],
  [/\b(?:available|ready|free)\b|متاح|جاهز/i, "available"],
  [/\b(?:busy|on (?:a )?call)\b|مشغول/i, "busy"],
  [/\baway\b|بعيد/i, "away"],
  [/\b(?:ringing|reserved)\b/i, "ringing"],
  [/\bwrap[ _-]?up\b/i, "wrap_up"],
  [/\bdisabled\b|معطل/i, "disabled"],
  [/\benabled\b|مفعل/i, "enabled"],
];
const resources: [RegExp, string][] = [
  [/\b(?:ai|voice) agents?\b|وكلاء الذكاء/i, "ai_agent"],
  [/\b(?:agents?|staff)\b|الوكلاء|وكلاء|موظف|وكيل/i, "agent"],
  [/\b(?:extensions?|exts?)\b|تحويلات|تحويلة/i, "extension"],
  [/\busers?\b|مستخدم/i, "user"],
  [/\b(?:queues?|ques?|queus?)\b|طابور|طوابير/i, "queue"],
  [/\b(?:ring )?groups?\b|مجموعة/i, "group"],
  [/\btrunks?\b|ترنك/i, "trunk"],
  [/\bdids?\b/i, "did"],
  [/\b(?:departments?|depts?)\b|أقسام|قسم/i, "department"],
  [/\b(?:schedules?|business hours|working hours|office hours)\b|الدوام|ساعات العمل/i, "schedule"],
  [/\b(?:digital )?receptionists?\b/i, "receptionist"],
  [/\bivr numbers?\b/i, "ivr_number"],
  [/\bivrs?\b/i, "ivr"],
  [/\bcampaigns?\b|حملات/i, "campaign"],
  [/\bchannels?\b|قنوات/i, "channel"],
  [/\bskills?\b|مهارات/i, "skill"],
];
export function clock(v: string) {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|ص|م|صباحا|مساء|مساءً)?$/iu.exec(v.trim());
  if (!m) return;
  let h = Number(m[1]);
  if (Number(m[2] ?? 0) > 59 || h > 23 || (!m[3] && !m[2] && h <= 12)) return;
  if (m[3]) {
    if (h < 1 || h > 12) return;
    h = (h % 12) + (/^(pm|م)/iu.test(m[3]) ? 12 : 0);
  }
  return String(h).padStart(2, "0") + ":" + (m[2] ?? "00");
}
const clockPattern = /(?:^|\s)(\d{1,2}(?::\d{2})?\s*(?:am|pm|صباحا|مساءً|مساء|م|ص)?)\s*[.!]?$/iu;
const openWord = /(?:\b(?:opens?|opening|start)\b|بداية|فتح|افتتاح)/iu;
const closeWord = /(?:\b(?:closes?|closing|end|finish)\b|نهاية|اغلاق|إغلاق|اغلق|أغلق)/iu;
const changeWord =
  /^(?:please\s+|kindly\s+|من فضلك\s+)?(?:change|update|set|make|adjust|move|edit|غيّر|غير|عدل|عدّل|اضبط|خلي|اجعل|حدد)\s+/iu;
function hourIntent(message: string, previous?: Memory) {
  const end = clockPattern.exec(message);
  if (!end || !changeWord.test(message)) return;
  const t = clock(end[1]!);
  const head = message.slice(0, end.index).replace(changeWord, "").trim();
  const opening = openWord.test(head),
    closing = closeWord.test(head);
  if (opening === closing) return;
  const name = head
    .replace(openWord, " ")
    .replace(closeWord, " ")
    .replace(
      /\b(?:the|to|at|time|for|of|on|its|it|their|our|schedule|business|working|office|hours?|shour|shours|hrs)\b|(?:^|\s)(?:وقت|ساعات|الدوام|العمل|الساعة|إلى|الى|جدول|للساعة)(?=\s|$)/giu,
      " ",
    )
    .replace(/['’]s\b/g, "")
    .replace(/["“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    name: name || (previous?.focus?.resource === "schedule" ? previous.focus.target : ""),
    key: opening ? "open" : "close",
    t,
  };
}
export const required: Record<string, string[]> = {
  user: ["name", "email"],
  extension: ["number", "name"],
  agent: ["extension"],
  queue: ["name", "number"],
  group: ["name", "number", "members"],
  department: ["name"],
  skill: ["name"],
};
export async function conversation(
  message: string,
  previous: Memory | undefined,
  tid: string,
  call: Transport,
  mayChange: (s: string) => boolean,
): Promise<Next | Choice | undefined> {
  const s = normalize(message)
      .replace(/[?؟.!]+$/g, "")
      .trim(),
    focus = previous?.focus;
  const change = mayChange(message);
  const polite =
    /^(?:can you|could you|would you|will you|i want to|i need to|we want to|we need to|ممكن|هل يمكنك)\s+(?:please\s+)?(.+)$/iu.exec(
      s,
    );
  if (
    polite &&
    mayChange(polite[1]!) &&
    !/[\n;]|\bthen\b|\band\s+(?:create|delete|add|remove|set|update|change)\b/i.test(message)
  ) {
    const direct = message
      .replace(
        /^(?:can you|could you|would you|will you|i want to|i need to|we want to|we need to|ممكن|هل يمكنك)\s+(?:please\s+)?/iu,
        "",
      )
      .replace(/[?؟]+$/, "")
      .trim();
    const resource = resources.find(([re]) => re.test(s))?.[1] ?? "help";
    return {
      resource,
      title: "Would you like to prepare this request? Select it to check the details before approval.",
      choices: [direct],
    };
  }
  if (
    !change &&
    /(?:troubleshoot|diagnos|why|not ringing|can.t receive|not receiving|which queues|doesn.t ring|لا يرن|لا تستقبل|لماذا|أي طوابير)/i.test(
      s,
    ) &&
    /extension|ext\b|agent|تحويلة|موظف/i.test(s)
  ) {
    const ids = s.match(/\b\d{3,6}\b/g) ?? [];
    if (ids.length === 1) return read("phone_check", message, ids[0]);
  }
  const pending = previous?.pending;
  if (pending && !change && pending.action === "create" && pending.resource in required) {
    const missing = required[pending.resource]!.filter((k) => !pending.fields[k]);
    if (missing.length) {
      const key = missing[0]!,
        value = message.replace(new RegExp("^(?:the )?" + key + "(?: is)?[ :]+", "i"), "").trim();
      const ok =
        key === "email"
          ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
          : key === "number" || key === "extension"
            ? /^\d{3,6}$/.test(value)
            : key === "members"
              ? /^\d{3,6}(?:[, ]+\d{3,6})*$/.test(value)
              : key === "name" &&
                /^[\p{L}][\p{L}\d _-]{1,59}$/u.test(value) &&
                !/^(?:yes|no|ok|cancel|confirm|stop|list|show|what|how|which|who|please|نعم|لا|عرض|اعرض)(?:\s|$)/iu.test(
                  value,
                ) &&
                !resources.some(([re]) => re.test(value));
      if (ok && previous.message.length + value.length < 1150) {
        const source = previous.message + " " + key + " " + value;
        return {
          source,
          request: {
            ...pending,
            fields: { ...pending.fields, [key]: key === "members" ? value.split(/[, ]+/) : value },
          },
        };
      }
    }
  }
  if (/^(?:cancel|stop|never mind|nevermind|إلغاء|الغاء)$/i.test(s))
    return {
      resource: "help",
      title: "Request cleared. No change was submitted.",
      choices: ["Show company overview"],
    };
  if (
    change &&
    /^(?:please )?(?:create|add) (?:a |an |new |a new )?(?:user|extension|department|ring group|queue|agent|skill)$/i.test(
      s,
    )
  ) {
    const r = s.endsWith("group") ? "group" : s.split(" ").at(-1)!;
    return { source: message, request: { resource: r, action: "create", target: "", fields: {} } };
  }
  const partial = change ? hourIntent(message, previous) : undefined;
  if (
    partial ||
    (previous?.resume && /^[\p{L}\d ._-]{1,100}$/u.test(message) && !change && !/[?؟]/.test(message))
  ) {
    const p = partial ?? hourIntent(previous!.resume!)!;
    if (!p.t)
      return {
        resource: "schedule",
        title: "Use an exact time such as 4 pm or 16:00.",
        choices: ["List business hours"],
      };
    const all = await call("/svc/ivr-studio/tenants/" + tid + "/ivr/schedules");
    if (!Array.isArray(all.items) || all.next_cursor)
      throw clarify("Unable to check the complete schedule list.");
    const names: string[] = all.items.map((x: Row) => x.name);
    const matches = names.filter((n) => normalize(n) === normalize(partial ? p.name : message));
    const command = (n: string) => "Set schedule " + n + " " + p.key + " to " + p.t;
    if (matches.length === 1 && (partial || !/^(cancel|no|yes|stop|لا|نعم)$/iu.test(message))) {
      const target = matches[0]!;
      return {
        source: command(target),
        request: { resource: "schedule", target, action: "update", fields: { [p.key]: p.t } },
      };
    }
    if (
      partial &&
      /\b(?:today|tomorrow|only|except|weekends?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b|غدا|اليوم|فقط/i.test(
        message,
      )
    )
      return {
        resource: "schedule",
        title:
          "Select the specific days in Business hours. I won't change the entire week for a single-day request.",
        choices: ["List business hours"],
      };
    if (partial)
      return {
        resource: "schedule",
        resume: message,
        title:
          "Which schedule should " +
          (p.key === "close" ? "close" : "open") +
          " at " +
          p.t +
          "? Choose the exact name. All other settings will be preserved.",
        choices: names.slice(0, 12).map(command),
      };
  }
  if (change) {
    const changes: [RegExp, string, string, (m: RegExpExecArray) => Row][] = [
      [
        /^create user (.+) with email (\S+@\S+) and extension (\d{3,6})$/i,
        "user",
        "create",
        (m) => ({ name: m[1], email: m[2], extension: m[3] }),
      ],
      [
        /^create extension (\d{3,6}) named (.+)$/i,
        "extension",
        "create",
        (m) => ({ number: m[1], name: m[2] }),
      ],
      [
        /^create agent for extension (\d{3,6}) named (.+)$/i,
        "agent",
        "create",
        (m) => ({ extension: m[1], name: m[2] }),
      ],
      [/^create skill ([a-z][a-z0-9_]{0,39})$/, "skill", "create", (m) => ({ name: m[1] })],
      [
        /^create queue (.+) number (\d{4}) with (\d+) seconds ring time$/i,
        "queue",
        "create",
        (m) => ({ name: m[1], number: m[2], ring_seconds: Number(m[3]) }),
      ],
      [
        /^create ring group (.+) number (\d{3,6}) with members ([\d ,]+)$/i,
        "group",
        "create",
        (m) => ({ name: m[1], number: m[2], members: m[3]!.split(/[, ]+/) }),
      ],
      [
        /^create (?:a )?digital receptionist (?:named |called )?(.+) with key (\d) for (extension|queue) (\d{3,6})$/i,
        "receptionist",
        "create",
        (m) => ({ name: m[1], options: [{ key: m[2], type: m[3]!.toLowerCase(), value: m[4] }] }),
      ],
      [
        /^create desk phone model (\S+) mac (\S+) for extension (\d{3,6})$/i,
        "device",
        "create",
        (m) => ({ model: m[1], mac: m[2], extension: m[3] }),
      ],
      [
        /^create ivr number (\d{4}) for flow (.+)$/i,
        "ivr_number",
        "create",
        (m) => ({ number: m[1], flow: m[2] }),
      ],
      [
        /^create did (\+\d+) on trunk (.+) to (extension|queue|voicemail) (\d+)$/i,
        "did",
        "create",
        (m) => ({ number: m[1], trunk: m[2], type: m[3]!.toLowerCase(), destination: m[4] }),
      ],
      [
        /^create inbound rule (.+) for did (\+\d+) to (extension|queue|voicemail) (\d+)$/i,
        "inbound",
        "create",
        (m) => ({ name: m[1], number: m[2], type: m[3]!.toLowerCase(), destination: m[4] }),
      ],
      [
        /^create outbound rule (.+) for prefix (\+?\d+) using trunk (.+)$/i,
        "outbound",
        "create",
        (m) => ({ name: m[1], prefix: m[2], trunk: m[3] }),
      ],
      [
        /^create rate table (.+) in ([A-Z]{3})$/i,
        "tariff",
        "create",
        (m) => ({ name: m[1], currency: m[2]!.toUpperCase() }),
      ],
      [
        /^set queue (\d{3,6}) strategy to (hunt|round robin|ring all|most skilled|fewest answered|longest idle)$/i,
        "queue",
        "update",
        (m) => ({ strategy: m[2]!.toLowerCase().replaceAll(" ", "_") }),
      ],
      [
        /^set queue (\d{3,6}) overflow to (extension|voicemail) (\d{3,6})$/i,
        "queue",
        "update",
        (m) => ({ type: m[2]!.toLowerCase(), destination: m[3] }),
      ],
      [
        /^set agent (\d{3,6}) (chat|email|whatsapp) capacity to (\d+)$/i,
        "agent",
        "update",
        (m) => ({ [m[2]!.toLowerCase() + "_capacity"]: Number(m[3]) }),
      ],
      [
        /^change ivr (.+) key (\d) to (extension|queue) (\d{3,6})$/i,
        "ivr",
        "update",
        (m) => ({ options: [{ key: m[2], type: m[3]!.toLowerCase(), value: m[4] }] }),
      ],
      [/^set department (.+) schedule to (.+)$/i, "department", "update", (m) => ({ schedule: m[2] })],
      [/^rename user (\d{3,6}) to (.+)$/i, "user", "update", (m) => ({ name: m[2] })],
      [
        /^(?:enable|disable) (?:voicemail|call waiting) on extension (\d{3,6})$/i,
        "extension",
        "update",
        () => ({ [s.includes("voicemail") ? "voicemail" : "call_waiting"]: s.startsWith("enable") }),
      ],
      [/^(?:disable|enable) user (\d{3,6})$/i, "user", "update", () => ({ enabled: s.startsWith("enable") })],
      [
        /^(?:disable|enable) channel (.+)$/i,
        "channel",
        "update",
        () => ({ enabled: s.startsWith("enable") }),
      ],
      [/^publish ivr (.+) version (\d+)$/i, "ivr", "publish", (m) => ({ version: Number(m[2]) })],
    ];
    for (const [pattern, resource, action, fields] of changes) {
      const m = pattern.exec(message);
      if (m)
        return {
          source: message,
          request: { action, resource, target: action === "create" ? "" : m[1]!, fields: fields(m) },
        };
    }
  }
  if (change && focus?.target && /^\d{3,6}$/.test(focus.target)) {
    const target = focus.target,
      resource = focus.resource;
    const member = /^(add|remove) (?:agent |extension |member )?(\d{3,6})(?: to it| from it)?$/i.exec(s);
    if (member && ["group", "queue"].includes(resource)) {
      const action = member[1]!,
        n = member[2]!;
      return {
        source: action + " extension " + n + (action === "add" ? " to " : " from ") + resource + " " + target,
        request: { resource, target, action, fields: { members: [n] } },
      };
    }
    const ring =
      /^(?:change|update|set) (?:the |its )?(ring|wait|wrap[ -]?up)(?: time| timeout)? (?:to )?(\d+) (?:s|secs?|seconds?)$/i.exec(
        s,
      );
    if (ring && ["extension", "group", "queue"].includes(resource)) {
      const k = ring[1]!.split(/[ -]?up/)[0] + "_seconds";
      return {
        source: "Set " + resource + " " + target + " " + s,
        request: { resource, target, action: "update", fields: { [k]: Number(ring[2]) } },
      };
    }
    const feature = /^(enable|disable) (voicemail|call waiting)$/i.exec(s);
    if (feature && resource === "extension")
      return {
        source: s + " on extension " + target,
        request: {
          resource,
          target,
          action: "update",
          fields: { [feature[2]!.replace(" ", "_")]: feature[1] === "enable" },
        },
      };
  }
  if (change) {
    const forward =
      /^(?:set|change|configure) (?:forwarding (?:on|for) )?extension (\d{3,6}) (?:forwarding )?(no answer|busy|offline) to (extension|queue|voicemail) (\d{3,6})$/.exec(
        s,
      );
    if (forward)
      return {
        source: message,
        request: {
          action: "update",
          resource: "extension",
          target: forward[1]!,
          fields: { condition: forward[2]!.replace(" ", "_"), type: forward[3], destination: forward[4] },
        },
      };
    const timer =
      /^(?:set|change|update) (queue|group|ring group|extension) (\d{3,6}) (ring time|ring timeout|wait time|max wait|wrap up|wrap up time|sla|short abandon|priority|max waiting) (?:to )?(\d+)(?: seconds?)?$/.exec(
        s,
      );
    if (timer) {
      const name = timer[3]!;
      const key = name.startsWith("ring")
        ? "ring_seconds"
        : name.startsWith("wrap")
          ? "wrap_seconds"
          : name === "sla"
            ? "sla_seconds"
            : name === "priority"
              ? "default_priority"
              : name === "max waiting"
                ? "max_waiting"
                : name === "short abandon"
                  ? "short_abandon_seconds"
                  : "wait_seconds";
      return {
        source: message,
        request: {
          resource: timer[1]!.replace("ring ", ""),
          target: timer[2]!,
          action: "update",
          fields: { [key]: Number(timer[4]) },
        },
      };
    }
    const member =
      /^(add|remove) (?:agent |extension |member )?(\d{3,6}) (to|from) (?:the )?(queue|ring group|group|department) ([\p{L}0-9 -]{1,80})$/u.exec(
        s,
      );
    if (member && (member[1] === "add") === (member[3] === "to"))
      return {
        source: message,
        request: {
          resource: member[4]!.replace("ring ", ""),
          target: member[5]!,
          action: member[1]!,
          fields: { members: [member[2]] },
        },
      };
  }
  if (
    change ||
    /\b(?:create|delete|remove|disable|enable|add|assign|set|change|configure|update|turn|rename|without|not|except|how to)\b|كيف|تغيير|احذف|أضف|انشئ/i.test(
      s,
    )
  )
    return;
  const adminArea =
    /^(?:(?:show|list|my|the|me|all|our|recent|company|current) )*(audit log|audit|audit history|feature codes|dial codes|voicemail policy|recording settings|recording policy|recording and ai|ai settings|messaging channels|مدونة التدقيق|إعدادات التسجيل|سجل التدقيق|رموز الاتصال|سياسة البريد الصوتي)$/.exec(
      s,
    )?.[1];
  if (adminArea)
    return read(
      /audit|التدقيق/.test(adminArea)
        ? "audit"
        : /codes|رموز/.test(adminArea)
          ? "dial_codes"
          : /voicemail|البريد/.test(adminArea)
            ? "mailbox"
            : /channels/.test(adminArea)
              ? "channel"
              : /ai settings/.test(adminArea)
                ? "ai_settings"
                : "recording",
      message,
    );
  if (/^(?:help|hello|hi|what can you do|what can i do|مساعدة|مرحبا|ماذا يمكنك أن تفعل)$/i.test(s))
    return read("help", message);
  if (
    /^(?:show |check |run |give me )?(?:(?:a|my|the) )?(?:system health|health check|configuration check|diagnostics|routing issues|configuration issues|system issues|فحص النظام|مشاكل النظام)$/i.test(
      s,
    )
  )
    return read("diagnostics", message);
  if (
    /^(?:(?:list|show|how many|all|current|my|the|me|are there) )*(?:live|ongoing|active|current) calls?(?: now| right now| are there)?$|مكالمات (?:جارية|نشطة)/i.test(
      s,
    )
  )
    return read("live_calls", message);
  if (
    /^(?:(?:show|list|how many|my|the|me|all) )*(?:business hours|working hours|office hours|schedules?|ساعات العمل|أوقات الدوام)$/i.test(
      s,
    )
  )
    return read("schedule", message);
  if (
    /^(?:(?:show|list|how many|my|the|me|all) )*(?:queue (?:stats|performance|sla|status)|service levels?|live queues?)$/i.test(
      s,
    )
  )
    return read("service_levels", message);
  const resourcesFound = resources.filter(([re]) => re.test(s)).map(([, r]) => r);
  const state = statuses.find(([re]) => re.test(s))?.[1];
  const short =
    /^(?:(?:what about|and|show|only|how many|the|just|show me) )?(?:active|available|busy|offline|online|signed in|logged in|away|ready|enabled|disabled|unassigned|registered|inactive)(?: ones| now| only)?$/i.test(
      s,
    );
  const r = resourcesFound[0] ?? (short ? focus?.resource : undefined);
  const numbers = s.match(/\b\d{3,6}\b/g) ?? [];
  if (
    (r === "agent" || (short && focus?.resource === "queue")) &&
    (state || /\bstatus\b|حالة|\bagents? (?:in|for|of) (?:queue )?\d{3,6}/i.test(s)) &&
    !/\b(?:yesterday|today|last|week|month|history|since)\b/i.test(s)
  ) {
    const queue = s.match(/\b(?:que(?:ue)?|q)\s*#?\s*(\d{3,6})\b|(?:طابور|الطابور)\s*(\d{3,6})/i);
    const q =
      queue?.[1] ??
      queue?.[2] ??
      s.match(/\bagents?\s+(?:in|for|of)\s+(\d{3,6})\b/i)?.[1] ??
      (short && focus?.resource === "queue" ? focus.target : undefined);
    if (resourcesFound.includes("queue") && !q)
      return {
        title: "Give the queue number to check its agents.",
        resource: "queue",
        choices: ["Show queues"],
      };
    if (
      numbers.length > 1 ||
      (statuses.filter(([re]) => re.test(s)).length > 1 && !/غير (?:متصل|نشط)/.test(s))
    )
      return {
        title: "Select one status and one queue or agent.",
        resource: "agent",
        choices: ["Active agents", "Available agents", "Agent status"],
      };
    const filter = state ?? "all";
    return read(
      "staffing",
      q && short ? message + " queue " + q : message,
      q ?? numbers[0] ?? "",
      (q ? "queue:" : "") + filter,
    );
  }
  if (
    (r === "extension" || /\bphones?\b/.test(s)) &&
    /\b(?:registered|unregistered|online|offline|active|inactive)\b|متصل|نشط/i.test(s)
  )
    return read(
      "registrations",
      message,
      numbers[0] ?? "",
      /\b(?:offline|inactive|unregistered)\b|غير متصل/i.test(s) ? "offline" : "online",
    );
  if (
    r &&
    !numbers.length &&
    ((state &&
      ["enabled", "disabled", "active", "offline"].includes(state) &&
      ["user", "queue", "group", "trunk", "did", "channel"].includes(r)) ||
      (r === "extension" && /unassigned/.test(s)))
  )
    return read(
      r,
      message,
      "",
      r === "extension" ? "unassigned" : state === "offline" || state === "disabled" ? "disabled" : "enabled",
    );
  if (
    focus &&
    /^(?:and |what about |show )?\d{3,6}$/.test(s) &&
    numbers.length === 1 &&
    ["queue", "extension", "group", "agent", "user", "ivr", "receptionist"].includes(focus.resource)
  )
    return read(focus.resource, message, numbers[0]);
  if (
    r &&
    numbers.length === 1 &&
    /^(?:(?:show|list|me|the|details|of|for|members|who is in) )*(?:queue|que|extension|ext|ring group|group|user|agent|ivr|digital receptionist) #?\d{3,6}(?: details| members)?$/i.test(
      s,
    )
  )
    return read(r, message, numbers[0]);
  if (
    r &&
    /^(?:(?:show|list|my|the|me|all|total|how many) )*(?:extensions?|users?|departments?|agents?|queues?|ring groups?|campaigns?|channels?|skills?|ai agents?|ivr numbers?|ivrs?|trunks?|dids?)(?: are there| do we have)?$/i.test(
      s,
    )
  )
    return read(r, message);
  if (focus && focus.target && /^(who is in it|show members|members|show details|details)$/.test(s))
    return read(focus.resource, show(focus.resource, focus.target), focus.target);
  return;
}

export async function operationalRead(
  input: RequestPlan,
  tid: string,
  call: Transport,
  list: (k: string) => Promise<Row[]>,
  ref: (k: string, t: string) => Promise<Row>,
) {
  const { resource: r, filter, target } = input;
  const web = "/tenants/" + tid + "/";
  const result = (title: string, rows: Row[], summary?: string) => ({
    title,
    rows,
    summary: summary ?? rows.length + " matching records",
    label: "",
  });
  const requireList = (items: unknown): Row[] => {
    if (!Array.isArray(items)) throw clarify("Status unavailable. Try again before drawing conclusions.");
    return items;
  };
  if (r === "help")
    return result(
      "What would you like to do?",
      [
        { task: "Check live status", try: "Active agents in queue 8003" },
        { task: "Diagnose routing", try: "Run a health check" },
        { task: "Edit hours", try: "Set schedule Call Center close to 4 pm" },
        { task: "Create or edit", try: "Create a user" },
        { task: "Follow up after showing a queue", try: "Add extension 1001" },
        { task: "Get instructions", try: "How do I connect a SIP trunk?" },
      ],
      "Use the Actions menu to choose a task. I will show a review before submitting any changes.",
    );
  if (r === "phone_check") {
    if (!/^\d{3,6}$/.test(target)) throw clarify("Give one extension number to check.");
    const ext = await ref("extension", target);
    const [agents, queues, phones, settings] = await Promise.all([
      list("agent"),
      list("queue"),
      call(web + "agent/phones").catch(() => null),
      call(web + "extensions/" + ext.id + "/settings"),
    ]);
    const agent = agents.find((a) => a.extension === target);
    const registered = Array.isArray(phones?.online) ? phones.online.includes(target) : null;
    const rows: Row[] = [
      {
        check: "Phone",
        value: registered
          ? "Registered"
          : settings.hidden || registered === null
            ? "Unknown or hidden"
            : "No visible registration",
      },
      {
        check: "Queue agent",
        value: !agent ? "Not assigned" : !agent.enabled ? "Disabled" : (agent.live?.state ?? "Unknown"),
      },
      { check: "Manual status", value: settings.manual_status ?? "Unknown" },
      { check: "Hours", value: settings.hours_mode ?? "Unknown" },
      { check: "Ring seconds", value: settings.ring_seconds },
      { check: "Call waiting", value: settings.call_waiting },
    ];
    const memberships = queues.filter((x) => agent && x.members?.includes(agent.id));
    if (!memberships.length) rows.push({ check: "Queue membership", value: "No assigned queues" });
    for (const q of memberships)
      rows.push({
        check: "Queue " + (q.number ?? q.name),
        value: [q.display_name, q.enabled ? "enabled" : "disabled", q.strategy].join(" · "),
      });
    return result(
      "Phone and queue check · " + target,
      rows,
      "Current settings and registration. Phone registration and queue sign-in are separate. A call trace is needed to explain a specific missed call.",
    );
  }
  if (r === "staffing" || (r === "agent" && !target)) {
    const queue = filter?.startsWith("queue:") ? await ref("queue", target) : null;
    const all = await list("agent");
    const phone = await call(web + "agent/phones").catch(() => null);
    const online = Array.isArray(phone?.online) ? new Set(phone.online) : null;
    const kind = filter?.replace("queue:", "") ?? "all";
    const chosen = queue
      ? all.filter((x) => queue.members?.includes(x.id))
      : target
        ? [await ref("agent", target)]
        : all;
    const agents = chosen.map((x) => {
      const live = x.live?.state;
      const status =
        (
          {
            available: "available",
            on_call: "busy",
            reserved: "ringing",
            wrap_up: "wrap_up",
            away: "away",
            logged_out: "offline",
          } as Record<string, string>
        )[live] ?? "unknown";
      return {
        extension: x.extension,
        name: x.display_name,
        enabled: x.enabled,
        status,
        phone: !x.extension
          ? "Digital"
          : !online
            ? "Unknown"
            : online.has(x.extension)
              ? "Registered"
              : "Not visible online",
        answered_today: x.live?.answered_today,
      };
    });
    const known = agents.filter((a) => a.enabled && a.status !== "unknown");
    const count = agents.filter((a) => a.enabled && a.status === "unknown").length;
    const active = known.filter((a) => a.status !== "offline");
    const rows =
      kind === "all"
        ? agents
        : kind === "enabled" || kind === "disabled"
          ? agents.filter((a) => a.enabled === (kind === "enabled"))
          : kind === "active"
            ? active
            : known.filter((a) => a.status === kind);
    return result(
      (kind === "all"
        ? "Agent status"
        : kind[0]!.toUpperCase() + kind.slice(1).replace("_", " ") + " agents") +
        (queue ? " · Queue " + target : ""),
      rows,
      rows.length +
        " matching of " +
        agents.length +
        " configured · " +
        active.length +
        " signed in · " +
        known.filter((a) => a.status === "available").length +
        " available · " +
        (agents.length - known.length - count) +
        " disabled" +
        (count ? " · " + count + " status unknown" : "") +
        ". " +
        (online
          ? "Visible registered agent phones · " +
            agents.filter((a) => a.phone === "Registered").length +
            ". "
          : "Phone registration unavailable. ") +
        "Active means signed into the queue system, including busy and away.",
    );
  }
  if (r === "registrations") {
    const [phones, dir] = await Promise.all([call(web + "agent/phones"), call(web + "directory?limit=500")]);
    if (dir.truncated) throw clarify("The directory is incomplete. Check the extension directory.");
    const registered = new Set(requireList(phones.online));
    const rows = requireList(dir.items)
      .filter((x) => !target || x.extension === target)
      .filter((x) => registered.has(x.extension) === (filter !== "offline"))
      .map((x) => ({ extension: x.extension, name: x.name }));
    return result(
      filter === "offline" ? "Offline extensions" : "Registered extensions",
      rows,
      rows.length + " matching visible phones · " + phones.checked_at + " · Hidden extensions are excluded.",
    );
  }
  if (r === "live_calls" || r === "service_levels") {
    const snap = await call(web + "live/snapshot");
    const rows =
      r === "live_calls"
        ? requireList(snap.calls)
            .filter((x) => x.state !== "ended")
            .map((x) => ({
              direction: x.direction,
              queue: x.queue,
              state: x.state,
              extension: x.agent_extension,
            }))
        : requireList(snap.queues).map((x) => ({
            queue: x.name,
            waiting: x.waiting,
            answered: x.answered,
            abandoned: x.abandoned,
            service_level_pct: x.service_level_pct,
          }));
    return result(
      r === "live_calls" ? "Active calls" : "Queue performance",
      rows,
      (snap.simulated ? "Simulated wallboard" : "Wallboard snapshot") +
        " · " +
        rows.length +
        " visible · " +
        new Date(snap.server_time).toISOString(),
    );
  }
  if (r === "diagnostics") {
    const [queues, agents, trunks, dids, numbers, flows] = (await Promise.all(
      ["queue", "agent", "trunk", "did", "ivr_number", "ivr"].map((k) => list(k)),
    )) as [Row[], Row[], Row[], Row[], Row[], Row[]];
    const rows: Row[] = [];
    for (const q of queues.filter((q) => q.enabled)) {
      const members = agents.filter((a) => q.members?.includes(a.id) && a.enabled);
      const check = !members.length
        ? "No enabled members"
        : members.some((a) => a.live?.state === "available")
          ? ""
          : members.some((a) => !a.live?.state)
            ? "Agent status unknown"
            : "No available members right now";
      if (check) rows.push({ area: "Queue", name: q.number || q.display_name, check });
    }
    for (const n of numbers.filter((n) => n.enabled))
      if (!flows.some((f) => f.id === n.flow_id && f.published_version))
        rows.push({ area: "IVR", name: n.number, check: "No published flow found" });
    for (const d of dids.filter((d) => d.enabled))
      if (!trunks.some((t) => t.id === d.trunk_id && t.enabled && t.allow_inbound))
        rows.push({ area: "DID", name: d.e164, check: "No enabled inbound trunk found" });
    return result(
      "Routing checks",
      rows,
      rows.length +
        " items for review across " +
        queues.length +
        " queues, " +
        numbers.length +
        " IVR numbers and " +
        dids.length +
        " DIDs. A staffing warning may be normal outside business hours. No calls placed.",
    );
  }
  if (r === "dial_codes") {
    const v = await call(web + "feature-codes");
    return result(
      "Dial codes",
      requireList(v.features).map((x) => ({ feature: x.label, code: x.code, custom: x.overridden })),
      "Profile " + v.profile + " · Operator " + (v.operator_extension ?? "unassigned"),
    );
  }
  if (r === "mailbox") {
    const v = await call(web + "voicemail-policy");
    return result("Voicemail policy", [
      {
        mailbox_limit_mb: v.mailbox_limit_mb,
        retention_days: v.retention_days,
        automatic_deletion: v.purge_enabled,
        operator_active: v.operator_active,
        operator: v.operator_extension,
      },
    ]);
  }
  if (r === "audit") {
    const rows = await call(web + "audit?limit=20");
    return result(
      "Recent administrative actions",
      requireList(rows.items).map((x) => ({ time: x.at, actor: x.actor_name, action: x.action })),
      "Up to 20 most recent entries. Open Audit for full history and filters.",
    );
  }
  if (r === "recording") {
    const [rec, ai] = await Promise.all([
      call("/svc/recordings" + web + "recording-policy"),
      call("/svc/conv-intel" + web + "settings"),
    ]);
    if (!rec.policy?.mode || !ai.mode) throw clarify("Recording settings could not be verified.");
    const p = rec.policy;
    return result(
      "Recording and AI",
      [
        {
          recording: p.mode,
          directions: p.directions,
          retention_days: p.retention_days,
          analysis: ai.mode,
          transcripts: ai.recording_transcripts ?? "default",
        },
      ],
      "Company policy. Individual queues and extension exceptions may apply.",
    );
  }
  if (["user", "queue", "group", "trunk", "did", "channel", "extension"].includes(r) && filter) {
    const items = await list(r);
    const rows = items.filter((x) =>
      filter === "unassigned"
        ? !x.user_id
        : r === "user"
          ? x.disabled === (filter === "disabled")
          : x.enabled === (filter === "enabled"),
    );
    return result(
      filter + " · " + r,
      rows.map((x) => ({
        number: x.extension ?? x.number ?? x.e164,
        name: x.display_name ?? x.name,
        status: filter,
      })),
    );
  }
  return;
}
