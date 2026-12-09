import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canAdmin, getViewMode, isAdminPath, setViewMode } from "../../web/src/lib/view";
import { homePath, rememberTenants } from "../../web/src/lib/session";
import type { Me, Role } from "../../web/src/lib/types";

const T = "069999e6-9cc3-43fd-8597-1f49ed3d4713";
const me = (roles: Role[], tenant: string | null = T): Me => ({
  user: { id: `u-${roles.join("-")}-${tenant}`, tenant_id: tenant, email: "a@b.c", display_name: "A", roles, sip_subscriber_id: null, extension: null },
  tenants: [{ id: T, slug: "acme", name: "Acme", sip_domain: null }],
});

describe("user view and admin settings (web/src/lib/view.ts)", () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    g.localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    g.window = { dispatchEvent: () => true };
    g.CustomEvent = class { constructor(public type: string) {} };
  });
  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    delete g.localStorage;
    delete g.window;
    delete g.CustomEvent;
  });

  it("company admins land on the phone, and on the admin overview once they chose Admin settings", () => {
    const admin = me(["tenant_admin"]);
    expect(canAdmin(admin)).toBe(true);
    expect(getViewMode(admin)).toBe("user");
    expect(homePath(admin)).toBe("/acme/phone");
    setViewMode(admin, "admin");
    expect(homePath(admin)).toBe("/acme/overview");
  });

  it("agents only ever have the user view and land on the agent desktop", () => {
    const agent = me(["agent"]);
    expect(canAdmin(agent)).toBe(false);
    setViewMode(agent, "admin");
    expect(getViewMode(agent)).toBe("user");
    expect(homePath(agent)).toBe("/acme/agent");
  });

  it("platform admins (no company, so no extension) start in the admin view", () => {
    expect(getViewMode(me(["platform_admin"], null))).toBe("admin");
    expect(homePath(me(["platform_admin"], null))).toBe("/acme/overview");
  });

  it("knows which pages belong to the admin view", () => {
    expect(isAdminPath("/acme/overview")).toBe(true);
    expect(isAdminPath("/acme/extensions")).toBe(true);
    expect(isAdminPath("/platform/tenants")).toBe(true);
    expect(isAdminPath("/acme/phone")).toBe(false);
    expect(isAdminPath("/acme/team/sara-khan")).toBe(false);
    expect(isAdminPath("/account")).toBe(false);
    expect(isAdminPath("/login")).toBe(false);
    // Old /t/<company id>/... links, before they redirect.
    expect(isAdminPath(`/t/${T}/overview`)).toBe(true);
    expect(isAdminPath(`/t/${T}/phone`)).toBe(false);
  });

  it("knows admin pages on an appliance, where pages have no company in the URL", () => {
    expect(isAdminPath("/overview")).toBe(true);
    expect(isAdminPath("/ai")).toBe(true);
    expect(isAdminPath("/users?new=1")).toBe(true);
    expect(isAdminPath("/phone")).toBe(false);
    expect(isAdminPath("/team/sara-khan")).toBe(false);
    expect(isAdminPath("/agent")).toBe(false);
    expect(isAdminPath("/setup")).toBe(false);
    expect(isAdminPath("/")).toBe(false);
  });

  it("on an appliance, people land on /phone and the system admin goes to setup first", () => {
    const site = { deployment: "appliance" as const, company_id: T, setup_needed: false };
    const admin = { ...me(["tenant_admin"]), site };
    rememberTenants(admin);
    try {
      expect(homePath(admin)).toBe("/phone");
      setViewMode(admin, "admin");
      expect(homePath(admin)).toBe("/overview");
      const sys = { ...me(["platform_admin"], null), site };
      expect(homePath(sys)).toBe("/overview");
      const fresh = { ...me(["platform_admin"], null), tenants: [], site: { ...site, company_id: null, setup_needed: true } };
      expect(homePath(fresh)).toBe("/setup");
    } finally {
      rememberTenants(null);
    }
  });
});

describe("role-aware navigation (web/src/layout/nav.ts)", () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    const g = globalThis as Record<string, unknown>;
    g.localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    g.window = { dispatchEvent: () => true };
    g.CustomEvent = class { constructor(public type: string) {} };
    rememberTenants(me(["agent"]));
  });
  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    delete g.localStorage;
    delete g.window;
    delete g.CustomEvent;
  });

  const groups = (items: Array<{ group: string }>) => [...new Set(items.map((i) => i.group))];

  it("lists supervision pages in the everyday view for supervisors, never for agents", async () => {
    const { navFor, sidebarFor } = await import("../../web/src/layout/nav");
    const agent = sidebarFor(navFor(me(["agent"]), T), "user");
    expect(groups(agent)).toEqual(["Workspace", "Insights"]);
    expect(agent.map((n) => n.label)).not.toContain("Supervisor dashboard");
    const sup = sidebarFor(navFor(me(["supervisor"]), T), "user");
    expect(groups(sup)).toEqual(["Workspace", "Supervise", "Insights"]);
    expect(sup.find((n) => n.label === "Supervisor dashboard")?.to).toBe("/acme/supervisor");
    // Admin view adds the admin groups; tenant-admin-only pages stay hidden from supervisors.
    const supAdmin = navFor(me(["supervisor"]), T).map((n) => n.label);
    expect(supAdmin).toContain("Queues");
    expect(supAdmin).not.toContain("Audit log");
    expect(supAdmin).not.toContain("AI models and keys");
    const admin = groups(sidebarFor(navFor(me(["tenant_admin"]), T), "admin"));
    expect(admin).toEqual(["Workspace", "Supervise", "Insights", "Organization", "Phone system", "Contact center", "Apps and AI", "Platform"].filter((g) => g !== "Platform"));
  });

  it("keeps the view rules and the menu in step, and supervision pages don't flip into the admin view", async () => {
    const { USER_VIEW_SECTIONS } = await import("../../web/src/layout/nav");
    const { USER_SECTIONS } = await import("../../web/src/lib/view");
    expect([...USER_SECTIONS].sort()).toEqual([...USER_VIEW_SECTIONS].sort());
    for (const s of ["supervisor", "wallboard", "analytics", "reports", "calls", "meet", "quality"]) {
      expect(isAdminPath(`/acme/${s}`)).toBe(false);
      expect(isAdminPath(`/${s}`)).toBe(false);
    }
    expect(isAdminPath("/recording")).toBe(true);
    expect(isAdminPath("/acme/queues")).toBe(true);
  });

  it("finds the page being shown for the title and breadcrumb", async () => {
    const { navFor, currentItem } = await import("../../web/src/layout/nav");
    const nav = navFor(me(["tenant_admin"]), T);
    expect(currentItem(nav, "/acme/users/123")?.label).toBe("Users");
    expect(currentItem(nav, "/acme/supervisor")?.group).toBe("Supervise");
    expect(currentItem(nav, "/account")).toBeUndefined();
  });

  it("supervisors in the admin view start on the supervisor dashboard", () => {
    const s = me(["supervisor"]);
    setViewMode(s, "admin");
    expect(homePath(s)).toBe("/acme/supervisor");
  });
});
