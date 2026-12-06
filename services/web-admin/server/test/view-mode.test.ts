import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canAdmin, getViewMode, isAdminPath, setViewMode } from "../../web/src/lib/view";
import { homePath } from "../../web/src/lib/session";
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
});
