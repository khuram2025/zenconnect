import type { FastifyRequest } from "fastify";
import type { Db } from "../lib/db.js";
import { isUuid } from "../lib/db.js";
import { forbidden, notFound, unauthorized } from "../lib/problem.js";

export const ROLES = ["platform_admin", "tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor"] as const;
export type Role = (typeof ROLES)[number];
export const TENANT_ROLES: Role[] = ["tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor"];

/** Who reviews calls (migration 116): quality reviews, coaching, team call history, recordings. */
export const REVIEWERS: Role[] = ["tenant_admin", "supervisor", "quality"];
/** Who may read (never change) security, access and audit settings (migration 116). */
export const SECURITY_READERS: Role[] = ["tenant_admin", "auditor"];

export interface Principal {
  id: string;
  tenant_id: string | null;
  email: string;
  display_name: string;
  roles: Role[];
  sip_subscriber_id: string | null;
}

export const isPlatformAdmin = (p: Principal) => p.tenant_id === null && p.roles.includes("platform_admin");

export function requireUser(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}

export function requirePlatformAdmin(req: FastifyRequest): Principal {
  const p = requireUser(req);
  if (!isPlatformAdmin(p)) throw forbidden("Platform admin only");
  return p;
}

/**
 * Checks that the caller may act in tenant `tid` with one of `allowed` roles.
 * Platform admins may act in any existing tenant with every tenant role.
 * Returns the roles the caller effectively holds in that tenant.
 */
export async function requireTenant(
  req: FastifyRequest,
  db: Db,
  tid: string,
  allowed: Role[],
): Promise<{ principal: Principal; roles: Role[] }> {
  const p = requireUser(req);
  if (!isUuid(tid)) throw notFound("Tenant");
  if (isPlatformAdmin(p)) {
    const r = await db.platform((c) => c.query("SELECT 1 FROM platform_get_tenant($1, $2)", [p.id, tid]));
    if (r.rowCount === 0) throw notFound("Tenant");
    return { principal: p, roles: TENANT_ROLES };
  }
  if (p.tenant_id !== tid) throw notFound("Tenant");
  if (!p.roles.some((r) => allowed.includes(r))) throw forbidden();
  return { principal: p, roles: p.roles };
}
