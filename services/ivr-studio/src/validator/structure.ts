// Shape checks for untrusted flow JSON. These run first; graph checks only run
// on flows whose nodes have usable ids and types.

import { NODE_TYPES, SCHEMA_VERSION } from "../flow/types.js";
import type { Issue } from "./issues.js";

export const LIMITS = {
  maxNodes: 500,
  maxOptions: 12,
  maxBranches: 20,
  maxTests: 100,
  dtmfTimeoutMs: [1000, 60000] as const,
  httpTimeoutMs: [100, 10000] as const,
  routeTimeoutS: [5, 3600] as const,
  transferTimeoutS: [5, 300] as const,
  agentTimeoutS: [10, 1800] as const,
  agentMaxTurns: [1, 100] as const,
  maxAttempts: [1, 5] as const,
  digits: [1, 32] as const,
  interDigitMs: [500, 10000] as const,
  maxHolidays: 200,
};

export const NODE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const VAR_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const DIGITS_RE = /^[0-9*#]{1,32}$/;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const OPS = new Set(["eq", "neq", "in", "exists", "not_exists", "gt", "lt", "matches"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

export function checkStructure(input: unknown): Issue[] {
  const issues: Issue[] = [];
  const err = (code: string, path: string, message: string, node_id?: string) =>
    issues.push({ severity: "error", code, path, message, ...(node_id ? { node_id } : {}) });

  if (!isObj(input)) {
    err("invalid_type", "", "The flow must be a JSON object.");
    return issues;
  }
  const f = input;

  if (f.schema_version !== SCHEMA_VERSION)
    err("schema_version", "schema_version", `schema_version must be "${SCHEMA_VERSION}".`);
  if (!isStr(f.name) || f.name.trim() === "" || f.name.length > 120)
    err("invalid_value", "name", "name is required (1-120 characters).");
  if (f.description !== undefined && !isStr(f.description)) err("invalid_type", "description", "description must be a string.");

  if (!Array.isArray(f.languages) || f.languages.length === 0 || !f.languages.every((l) => isStr(l) && LANG_RE.test(l)))
    err("invalid_value", "languages", 'languages must be a non-empty list of language codes such as "en", "ar".');
  else if (new Set(f.languages).size !== f.languages.length) err("invalid_value", "languages", "languages has duplicates.");
  if (!isStr(f.default_language) || (Array.isArray(f.languages) && !f.languages.includes(f.default_language)))
    err("invalid_value", "default_language", "default_language must be one of languages.");
  if (!isStr(f.start)) err("missing_field", "start", "start must name the first node.");

  // Emergency config: shape only here; semantic checks are in the graph pass.
  if (f.emergency !== undefined) {
    if (!isObj(f.emergency)) err("invalid_type", "emergency", "emergency must be an object.");
    else {
      const e = f.emergency;
      if (!isStr(e.pack) || e.pack === "") err("invalid_value", "emergency.pack", "emergency.pack is required.");
      if (!Array.isArray(e.numbers) || !e.numbers.every((n) => isStr(n) && DIGITS_RE.test(n)))
        err("invalid_value", "emergency.numbers", "emergency.numbers must be a list of dialable digit strings.");
      if (!isStr(e.destination)) err("invalid_value", "emergency.destination", "emergency.destination is required.");
    }
  }

  if (f.schedules !== undefined) {
    if (!isObj(f.schedules)) err("invalid_type", "schedules", "schedules must be an object keyed by schedule name.");
    else
      for (const [name, s] of Object.entries(f.schedules)) {
        const p = `schedules.${name}`;
        checkSchedule(s, p, err);
      }
  }

  if (f.voice !== undefined && (!isObj(f.voice) || !Object.values(f.voice).every((v) => isStr(v) && v.length > 0 && v.length <= 64)))
    err("invalid_value", "voice", "voice must map languages to voice names (up to 64 characters).");

  if (f.variables !== undefined) {
    if (!isObj(f.variables)) err("invalid_type", "variables", "variables must be an object.");
    else
      for (const [name, v] of Object.entries(f.variables)) {
        if (!VAR_NAME_RE.test(name)) err("invalid_value", `variables.${name}`, "Variable names use letters, digits and _.");
        if (!isObj(v)) err("invalid_type", `variables.${name}`, "A variable declaration must be an object.");
      }
  }

  if (!Array.isArray(f.nodes)) {
    err("invalid_type", "nodes", "nodes must be a list.");
    return issues;
  }
  if (f.nodes.length === 0) err("invalid_value", "nodes", "A flow needs at least one node.");
  if (f.nodes.length > LIMITS.maxNodes) err("too_many_nodes", "nodes", `A flow can have at most ${LIMITS.maxNodes} nodes.`);

  const seen = new Set<string>();
  f.nodes.forEach((n, i) => {
    const p = `nodes[${i}]`;
    if (!isObj(n)) return err("invalid_type", p, "A node must be an object.");
    const id = n.id;
    if (!isStr(id) || !NODE_ID_RE.test(id)) return err("invalid_node_id", `${p}.id`, "Node ids start with a letter and use letters, digits, _ and - (max 64).");
    if (seen.has(id)) err("duplicate_node_id", `${p}.id`, `Node id "${id}" is used more than once.`, id);
    seen.add(id);
    if (!isStr(n.type) || !(NODE_TYPES as readonly string[]).includes(n.type))
      return err("unknown_node_type", `${p}.type`, `Unknown node type "${String(n.type)}". Allowed: ${NODE_TYPES.join(", ")}.`, id);
    checkNode(n, p, id, err);
  });

  if (f.tests !== undefined) {
    if (!Array.isArray(f.tests) || f.tests.length > LIMITS.maxTests) err("invalid_value", "tests", `tests must be a list of at most ${LIMITS.maxTests}.`);
    else
      f.tests.forEach((t, i) => {
        if (!isObj(t) || !isStr(t.name) || !isObj(t.scenario) || !Array.isArray((t.scenario as Obj).events) || !isObj(t.expect))
          err("invalid_value", `tests[${i}]`, "A test needs name, scenario.events and expect.");
      });
  }
  return issues;
}

type ErrFn = (code: string, path: string, message: string, node_id?: string) => void;

function checkNode(n: Obj, p: string, id: string, err: ErrFn) {
  const ref = (field: string, required = true) => {
    const v = n[field];
    if (v === undefined || v === null || v === "") {
      if (required) err("dead_end", `${p}.${field}`, `${n.type} node "${id}" has no ${field} path.`, id);
    } else if (!isStr(v)) err("invalid_type", `${p}.${field}`, `${field} must be a node id.`, id);
  };
  const range = (field: string, [lo, hi]: readonly [number, number], unit: string) => {
    const v = n[field];
    if (!isInt(v) || v < lo || v > hi) err("out_of_range", `${p}.${field}`, `${field} must be a whole number from ${lo} to ${hi} ${unit}.`, id);
  };
  const prompt = (field: string, required = true) => {
    const v = n[field];
    if (v === undefined) {
      if (required) err("missing_field", `${p}.${field}`, `${n.type} node "${id}" needs a ${field}.`, id);
      return;
    }
    if (!isObj(v) || (!isObj(v.say) && !isObj(v.audio)))
      return err("invalid_value", `${p}.${field}`, `${field} needs "say" or "audio" text per language.`, id);
    for (const k of ["say", "audio"]) {
      const m = v[k];
      if (m !== undefined && (!isObj(m) || !Object.values(m).every(isStr)))
        err("invalid_value", `${p}.${field}.${k}`, `${field}.${k} must map languages to strings.`, id);
    }
  };

  switch (n.type) {
    case "answer":
      ref("next");
      break;
    case "play":
      prompt("prompt");
      ref("next");
      break;
    case "collect_dtmf": {
      if (n.mode !== "menu" && n.mode !== "input") err("invalid_value", `${p}.mode`, 'mode must be "menu" or "input".', id);
      prompt("prompt");
      prompt("retry_prompt", false);
      prompt("no_input_prompt", false);
      prompt("invalid_prompt", false);
      range("min_digits", LIMITS.digits, "digits");
      range("max_digits", LIMITS.digits, "digits");
      if (isInt(n.min_digits) && isInt(n.max_digits) && n.min_digits > n.max_digits)
        err("invalid_value", `${p}.min_digits`, "min_digits cannot exceed max_digits.", id);
      range("timeout_ms", LIMITS.dtmfTimeoutMs, "ms");
      range("max_attempts", LIMITS.maxAttempts, "attempts");
      if (n.max_no_input !== undefined) range("max_no_input", LIMITS.maxAttempts, "attempts");
      if (n.max_invalid !== undefined) range("max_invalid", LIMITS.maxAttempts, "attempts");
      ref("on_no_input", false);
      ref("on_invalid", false);
      if (n.terminator !== undefined && n.terminator !== "#" && n.terminator !== "*")
        err("invalid_value", `${p}.terminator`, 'terminator must be "#" or "*".', id);
      ref("on_failure");
      if (n.on_timeout !== undefined) ref("on_timeout");
      if (n.mode === "menu") {
        // A menu with no keys is an announcement (3CX IVR without options): it waits timeout_ms, then goes
        // to on_no_input; any key is invalid (on_invalid may point back at the menu to repeat it).
        const announcement = (n.options === undefined || (isObj(n.options) && Object.keys(n.options).length === 0)) && n.direct_dial === undefined;
        if (announcement) {
          if (!isStr(n.on_no_input) || n.on_no_input === "")
            err("dead_end", `${p}.options`, `Menu "${id}" has no options. Give it options, or on_no_input to make it an announcement.`, id);
        } else if (n.options !== undefined && !isObj(n.options)) err("invalid_type", `${p}.options`, "options must be an object.", id);
        else {
          const opts = isObj(n.options) ? n.options : {};
          if (Object.keys(opts).length > LIMITS.maxOptions)
            err("out_of_range", `${p}.options`, `A menu can have at most ${LIMITS.maxOptions} options.`, id);
          for (const [digits, o] of Object.entries(opts)) {
            const op = `${p}.options.${digits}`;
            if (!DIGITS_RE.test(digits)) err("invalid_value", op, `Option key "${digits}" must be DTMF digits (0-9, *, #).`, id);
            else if (isInt(n.max_digits) && digits.length > n.max_digits)
              err("invalid_value", op, `Option "${digits}" is longer than max_digits (${n.max_digits}), so callers can never pick it.`, id);
            if (!isObj(o) || !isStr(o.next) || o.next === "") err("dead_end", `${op}.next`, `Option "${digits}" of "${id}" goes nowhere.`, id);
            else if (o.set !== undefined && (!isObj(o.set) || !Object.entries(o.set).every(([k, v]) => VAR_NAME_RE.test(k) && isStr(v))))
              err("invalid_value", `${op}.set`, "set must map variable names to strings.", id);
          }
        }
        if (n.save_as !== undefined && (!isStr(n.save_as) || !VAR_NAME_RE.test(n.save_as)))
          err("invalid_value", `${p}.save_as`, "save_as must be a variable name.", id);
      } else if (n.mode === "input") {
        if (!isStr(n.save_as) || !VAR_NAME_RE.test(n.save_as))
          err("missing_field", `${p}.save_as`, `Input "${id}" needs save_as (a variable name).`, id);
        ref("next");
        if (n.options !== undefined) err("invalid_value", `${p}.options`, "options are only for menu mode.", id);
        if (n.pattern !== undefined) {
          if (!isStr(n.pattern)) err("invalid_type", `${p}.pattern`, "pattern must be a string.", id);
          else
            try {
              new RegExp(n.pattern);
            } catch {
              err("invalid_value", `${p}.pattern`, "pattern is not a valid regular expression.", id);
            }
        }
      }
      if (n.sensitive !== undefined && typeof n.sensitive !== "boolean") err("invalid_type", `${p}.sensitive`, "sensitive must be true or false.", id);
      if (n.inter_digit_timeout_ms !== undefined) range("inter_digit_timeout_ms", LIMITS.interDigitMs, "ms");
      if (n.direct_dial !== undefined) {
        const d = n.direct_dial;
        if (n.mode !== "menu") err("invalid_value", `${p}.direct_dial`, "direct_dial is only for menus.", id);
        if (!isObj(d)) err("invalid_type", `${p}.direct_dial`, "direct_dial must be {timeout_s, on_failure}.", id);
        else {
          if (!isInt(d.timeout_s) || d.timeout_s < LIMITS.routeTimeoutS[0] || d.timeout_s > LIMITS.routeTimeoutS[1])
            err("out_of_range", `${p}.direct_dial.timeout_s`, `direct_dial.timeout_s must be ${LIMITS.routeTimeoutS[0]}-${LIMITS.routeTimeoutS[1]} seconds.`, id);
          if (!isStr(d.on_failure) || d.on_failure === "") err("dead_end", `${p}.direct_dial.on_failure`, `Menu "${id}" has no path for an extension that does not answer.`, id);
          if (isInt(n.max_digits) && n.max_digits < 3)
            err("invalid_value", `${p}.max_digits`, "With direct_dial, max_digits must be at least 3 so callers can dial an extension.", id);
        }
      }
      break;
    }
    case "condition":
      if (!Array.isArray(n.branches) || n.branches.length === 0)
        err("missing_field", `${p}.branches`, `Condition "${id}" needs at least one branch.`, id);
      else {
        if (n.branches.length > LIMITS.maxBranches) err("out_of_range", `${p}.branches`, `At most ${LIMITS.maxBranches} branches.`, id);
        n.branches.forEach((b, i) => {
          const bp = `${p}.branches[${i}]`;
          if (!isObj(b)) return err("invalid_type", bp, "A branch must be an object.", id);
          checkCondition(b.when, `${bp}.when`, id, err, 0);
          if (!isStr(b.next) || b.next === "") err("dead_end", `${bp}.next`, `Branch ${i} of "${id}" goes nowhere.`, id);
        });
      }
      ref("else");
      break;
    case "route": {
      const t = n.target;
      if (!isObj(t)) err("missing_field", `${p}.target`, `Route "${id}" needs a target.`, id);
      else if (t.kind === "queue") {
        if (!isStr(t.queue) || t.queue === "") err("invalid_value", `${p}.target.queue`, "target.queue is required.", id);
      } else if (t.kind === "extension" || t.kind === "voicemail") {
        if (!isStr(t.extension) || !/^[0-9]{2,8}$/.test(t.extension)) err("invalid_value", `${p}.target.extension`, "target.extension must be 2-8 digits.", id);
      } else err("invalid_value", `${p}.target.kind`, 'target.kind must be "queue", "extension" or "voicemail".', id);
      range("timeout_s", LIMITS.routeTimeoutS, "seconds");
      if (n.priority !== undefined && (!isInt(n.priority) || n.priority < 0 || n.priority > 9))
        err("out_of_range", `${p}.priority`, "priority must be 0-9.", id);
      if (n.required_skills !== undefined && (!Array.isArray(n.required_skills) || n.required_skills.length > 10 || !n.required_skills.every((s) => isStr(s) && /^[a-z][a-z0-9_]{0,63}$/.test(s))))
        err("invalid_value", `${p}.required_skills`, "required_skills must be up to 10 snake_case skill names, e.g. lang_ar.", id);
      if (n.required_skills !== undefined && isObj(t) && t.kind !== "queue")
        err("invalid_value", `${p}.required_skills`, "required_skills only applies to queue targets.", id);
      if (n.intent !== undefined && (!isStr(n.intent) || !/^[a-z][a-z0-9_]{0,63}$/.test(n.intent)))
        err("invalid_value", `${p}.intent`, "intent must be a snake_case name, e.g. lost_card.", id);
      if (n.timeout_target !== undefined) {
        const tt = n.timeout_target;
        if (!isObj(t) || t.kind !== "queue") err("invalid_value", `${p}.timeout_target`, "timeout_target only applies to queue targets.", id);
        if (!isObj(tt) || (tt.kind !== "extension" && tt.kind !== "voicemail") || !isStr(tt.extension) || !/^[0-9]{3,6}$/.test(tt.extension))
          err("invalid_value", `${p}.timeout_target`, 'timeout_target must be {kind: "extension" or "voicemail", extension: 3-6 digits}.', id);
      }
      if (n.use_queue_overflow !== undefined) {
        if (typeof n.use_queue_overflow !== "boolean") err("invalid_type", `${p}.use_queue_overflow`, "use_queue_overflow must be true or false.", id);
        else if (n.use_queue_overflow && (!isObj(t) || t.kind !== "queue"))
          err("invalid_value", `${p}.use_queue_overflow`, "use_queue_overflow only applies to queue targets.", id);
      }
      ref("on_failure");
      break;
    }
    case "ai_agent":
      if (!isStr(n.agent) || n.agent === "") err("missing_field", `${p}.agent`, `AI agent node "${id}" needs an agent profile.`, id);
      if (n.instructions !== undefined && (!isStr(n.instructions) || n.instructions.length > 8000))
        err("invalid_value", `${p}.instructions`, "instructions must be text up to 8000 characters.", id);
      range("max_turns", LIMITS.agentMaxTurns, "turns");
      range("timeout_s", LIMITS.agentTimeoutS, "seconds");
      for (const k of ["outputs", "inputs"])
        if (n[k] !== undefined && (!Array.isArray(n[k]) || !(n[k] as unknown[]).every((v) => isStr(v) && VAR_NAME_RE.test(v))))
          err("invalid_value", `${p}.${k}`, `${k} must be a list of variable names.`, id);
      if (!isObj(n.outcomes) || Object.keys(n.outcomes).length === 0)
        err("dead_end", `${p}.outcomes`, `AI agent "${id}" needs at least one outcome (e.g. resolved, escalate).`, id);
      else
        for (const [name, to] of Object.entries(n.outcomes)) {
          if (!VAR_NAME_RE.test(name)) err("invalid_value", `${p}.outcomes.${name}`, "Outcome names use letters, digits and _.", id);
          if (!isStr(to) || to === "") err("dead_end", `${p}.outcomes.${name}`, `Outcome "${name}" of "${id}" goes nowhere.`, id);
        }
      ref("on_error");
      break;
    case "http_tool":
      if (!isStr(n.method) || !METHODS.has(n.method)) err("invalid_value", `${p}.method`, "method must be GET, POST, PUT, PATCH or DELETE.", id);
      if (!isStr(n.url) || !/^https?:\/\//.test(n.url)) err("invalid_value", `${p}.url`, "url must start with https:// (or http:// for lab use).", id);
      if (n.headers !== undefined && (!isObj(n.headers) || !Object.values(n.headers).every(isStr)))
        err("invalid_value", `${p}.headers`, "headers must map names to strings.", id);
      range("timeout_ms", LIMITS.httpTimeoutMs, "ms");
      if (n.save_as !== undefined && (!isStr(n.save_as) || !VAR_NAME_RE.test(n.save_as)))
        err("invalid_value", `${p}.save_as`, "save_as must be a variable name.", id);
      ref("next");
      ref("on_error");
      break;
    case "transfer":
      if (!isStr(n.to) || !(/^\+?[0-9]{2,15}$/.test(n.to) || /^sips?:[^\s]+$/.test(n.to)))
        err("invalid_value", `${p}.to`, "to must be a phone number (E.164) or a sip: URI.", id);
      range("timeout_s", LIMITS.transferTimeoutS, "seconds");
      ref("on_failure");
      break;
    case "hangup":
      break;
  }
}

function checkCondition(c: unknown, path: string, id: string, err: ErrFn, depth: number) {
  if (depth > 8) return err("invalid_value", path, "Conditions are nested too deeply.", id);
  if (!isObj(c)) return err("invalid_type", path, "when must be a condition object.", id);
  if ("all" in c || "any" in c) {
    const list = (c.all ?? c.any) as unknown;
    if (!Array.isArray(list) || list.length === 0) return err("invalid_value", path, "all/any needs a non-empty list.", id);
    list.forEach((x, i) => checkCondition(x, `${path}.${"all" in c ? "all" : "any"}[${i}]`, id, err, depth + 1));
  } else if ("not" in c) checkCondition(c.not, `${path}.not`, id, err, depth + 1);
  else if ("schedule" in c) {
    if (!isStr(c.schedule)) err("invalid_value", `${path}.schedule`, "schedule must name a schedule.", id);
    if (c.is !== "open" && c.is !== "closed" && c.is !== "holiday") err("invalid_value", `${path}.is`, 'is must be "open", "closed" or "holiday".', id);
  } else if ("var" in c) {
    if (!isStr(c.var) || !/^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)*$/.test(c.var)) err("invalid_value", `${path}.var`, "var must be a variable name.", id);
    if (!isStr(c.op) || !OPS.has(c.op)) err("invalid_value", `${path}.op`, `op must be one of ${[...OPS].join(", ")}.`, id);
    else if (c.op === "in" && !Array.isArray(c.value)) err("invalid_value", `${path}.value`, '"in" needs a list value.', id);
    else if ((c.op === "gt" || c.op === "lt") && typeof c.value !== "number") err("invalid_value", `${path}.value`, `"${c.op}" needs a number.`, id);
    else if (c.op === "matches") {
      try {
        new RegExp(String(c.value));
      } catch {
        err("invalid_value", `${path}.value`, "Not a valid regular expression.", id);
      }
    } else if ((c.op === "eq" || c.op === "neq") && c.value === undefined) err("invalid_value", `${path}.value`, `"${c.op}" needs a value.`, id);
  } else err("invalid_value", path, "A condition is {var, op, value}, {schedule, is}, {all}, {any} or {not}.", id);
}

/** One schedule object (flow `schedules.<name>` or a shared schedule). */
export function checkSchedule(s: unknown, p: string, err: (code: string, path: string, message: string) => void) {
  if (!isObj(s)) return err("invalid_type", p, "A schedule must be an object.");
  if (!isStr(s.timezone) || !validTimezone(s.timezone)) err("invalid_value", `${p}.timezone`, "timezone must be an IANA zone such as Asia/Dubai.");
  if (!Array.isArray(s.weekly)) err("invalid_type", `${p}.weekly`, "weekly must be a list of opening windows.");
  else {
    if (s.weekly.length > 50) err("invalid_value", `${p}.weekly`, "At most 50 opening windows.");
    s.weekly.forEach((w, i) => {
      const wp = `${p}.weekly[${i}]`;
      if (!isObj(w)) return err("invalid_type", wp, "An opening window must be an object.");
      unknownFields(w, WINDOW_KEYS, wp, err);
      if (!Array.isArray(w.days) || w.days.length === 0 || !w.days.every((d) => isStr(d) && DAYS.has(d)))
        err("invalid_value", `${wp}.days`, "days must list mon..sun.");
      if (!isStr(w.open) || !TIME_RE.test(w.open)) err("invalid_value", `${wp}.open`, 'open must be "HH:MM".');
      if (!isStr(w.close) || !TIME_RE.test(w.close)) err("invalid_value", `${wp}.close`, 'close must be "HH:MM".');
      if (isStr(w.open) && isStr(w.close) && w.open >= w.close)
        err("invalid_value", wp, "close must be after open (split overnight hours into two windows).");
    });
  }
  if (s.closed_dates !== undefined && (!Array.isArray(s.closed_dates) || !s.closed_dates.every((d) => isStr(d) && DATE_RE.test(d))))
    err("invalid_value", `${p}.closed_dates`, 'closed_dates must be "YYYY-MM-DD" strings.');
  checkScheduleExtras(s, p, err);
}

/** holidays, override and ref (shared with the schedules API). */
export function checkScheduleExtras(s: Obj, p: string, err: (code: string, path: string, message: string) => void) {
  const range = (r: unknown, rp: string) => {
    if (!isObj(r) || !isStr(r.open) || !TIME_RE.test(r.open) || !isStr(r.close) || !TIME_RE.test(r.close))
      return err("invalid_value", rp, 'Hours are {"open": "HH:MM", "close": "HH:MM"}.');
    if (r.open >= r.close) err("invalid_value", rp, "close must be after open.");
  };
  if (s.holidays !== undefined) {
    if (!Array.isArray(s.holidays) || s.holidays.length > LIMITS.maxHolidays) err("invalid_value", `${p}.holidays`, `holidays must be a list of at most ${LIMITS.maxHolidays}.`);
    else
      s.holidays.forEach((h, i) => {
        const hp = `${p}.holidays[${i}]`;
        if (!isObj(h)) return err("invalid_type", hp, "A holiday must be an object.");
        unknownFields(h, HOLIDAY_KEYS, hp, err);
        if (!isStr(h.name) || !h.name.trim() || h.name.length > 120) err("invalid_value", `${hp}.name`, "A holiday needs a name (up to 120 characters).");
        if (!isStr(h.date) || !validDate(h.date)) err("invalid_value", `${hp}.date`, 'date must be a real "YYYY-MM-DD" date.');
        if (h.end_date !== undefined) {
          if (!isStr(h.end_date) || !validDate(h.end_date)) err("invalid_value", `${hp}.end_date`, 'end_date must be a real "YYYY-MM-DD" date.');
          else if (isStr(h.date) && h.recurring !== "yearly" && h.end_date < h.date) err("invalid_value", `${hp}.end_date`, "end_date cannot be before date.");
          else if (isStr(h.date) && h.recurring !== "yearly" && daysBetween(h.date, h.end_date) > 366) err("invalid_value", `${hp}.end_date`, "A holiday can last at most a year.");
        }
        if (h.recurring !== undefined && h.recurring !== "yearly") err("invalid_value", `${hp}.recurring`, 'recurring must be "yearly".');
        if (h.hours !== undefined) {
          if (!Array.isArray(h.hours) || h.hours.length > 4) err("invalid_value", `${hp}.hours`, "hours must be a list of up to 4 opening ranges.");
          else h.hours.forEach((r, j) => range(r, `${hp}.hours[${j}]`));
        }
      });
  }
  if (s.override !== undefined && s.override !== null) {
    const o = s.override;
    if (!isObj(o)) err("invalid_type", `${p}.override`, "override must be an object.");
    else {
      unknownFields(o, OVERRIDE_KEYS, `${p}.override`, err);
      if (o.mode !== "open" && o.mode !== "closed" && o.mode !== "holiday") err("invalid_value", `${p}.override.mode`, 'override.mode must be "open", "closed" or "holiday".');
      if (o.until !== undefined && (!isStr(o.until) || !Number.isFinite(Date.parse(o.until)))) err("invalid_value", `${p}.override.until`, "override.until must be an RFC 3339 time.");
      if (o.from !== undefined && (!isStr(o.from) || !Number.isFinite(Date.parse(o.from)))) err("invalid_value", `${p}.override.from`, "override.from must be an RFC 3339 time.");
      else if (isStr(o.from) && isStr(o.until) && Date.parse(o.from) >= Date.parse(o.until)) err("invalid_value", `${p}.override.from`, "override.from must be before override.until.");
      if (o.reason !== undefined && (!isStr(o.reason) || o.reason.length > 200)) err("invalid_value", `${p}.override.reason`, "override.reason must be up to 200 characters.");
    }
  }
  if (s.ref !== undefined && (!isStr(s.ref) || !UUID_RE.test(s.ref))) err("invalid_value", `${p}.ref`, "ref must be the id of a shared schedule.");
}

// Unknown fields are refused, not dropped: a typo such as "repeat" for "recurring" would
// otherwise save a holiday that silently never repeats (the flow schema is strict too).
// Holiday-pack suggestions carry "estimated"; clients drop it before saving.
// set_by/set_at are stamped on a stored override.
const WINDOW_KEYS = new Set(["days", "open", "close"]);
const HOLIDAY_KEYS = new Set(["name", "date", "end_date", "recurring", "hours"]);
const OVERRIDE_KEYS = new Set(["mode", "from", "until", "reason", "set_by", "set_at"]);

function unknownFields(o: Obj, allowed: Set<string>, p: string, err: (code: string, path: string, message: string) => void) {
  for (const k of Object.keys(o))
    if (!allowed.has(k)) err("unknown_field", `${p}.${k}`, `Unknown field "${k}". Allowed: ${[...allowed].filter((x) => x !== "set_by" && x !== "set_at").join(", ")}.`);
}

function validDate(d: string): boolean {
  if (!DATE_RE.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

const daysBetween = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
