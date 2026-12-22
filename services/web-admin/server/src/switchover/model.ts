/**
 * Moving a company over from another phone system (improvement plan phase 6, ADR 0036).
 *
 * Each vendor's export files are read into one neutral shape, `Source`. Nothing below this line knows
 * which vendor a queue came from. Secrets in the files (SIP, web and voicemail passwords) are never
 * copied into `Source`, so they can't reach the database, the log or the screen.
 */
export type Vendor = "3cx" | "genesys";

/** Where a key press, a timeout or an unanswered call goes. `key` points at another item of the same kind. */
export type Dest =
  | { to: "person" | "voicemail" | "queue" | "group" | "menu"; key: string }
  | { to: "external"; number: string }
  | { to: "hangup" }
  | { to: "repeat" }
  | { to: "unsupported"; what: string };

export type Strategy = "longest_idle" | "fewest_answered" | "most_skilled" | "round_robin" | "hunt" | "ring_all";

export interface SrcPerson {
  key: string;
  /** Extension on the old system; empty when it has none. */
  number: string;
  name: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  mobile?: string;
  enabled: boolean;
  record_calls?: boolean;
  voicemail_email?: "off" | "notify" | "attach" | "attach_delete";
  warnings: string[];
}

export interface SrcQueue {
  key: string;
  number: string;
  name: string;
  strategy: Strategy;
  /** Keys of people, in ring order. */
  members: string[];
  supervisors: string[];
  ring_seconds?: number;
  max_wait_seconds?: number;
  max_waiting?: number;
  sla_seconds?: number;
  sla_goal_pct?: number;
  wrap_up_seconds?: number;
  recording?: "policy" | "off" | "opt_out";
  no_answer?: Dest;
  warnings: string[];
}

export interface SrcGroup {
  key: string;
  number: string;
  name: string;
  strategy: "ring_all" | "hunt";
  members: string[];
  ring_seconds?: number;
  no_answer?: Dest;
  warnings: string[];
}

export interface SrcMenu {
  key: string;
  /** Menus with the same flow become one IVR; only its main menu gets a number. */
  flow: string;
  flow_name: string;
  main: boolean;
  number: string;
  name: string;
  /** Words read to the caller, when the export has them. Otherwise the options are read out. */
  text?: string;
  /** Recording on the old system: not part of the export, so it has to be uploaded again. */
  recording?: string;
  options: Array<{ digit: string; label: string; dest: Dest }>;
  timeout_seconds?: number;
  attempts?: number;
  no_input?: Dest;
  invalid?: Dest;
  direct_dial: boolean;
  warnings: string[];
}

export interface Source {
  vendor: Vendor;
  people: SrcPerson[];
  queues: SrcQueue[];
  groups: SrcGroup[];
  menus: SrcMenu[];
  /** Outside numbers that pointed at the old system, for the checklist. */
  numbers: string[];
  /** Things in the files that were read but can't be moved, in plain words. */
  notes: string[];
}

export interface InputFile {
  name: string;
  content: string;
}

/** What a file turned out to be. */
export interface FileInfo {
  name: string;
  format: string;
  label: string;
}

/** How far a format has been checked. No real export was available to test with. */
export const FORMATS: Array<{ id: string; vendor: Vendor; label: string; how: string; checked: string }> = [
  {
    id: "3cx_users_csv", vendor: "3cx", label: "3CX users (CSV)",
    how: "In 3CX: Users > Export.",
    checked: "Column names come from posts on 3CX's community site, not from a file 3CX documents. Not yet tried with a real export.",
  },
  {
    id: "3cx_api_json", vendor: "3cx", label: "3CX users, queues, ring groups and digital receptionists (JSON)",
    how: "Saved answers of 3CX's configuration API: Users, Queues (with Agents and Managers), RingGroups (with Members) and Receptionists (with Forwards).",
    checked: "Field names match 3CX's published API description for version 20. Not yet tried with a real export.",
  },
  {
    id: "genesys_tf_json", vendor: "genesys", label: "Genesys Cloud configuration export (genesyscloud.tf.json)",
    how: "Genesys CX as Code: the genesyscloud_tf_export resource with export_format set to json.",
    checked: "Field names match the published documentation of the Genesys Cloud provider. Not yet tried with a real export.",
  },
  {
    id: "genesys_people_csv", vendor: "genesys", label: "Genesys Cloud people (CSV)",
    how: "The people import template: name, email, extension, queues.",
    checked: "Matches the column list Genesys publishes for importing people. Not yet tried with a real file.",
  },
  {
    id: "genesys_flow_yaml", vendor: "genesys", label: "Genesys Architect call flow (YAML)",
    how: "Architect: export an inbound call flow as YAML, or use the Archy tool.",
    checked: "Built from published sample flows. Menus and transfers are read; logic, data actions and bots are listed but not moved. Not yet tried with a real export.",
  },
];

export const emptySource = (vendor: Vendor): Source => ({ vendor, people: [], queues: [], groups: [], menus: [], numbers: [], notes: [] });

/** A file that can't be read. The message goes straight to the administrator. */
export class FileError extends Error {}

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));
export const text = (v: unknown, max = 120): string =>
  // Control characters have no place in a name and would break the phone system's files.
  (typeof v === "string" || typeof v === "number" ? String(v) : "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
export const cleanEmail = (v: unknown): string | undefined => {
  const e = text(v, 254).toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : undefined;
};

/** E-mail, phone and yes/no cells as spreadsheets write them. */
export const yes = (v: unknown): boolean | undefined => {
  if (typeof v === "boolean") return v;
  const s = text(v).toLowerCase();
  return ["1", "true", "yes", "on", "enabled"].includes(s) ? true : ["0", "false", "no", "off", "disabled"].includes(s) ? false : undefined;
};
