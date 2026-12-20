import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { CAPABILITIES } from "../src/routes/access.js";

const suite = ADMIN_URL ? describe : describe.skip;
const ROLES = ["tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor"] as const;

/**
 * The access report (P6-05): its table of capabilities must match what the routes really allow, for every role
 * (each capability's probe is called as each role; allowed means anything but 403). The report lists each
 * person's roles, capabilities, two-step sign-in, recording rights and queues, and only administrators get it.
 */
suite("Access report (P6-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  const PW = "Access-Passw0rd!";
  const as: Record<string, ReturnType<typeof client>> = {};

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const role of ROLES) {
      const email = `${role}@acme.test`;
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: role, roles: [role], password: PW })).status).toBe(201);
      as[role] = client(h.app);
      expect((await as[role]!.login(email, PW)).status).toBe(200);
    }
    expect((await root.post(`/tenants/${acme}/users`, { email: "gone@acme.test", display_name: "Gone", roles: ["supervisor"], password: PW })).status).toBe(201);
    await dbi.admin.query("UPDATE web_users SET disabled = true WHERE email = 'gone@acme.test'");
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("names, for each capability another service decides, where its roles live", () => {
    for (const cap of CAPABILITIES) expect(!!cap.probe !== !!cap.service, cap.key).toBe(true);
  });

  for (const cap of CAPABILITIES.filter((x) => x.probe)) {
    it(`"${cap.label}" matches the routes for every role`, async () => {
      const got: Record<string, boolean> = {};
      for (const role of ROLES) {
        const c = as[role]!;
        const probe = cap.probe!;
        const url = probe.url.replace(":tid", acme);
        const r = probe.method === "GET" ? await c.get(url) : probe.method === "PUT" ? await c.put(url, probe.body ?? {}) : await c.post(url, probe.body ?? {});
        expect(r.status, `${cap.key} as ${role}`).not.toBe(401);
        got[role] = r.status !== 403;
      }
      expect(got).toEqual(Object.fromEntries(ROLES.map((r) => [r, (cap.roles as string[]).includes(r)])));
    });
  }

  it("lists who can do what, for administrators and auditors only", async () => {
    expect((await as.supervisor!.get(`/tenants/${acme}/access-report`)).status).toBe(403);
    expect((await as.auditor!.get(`/tenants/${acme}/access-report`)).status).toBe(200);
    const r = await as.tenant_admin!.get(`/tenants/${acme}/access-report`);
    expect(r.status).toBe(200);
    expect(r.body.capabilities).toHaveLength(CAPABILITIES.length);
    const by = Object.fromEntries(r.body.people.map((p: { email: string }) => [p.email, p]));
    expect(by["agent@acme.test"].can).toEqual(["live", "agent_desktop", "phone"]);
    expect(by["developer@acme.test"].can).toEqual(["phone", "api_keys"]);
    expect(by["quality@acme.test"].can).toEqual(["analytics", "coaching", "quality_reviews"]);
    expect(by["integration_admin@acme.test"].can).toEqual(["api_keys", "integrations"]);
    expect(by["auditor@acme.test"].can).toEqual(["security_review", "audit_log"]);
    expect(by["tenant_admin@acme.test"].can).toHaveLength(CAPABILITIES.length);
    expect(by["tenant_admin@acme.test"].mfa_enabled).toBe(false);
    expect(by["gone@acme.test"].can).toEqual([]);
    expect(by["gone@acme.test"].disabled).toBe(true);
    expect(r.body.people.some((p: { email: string }) => p.email === "root@zc.test")).toBe(false);
    const csv = await as.tenant_admin!.get(`/tenants/${acme}/access-report.csv`);
    expect(csv.status).toBe(200);
    expect(String(csv.headers["content-type"])).toContain("text/csv");
    const lines = String(csv.body).replace(/^﻿/, "").trim().split("\r\n");
    expect(lines[0]).toContain("two_step_sign_in");
    expect(lines).toHaveLength(1 + 8);
    expect(lines.find((l) => l.startsWith("agent,"))).toContain("Agent,active,off,no");
    const n = (await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'security.access_report'")).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(2);
  });
});
