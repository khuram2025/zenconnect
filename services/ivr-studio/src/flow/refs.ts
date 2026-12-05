// Shared schedules (ivr_schedules): a flow schedule with `ref` takes its hours,
// holidays and override from the tenant's shared schedule. These helpers
// inline them, the same way ivr_published_flow() does in SQL (migration 018).

import type { ScheduleRecord } from "../store/types.js";
import type { Flow, Schedule } from "./types.js";

/** A shared schedule as a flow schedule object. */
export function scheduleDoc(r: ScheduleRecord): Schedule {
  const doc: Schedule = { timezone: r.timezone, weekly: r.weekly, holidays: r.holidays, ref: r.id, ref_name: r.name };
  if (r.override) {
    const { set_by: _b, set_at: _a, ...o } = r.override;
    doc.override = o;
  }
  return doc;
}

/** Ids of shared schedules the flow refers to. */
export function scheduleRefs(flow: unknown): string[] {
  const s = (flow as Flow | null)?.schedules;
  if (!s || typeof s !== "object") return [];
  const out = new Set<string>();
  for (const v of Object.values(s)) if (v && typeof v === "object" && typeof v.ref === "string") out.add(v.ref);
  return [...out];
}

/**
 * A copy of the flow with every `ref` schedule replaced by the shared
 * schedule's current contents. `missing` lists schedule names whose ref
 * points at nothing (they keep their snapshot).
 */
export function inlineSchedules<T>(flow: T, lookup: (id: string) => ScheduleRecord | undefined): { flow: T; missing: string[] } {
  const f = flow as unknown as Flow;
  if (!f || typeof f !== "object" || !f.schedules || typeof f.schedules !== "object") return { flow, missing: [] };
  const schedules: Record<string, Schedule> = {};
  const missing: string[] = [];
  for (const [name, s] of Object.entries(f.schedules)) {
    if (s && typeof s === "object" && typeof s.ref === "string") {
      const r = lookup(s.ref);
      if (r) schedules[name] = scheduleDoc(r);
      else {
        schedules[name] = s;
        missing.push(name);
      }
    } else schedules[name] = s;
  }
  return { flow: { ...f, schedules } as unknown as T, missing };
}
