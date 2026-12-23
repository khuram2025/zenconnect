import { useCallback, useSyncExternalStore } from "react";
import type { Me } from "./types";
import { COMPANY_SECTIONS, tenantPath } from "./session";

/**
 * Admins use the console in two views. The user view is what everyone gets: phone, team chat,
 * inbox and (for agents) the agent desktop. "Admin settings" switches to the admin view with the
 * settings menu. People without an admin role only ever have the user view.
 *
 * The choice is remembered per account in this browser, so an admin who works in the admin view
 * lands there again after the next sign-in.
 */
export type ViewMode = "user" | "admin";

const KEY = (userId: string) => `zc.view.${userId}`;
const EVENT = "zc:view-mode";

/** Admin roles that see the "Admin settings" switch. */
export function canAdmin(me: Me | null | undefined): boolean {
  const r = me?.user.roles ?? [];
  return r.includes("platform_admin") || r.includes("tenant_admin") || r.includes("supervisor") || r.includes("developer")
    || r.includes("quality") || r.includes("integration_admin") || r.includes("auditor");
}

/**
 * Platform admins belong to no company and so can't hold an extension; they start in the admin
 * view. Company admins and supervisors start in the user view, like everyone else.
 */
function defaultMode(me: Me): ViewMode {
  return me.user.roles.includes("platform_admin") && !me.user.tenant_id ? "admin" : "user";
}

export function getViewMode(me: Me): ViewMode {
  if (!canAdmin(me)) return "user";
  try {
    const v = localStorage.getItem(KEY(me.user.id));
    if (v === "user" || v === "admin") return v;
  } catch {
    /* storage blocked: use the default */
  }
  return defaultMode(me);
}

export function setViewMode(me: Me, mode: ViewMode) {
  try {
    localStorage.setItem(KEY(me.user.id), mode);
  } catch {
    /* storage blocked: the switch still works for this page */
  }
  window.dispatchEvent(new CustomEvent(EVENT));
}

export function useViewMode(me: Me): [ViewMode, (m: ViewMode) => void] {
  const mode = useSyncExternalStore(
    (cb) => {
      window.addEventListener(EVENT, cb);
      window.addEventListener("storage", cb);
      return () => {
        window.removeEventListener(EVENT, cb);
        window.removeEventListener("storage", cb);
      };
    },
    () => getViewMode(me),
  );
  const set = useCallback((m: ViewMode) => setViewMode(me, m), [me]);
  return [mode, set];
}

/** Users with an extension start at Home. Supervisors open Live floor. Agents without an extension need the setup guidance on the agent desktop. */
export function userHome(me: Me, tid: string): string {
  const { roles, extension } = me.user;
  const page = roles.includes("supervisor") ? "wallboard"
    : !roles.some(r => ["tenant_admin","agent","developer"].includes(r)) && roles.includes("quality") ? "quality"
    : !roles.some(r => ["tenant_admin","agent","developer"].includes(r)) && roles.includes("auditor") ? "audit/security"
    : !roles.some(r => ["tenant_admin","agent","developer"].includes(r)) && roles.includes("integration_admin") ? "integrations"
    : extension ? "phone?tab=home"
    : roles.includes("agent") ? "agent" : "phone";
  return tenantPath(me.tenants.find((t) => t.id === tid) ?? tid, page);
}

/** Top-level console paths that are not a company. */
const NOT_COMPANY = new Set(["account", "login", "platform", "setup"]);

/** Sections of a company that belong to the user view; every other one is an admin page. */
const USER_SECTIONS = new Set(["agent", "phone", "team", "inbox", "meet", "analytics", "intelligence", "wallboard", "live-team", "quality", "reports", "campaigns", "calls", "ai-agents", "integrations"]);

// Workforce management: the plan for supervisors, an agent's own week.
for (const s of ["workforce", "schedule"]) USER_SECTIONS.add(s);

/** True for a page that only makes sense in the admin view (so opening one switches to it). */
export function isAdminPath(path: string): boolean {
  if (path.startsWith("/platform/")) return true;
  let segs = path.split(/[?#]/)[0]!.split("/").filter(Boolean);
  if (segs[0] === "t") segs = segs.slice(1);
  if (!segs.length) return false;
  // Appliance: /<section>/... with no company in the URL.
  if (segs.length === 1 && ["recording","dial-codes"].includes(segs[0]!)) return true;
  if ((COMPANY_SECTIONS as readonly string[]).includes(segs[0]!)) return !USER_SECTIONS.has(segs[0]!);
  // /<company short name>/<section>/..., or an old /t/<company id>/<section>/... link.
  return segs.length > 1 && !NOT_COMPANY.has(segs[0]!) && !USER_SECTIONS.has(segs[1]!);
}
