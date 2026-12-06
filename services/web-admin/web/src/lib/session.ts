import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router-dom";
import { api, ApiError } from "./api";
import type { Me, Role } from "./types";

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
  if (isPlatform(me)) return new Set<Role>(["platform_admin", "tenant_admin", "supervisor", "agent", "developer"]);
  return new Set(me.user.roles);
}

export function useTenantId() {
  return useParams().tid!;
}

/** Where a user lands after sign-in. */
export function homePath(me: Me): string {
  const t = me.tenants[0];
  if (isPlatform(me)) return t ? `/t/${t.id}/overview` : "/platform/tenants";
  if (!t) return "/account";
  const r = me.user.roles;
  if (r.includes("tenant_admin")) return `/t/${t.id}/overview`;
  if (r.includes("supervisor")) return `/t/${t.id}/wallboard`;
  if (r.includes("agent")) return `/t/${t.id}/agent`;
  return `/t/${t.id}/overview`;
}
