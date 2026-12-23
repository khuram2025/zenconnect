import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router-dom";
import { api, ApiError } from "./api";
import type { Me, Role } from "./types";
import { getViewMode, userHome } from "./view";
import { setCompanyZone } from "./zone";

export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      // 204 when nobody is signed in; /auth/session never answers 401, so no console noise.
      try {
        return (await api<Me | undefined>("/auth/session")) ?? null;
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
}

export function useSignOut() {
  const qc = useQueryClient();
  return async () => {
    await api("/auth/logout", { method: "POST", body: {} }).catch(() => {});
    qc.clear();
    window.location.assign("/login");
  };
}

export const isPlatform = (me: Me | null | undefined) => !!me?.user.roles.includes("platform_admin");

/** Roles the user effectively has in a tenant (platform admins hold all tenant roles). */
export function rolesIn(me: Me | null | undefined): Set<Role> {
  if (!me) return new Set();
  if (isPlatform(me)) return new Set<Role>(["platform_admin", "tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor"]);
  return new Set(me.user.roles);
}

/**
 * Console URLs name the company by its short name (slug): /acme/overview, not /t/<uuid>/overview.
 * Short names that would clash with the console's own top-level paths are refused when a company
 * is created (server/src/routes/platform.ts keeps the same list).
 */
export const RESERVED_SLUGS = new Set([
  "account", "admin", "api", "app", "assets", "auth", "favicon", "healthz", "help", "login", "logout",
  "platform", "readyz", "settings", "setup", "static", "svc", "t", "design-system", "status", "connect-ai-tool",
]);

/**
 * The pages of a company. On an appliance they sit at the top level (/phone, /ai), so a company may
 * not take one of these short names either (server/src/routes/platform.ts keeps the same list).
 */
export const COMPANY_SECTIONS = [
  "overview", "assistant", "extensions", "lines", "email", "users", "queues", "ivr", "receptionist", "hours", "integrations", "ai",
  "workforce", "schedule",
  "phones", "calls", "audit", "wallboard", "reports", "inbox", "campaigns", "channels", "agent", "team", "phone",
  "call-rules", "departments", "analytics", "quality", "intelligence", "meet", "live-team", "recording", "dial-codes", "ai-agents", "system",
] as const;
for (const s of COMPANY_SECTIONS) RESERVED_SLUGS.add(s);

/** True when this install serves one company and its pages have no company in the URL. */
export const isAppliance = (me: Me | null | undefined) => me?.site?.deployment === "appliance";

type TenantRef = Me["tenants"][number];
const byId = new Map<string, TenantRef>();
/** Appliance: the one company, whose pages need no company in the URL. */
let siteCompany: string | null = null;

/** Keeps the id-to-short-name map in step with the signed-in user's companies. */
export function rememberTenants(me: Me | null | undefined) {
  byId.clear();
  for (const t of me?.tenants ?? []) byId.set(t.id, t);
  siteCompany = isAppliance(me) ? me!.site!.company_id : null;
  // One company: its time zone counts everywhere. With several, each company's pages set it (App.tsx CompanyGate).
  const only = siteCompany ? byId.get(siteCompany) : me?.tenants.length === 1 ? me.tenants[0] : undefined;
  if (only || !me || !me.tenants.length) setCompanyZone(only?.time_zone);
}

// Unknown ids keep the old /t/<id>/ form, which redirects once the company is known.
const segmentFor = (t: Pick<TenantRef, "id" | "slug">) => (t.slug ? t.slug : `t/${t.id}`);

/**
 * The console path of a page in a company: tenantPath(tid, "users?new=1") gives "/users?new=1" on an
 * appliance (one company) and "/acme/users?new=1" on a multi-company install.
 */
export function tenantPath(tenant: string | Pick<TenantRef, "id" | "slug">, rest = ""): string {
  const t = typeof tenant === "string" ? byId.get(tenant) ?? { id: tenant, slug: "" } : tenant;
  const tail = rest.replace(/^\/+/, "");
  if (siteCompany && t.id === siteCompany) return `/${tail}`;
  return `/${segmentFor(t)}${tail ? `/${tail}` : ""}`;
}

/** Finds a company of the signed-in user by short name or (old links) id. */
export function findTenant(me: Me | null | undefined, key: string | undefined): TenantRef | undefined {
  if (!me || !key) return undefined;
  const k = key.toLowerCase();
  return me.tenants.find((t) => t.slug === k) ?? me.tenants.find((t) => t.id === k);
}

/** The company id of the page being shown (/:company/... or the old /t/:tid/...). */
export function useTenantIdOptional(): string | undefined {
  const { company, tid } = useParams();
  const { data: me } = useMe();
  if (!company && !tid) return isAppliance(me) ? me?.site?.company_id ?? undefined : undefined;
  return findTenant(me, company ?? tid)?.id;
}

export function useTenantId() {
  return useTenantIdOptional()!;
}

/** Where a user lands after sign-in: the user view (phone) unless an admin last chose "Admin settings". */
export function homePath(me: Me): string {
  if (me.site?.setup_needed && isPlatform(me)) return "/setup";
  const t = me.tenants.find((x) => x.id === (me.site?.company_id ?? me.user.tenant_id)) ?? me.tenants.find((x) => x.id === me.user.tenant_id) ?? me.tenants[0];
  if (isPlatform(me) && getViewMode(me) === "admin") return t ? tenantPath(t, "overview") : isAppliance(me) ? "/account" : "/platform/tenants";
  if (!t) return isPlatform(me) && !isAppliance(me) ? "/platform/tenants" : "/account";
  return tenantHome(me, t.id);
}

/** The first page in a company, for the view the user is in. */
export function tenantHome(me: Me, tid: string): string {
  if (getViewMode(me) === "user") return userHome(me, tid);
  const r = rolesIn(me);
  const t = me.tenants.find((x) => x.id === tid) ?? tid;
  if (r.has("tenant_admin") || r.has("developer")) return tenantPath(t, "overview");
  if (r.has("supervisor")) return tenantPath(t, "wallboard");
  if (r.has("quality")) return tenantPath(t, "quality");
  if (r.has("integration_admin")) return tenantPath(t, "integrations");
  if (r.has("auditor")) return tenantPath(t, "audit/security");
  return userHome(me, tid);
}
