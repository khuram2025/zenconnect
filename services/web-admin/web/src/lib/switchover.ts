/** Moving over from 3CX or Genesys (server/src/routes/switchover.ts). */
export type Kind = "person" | "queue" | "group" | "menu";
export type Action = "create" | "exists" | "skip" | "blocked";
export interface MoveItem {
  id: string; kind: Kind; name: string; old_number: string; number: string; action: Action; can_renumber: boolean;
  problem?: string; warnings: string[]; details: string[];
}
export interface MovePreview { items: MoveItem[]; notes: string[]; counts: Record<Kind, Record<Action, number>>; numbers: string[]; revision: string }
export interface MoveResult { id: string; kind: Kind; name: string; number: string; ok: boolean; detail?: string }
export interface MoveStep { id: string; title: string; detail: string; to?: string; done: boolean }
export interface FirstPassword { name: string; email: string; extension: string; initial_password: string }
export interface Move {
  id: string; vendor: "3cx" | "genesys"; status: "ready" | "applying" | "partial" | "done"; language: "en" | "ar";
  files: Array<{ name: string; format: string; label: string }>; created_at: string; applied_at: string | null;
  preview: MovePreview | null; results: MoveResult[]; checklist: MoveStep[]; passwords?: FirstPassword[];
}
export interface MoveSummary { id: string; vendor: Move["vendor"]; status: Move["status"]; files: Move["files"]; created_at: string; applied_at: string | null; results: number }
export interface MoveFormat { id: string; vendor: Move["vendor"]; label: string; how: string; checked: string }

export const VENDOR = { "3cx": "3CX", genesys: "Genesys Cloud" } as const;
export const KINDS: Array<{ kind: Kind; one: string; many: string }> = [
  { kind: "person", one: "person", many: "People" },
  { kind: "queue", one: "queue", many: "Queues" },
  { kind: "group", one: "ring group", many: "Ring groups" },
  { kind: "menu", one: "phone menu", many: "Phone menus" },
];

const cell = (v: string) => { const t = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v; return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
/** First passwords as a spreadsheet, made in the browser: the server never writes them down. */
export const passwordCsv = (rows: FirstPassword[]) =>
  ["name,email,extension,first_password", ...rows.map((r) => [r.name, r.email, r.extension, r.initial_password].map(cell).join(","))].join("\r\n") + "\r\n";
