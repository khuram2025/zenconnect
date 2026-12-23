import type { Tx } from "./db.js";

/** The zone when it is one this server knows, else null. */
export function validZone(z: unknown): string | null {
  if (typeof z !== "string" || !z || z.length > 64) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return z;
  } catch {
    return null;
  }
}

/**
 * The company's own time zone (migration 148): the reports time zone when one was chosen, else the zone of its
 * business hours, else null. Every day boundary, hour bucket and time label uses it; without one, screens use the
 * viewer's zone and jobs without a viewer use UTC.
 */
export async function companyZone(c: Tx, tid: string): Promise<string | null> {
  return validZone((await c.query<{ tz: string | null }>("SELECT rpt_company_zone($1) AS tz", [tid])).rows[0]?.tz);
}
