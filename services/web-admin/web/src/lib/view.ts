import { useCallback, useSyncExternalStore } from "react";
import type { Me } from "./types";

/**
 * Admins use the console in two views. The user view is what everyone gets: phone, team chat,
 * inbox and (for agents) the agent desktop. "Admin settings" switches to the admin view with the
 * full administration menu. People without an admin role only ever have the user view.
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
  return r.includes("platform_admin") || r.includes("tenant_admin") || r.includes("supervisor") || r.includes("developer");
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

/** The first page of the user view in a company: the agent desktop for agents, else the phone. */
export function userHome(me: Me, tid: string): string {
  return me.user.roles.includes("agent") ? `/t/${tid}/agent` : `/t/${tid}/phone`;
}

/** Sections of a company that belong to the user view; every other one is an admin page. */
const USER_SECTIONS = new Set(["agent", "phone", "team", "inbox"]);

/** True for a page that only makes sense in the admin view (so opening one switches to it). */
export function isAdminPath(path: string): boolean {
  if (path.startsWith("/platform/")) return true;
  const m = path.match(/^\/t\/[^/]+\/([^/]+)/);
  return !!m && !USER_SECTIONS.has(m[1]!);
}
