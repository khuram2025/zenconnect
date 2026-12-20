import type { Tx } from "./db.js";

/** Appends to audit_log inside the caller's tenant transaction (RLS checks the tenant). */
export function audit(c: Tx, tenantId: string, actor: string | null, action: string, target: string, detail: Record<string, unknown> = {}) {
  return c.query(
    "INSERT INTO audit_log (tenant_id, actor_user_id, action, target, detail) VALUES ($1, $2, $3, $4, $5)",
    [tenantId, actor, action, target, JSON.stringify(detail)],
  );
}

/** Opaque cursor over a numeric id (newest first). */
export const encodeCursor = (id: string | number) => Buffer.from(String(id)).toString("base64url");
export function decodeCursor(c: unknown): string | null {
  if (typeof c !== "string" || !c) return null;
  const v = Buffer.from(c, "base64url").toString();
  return /^\d+$/.test(v) ? v : null;
}
export function limitOf(v: unknown, d = 50): number {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : d;
}
