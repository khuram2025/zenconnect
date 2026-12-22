import { clamp, type SrcMenu } from "./model.js";

/** Builds the IVR (zenconnect.ivr/v1, services/ivr-studio) for one old menu tree. */

/** A destination after the preview gave every item its number here. `null` in a menu means "left out". */
export type Resolved =
  | { kind: "extension" | "voicemail" | "queue" | "group" | "ivr" | "external"; number: string; label: string }
  | { kind: "node"; menu: string; label: string }
  | { kind: "hangup" }
  | { kind: "repeat" };

export type Lang = "en" | "ar";

const W: Record<string, Record<Lang, string>> = {
  welcome: { en: "Welcome.", ar: "أهلاً بكم." },
  option: { en: "For {label}, press {key}.", ar: "{label}، اضغط {key}." },
  message: { en: "To leave a message, press {key}.", ar: "لترك رسالة، اضغط {key}." },
  direct: { en: "If you know the extension, you can dial it now.", ar: "إذا كنت تعرف رقم التحويلة، يمكنك طلبه الآن." },
  again: { en: "To hear this again, press {key}.", ar: "لسماع هذه الخيارات مرة أخرى، اضغط {key}." },
  retry: { en: "Sorry, that is not a valid choice.", ar: "عذراً، هذا الاختيار غير صحيح." },
  nobody: { en: "Sorry, nobody is available to take your call. Goodbye.", ar: "عذراً، لا يوجد أحد متاح للرد على مكالمتك. مع السلامة." },
};
/** Text goes to speech as it is, and {{x}} would be read as a variable. */
const plain = (s: string) => s.replace(/[{}]/g, " ").replace(/\s+/g, " ").trim();
const say = (id: string, lang: Lang, v: Record<string, string> = {}) => W[id]![lang].replace(/\{(\w+)\}/g, (_, k: string) => plain(v[k] ?? ""));

export interface MenuPlan {
  menu: SrcMenu;
  options: Array<{ digit: string; label: string; dest: Resolved }>;
  no_input: Resolved;
  invalid: Resolved | null;
}

export function spokenMenu(p: MenuPlan, lang: Lang): string {
  if (p.menu.text) return plain(p.menu.text);
  const parts = [say("welcome", lang)];
  if (p.menu.direct_dial) parts.push(say("direct", lang));
  for (const o of p.options) {
    if (o.dest.kind === "hangup") continue;
    parts.push(o.dest.kind === "repeat" ? say("again", lang, { key: o.digit }) : o.dest.kind === "voicemail" ? say("message", lang, { key: o.digit }) : say("option", lang, { label: o.label, key: o.digit }));
  }
  return parts.join(" ");
}

export function compileFlow(name: string, plans: MenuPlan[], lang: Lang, emergency: string[], maxExtension: number): Record<string, unknown> {
  const start = Math.max(0, plans.findIndex((p) => p.menu.main));
  const idOf = (menu: string) => { const i = plans.findIndex((p) => p.menu.key === menu); return i < 0 ? "bye" : `menu_${i + 1}`; };
  const nodes: Array<Record<string, unknown>> = [{ id: "answer", type: "answer", next: `menu_${start + 1}` }];
  const add = (id: string, d: Resolved, self: string): string => {
    switch (d.kind) {
      case "hangup": return "bye";
      case "repeat": return self;
      case "node": return idOf(d.menu);
      case "extension": nodes.push({ id, type: "route", label: d.label, target: { kind: "extension", extension: d.number }, timeout_s: 30, on_failure: "nobody" }); return id;
      case "voicemail": nodes.push({ id, type: "route", label: d.label, target: { kind: "voicemail", extension: d.number }, timeout_s: 30, on_failure: "nobody" }); return id;
      // The queue's own "no answer" destination and longest wait were moved with the queue.
      case "queue": nodes.push({ id, type: "route", label: d.label, target: { kind: "queue", queue: d.number }, timeout_s: 3600, use_queue_overflow: true, on_failure: "nobody" }); return id;
      default: nodes.push({ id, type: "transfer", label: d.label, to: d.number, timeout_s: 60, on_failure: "nobody" }); return id;
    }
  };
  const KEY: Record<string, string> = { "*": "star", "#": "hash" };
  plans.forEach((p, i) => {
    const id = `menu_${i + 1}`;
    const node: Record<string, unknown> = {
      id, type: "collect_dtmf", mode: "menu", label: p.menu.name, prompt: { say: { [lang]: spokenMenu(p, lang) } },
      invalid_prompt: { say: { [lang]: say("retry", lang) } },
      min_digits: 1, max_digits: p.menu.direct_dial ? clamp(maxExtension, 3, 6) : 1,
      timeout_ms: clamp((p.menu.timeout_seconds ?? 10) * 1000, 1000, 60_000),
      max_attempts: 3, max_no_input: clamp(p.menu.attempts ?? 1, 1, 3),
    };
    nodes.push(node);
    const options: Record<string, { next: string }> = {};
    for (const o of p.options) options[o.digit] = { next: add(`${id}_key_${KEY[o.digit] ?? o.digit}`, o.dest, id) };
    if (Object.keys(options).length) node.options = options;
    if (p.menu.direct_dial) node.direct_dial = { timeout_s: 30, on_failure: "nobody" };
    const silent = add(`${id}_silent`, p.no_input, id);
    // Silence that repeats the menu forever would keep an empty line open: end the call after the attempts.
    node.on_no_input = p.no_input.kind === "repeat" ? "bye" : silent;
    if (p.no_input.kind === "repeat") node.max_no_input = 3;
    const wrong = p.invalid && p.invalid.kind !== "repeat" ? add(`${id}_wrong`, p.invalid, id) : silent;
    node.on_invalid = node.on_failure = wrong === id ? "bye" : wrong;
  });
  nodes.push({ id: "nobody", type: "play", prompt: { say: { [lang]: say("nobody", lang) } }, next: "bye" }, { id: "bye", type: "hangup" });
  return {
    schema_version: "zenconnect.ivr/v1", name, languages: [lang], default_language: lang, start: "answer",
    emergency: { pack: "default", numbers: emergency, destination: emergency[0] ?? "112" }, nodes,
    meta: { generated_by: "switchover" },
  };
}
