import { describe, expect, it } from "vitest";
import { COMPANY_SECTIONS, findTenant, rememberTenants, tenantPath, RESERVED_SLUGS as WEB_RESERVED } from "../../web/src/lib/session";
import { chatUrlNames, urlName, type Conversation, type Person } from "../../web/src/lib/collab";
import { RESERVED_SLUGS as SERVER_RESERVED } from "../src/routes/platform";
import type { Me } from "../../web/src/lib/types";

const ACME = "069999e6-9cc3-43fd-8597-1f49ed3d4713";
const GLOBEX = "1b0c4a64-7a4e-4f7e-9d55-0d3d1c1f2a10";
const me = {
  user: { id: "u1", roles: ["platform_admin"] },
  tenants: [
    { id: ACME, slug: "acme", name: "Acme", sip_domain: "acme.zen" },
    { id: GLOBEX, slug: "globex", name: "Globex", sip_domain: null },
  ],
} as unknown as Me;

describe("readable console URLs (web/src/lib/session.ts)", () => {
  it("names the company by its short name, not its id", () => {
    rememberTenants(me);
    expect(tenantPath(ACME, "ai")).toBe("/acme/ai");
    expect(tenantPath(GLOBEX, "/users?new=1")).toBe("/globex/users?new=1");
    expect(tenantPath(me.tenants[0]!)).toBe("/acme");
  });

  it("falls back to the old /t/<id>/ form for an id it does not know yet (that link redirects)", () => {
    rememberTenants(me);
    expect(tenantPath("5f0f6a8e-0000-4000-8000-000000000000", "overview")).toBe("/t/5f0f6a8e-0000-4000-8000-000000000000/overview");
  });

  it("finds a company by short name (any case) or by the id in old links", () => {
    expect(findTenant(me, "acme")?.id).toBe(ACME);
    expect(findTenant(me, "ACME")?.id).toBe(ACME);
    expect(findTenant(me, ACME)?.slug).toBe("acme");
    expect(findTenant(me, "initech")).toBeUndefined();
  });

  it("drops the company from URLs on an appliance, and only for its one company", () => {
    rememberTenants({ ...me, site: { deployment: "appliance", company_id: ACME, setup_needed: false } });
    try {
      expect(tenantPath(ACME, "ai")).toBe("/ai");
      expect(tenantPath(ACME, "/users?new=1")).toBe("/users?new=1");
      expect(tenantPath(ACME)).toBe("/");
      expect(tenantPath(GLOBEX, "ai")).toBe("/globex/ai");
    } finally {
      rememberTenants(me);
    }
  });

  it("keeps company short names clear of the console's own pages", () => {
    for (const s of COMPANY_SECTIONS) {
      expect(SERVER_RESERVED.has(s)).toBe(true);
      expect(WEB_RESERVED.has(s)).toBe(true);
    }
  });

  it("refuses the same reserved short names in the server and the web app", () => {
    expect([...WEB_RESERVED].sort()).toEqual([...SERVER_RESERVED].sort());
    for (const top of ["login", "account", "platform", "t", "api", "assets"]) expect(SERVER_RESERVED.has(top)).toBe(true);
  });
});

describe("readable team chat URLs (web/src/lib/collab.tsx)", () => {
  const person = (user_id: string, display_name: string) => ({ user_id, display_name }) as Person;
  const people = new Map([person("me", "Me"), person("u2", "Sara Khan"), person("u3", "José Núñez"), person("u4", "علي حسن")].map((p) => [p.user_id, p]));
  const conv = (id: string, kind: Conversation["kind"], created_at: string, other?: string, title: string | null = null) =>
    ({ id, kind, title, created_at, members: [{ user_id: "me" }, ...(other ? [{ user_id: other }] : [])] }) as unknown as Conversation;

  it("makes words from names in any script", () => {
    expect(urlName("Sara Khan")).toBe("sara-khan");
    expect(urlName("José Núñez")).toBe("jose-nunez");
    expect(urlName("  Night shift / Team #2 ")).toBe("night-shift-team-2");
    expect(urlName("علي حسن")).toBe("علي-حسن");
    expect(urlName("!!!")).toBe("");
  });

  it("names direct chats after the colleague and groups after their title; equal names get a number by age", () => {
    const convs = [
      conv("c3", "group", "2026-12-03T00:00:00Z", undefined, "Support"),
      conv("c1", "direct", "2026-12-01T00:00:00Z", "u2"),
      conv("c2", "group", "2026-12-02T00:00:00Z", undefined, "Support"),
      conv("c4", "direct", "2026-12-04T00:00:00Z", "u4"),
      conv("c5", "group", "2026-12-05T00:00:00Z", undefined, "???"),
    ];
    const { slugOf, idOf } = chatUrlNames(convs, "me", people);
    expect(slugOf.get("c1")).toBe("sara-khan");
    expect(slugOf.get("c2")).toBe("support");
    expect(slugOf.get("c3")).toBe("support-2");
    expect(slugOf.get("c4")).toBe("علي-حسن");
    expect(slugOf.get("c5")).toBe("chat");
    expect(idOf.get("support-2")).toBe("c3");
  });
});
