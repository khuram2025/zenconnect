import type { Flow, FlowNode } from "../src/flow/types.js";

/** A small valid bilingual menu flow used across tests. */
export function menuFlow(overrides: Partial<Flow> = {}): Flow {
  const nodes: FlowNode[] = [
    { id: "answer", type: "answer", next: "hours" },
    {
      id: "hours",
      type: "condition",
      branches: [{ when: { schedule: "office", is: "open" }, next: "menu" }],
      else: "closed",
    },
    { id: "closed", type: "play", prompt: { say: { en: "We are closed.", ar: "نحن مغلقون." } }, next: "bye" },
    {
      id: "menu",
      type: "collect_dtmf",
      mode: "menu",
      prompt: { say: { en: "Press 1 for sales, 2 for support.", ar: "اضغط 1 للمبيعات، 2 للدعم." } },
      min_digits: 1,
      max_digits: 1,
      timeout_ms: 5000,
      max_attempts: 2,
      on_failure: "operator",
      options: { "1": { next: "sales" }, "2": { next: "support" } },
    },
    { id: "sales", type: "route", target: { kind: "queue", queue: "sales" }, timeout_s: 120, on_failure: "busy" },
    { id: "support", type: "route", target: { kind: "queue", queue: "support" }, timeout_s: 120, on_failure: "busy" },
    { id: "operator", type: "route", target: { kind: "extension", extension: "1000" }, timeout_s: 60, on_failure: "busy" },
    { id: "busy", type: "play", prompt: { say: { en: "Everyone is busy.", ar: "الجميع مشغول." } }, next: "bye" },
    { id: "bye", type: "hangup" },
  ];
  return {
    schema_version: "zenconnect.ivr/v1",
    name: "Test menu",
    languages: ["en", "ar"],
    default_language: "en",
    start: "answer",
    emergency: { pack: "default", numbers: ["112", "911"], destination: "112" },
    schedules: { office: { timezone: "Asia/Dubai", weekly: [{ days: ["sun", "mon", "tue", "wed", "thu"], open: "08:00", close: "17:00" }] } },
    nodes,
    ...overrides,
  };
}

export const clone = <T>(v: T): T => structuredClone(v);

export function node<T extends FlowNode = FlowNode>(f: Flow, id: string): T {
  const n = f.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`no node ${id}`);
  return n as T;
}

/** 2026-12-07 is a Monday; 10:00 and 22:00 in Dubai (UTC+4). */
export const OPEN = "2026-12-07T06:00:00Z";
export const CLOSED = "2026-12-07T18:00:00Z";
