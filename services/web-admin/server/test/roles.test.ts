import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

/**
 * Quality reviewer, integration administrator and auditor (P6-05, migration 116). Each gets what the plan says and
 * nothing more: quality reviews calls, the integration administrator connects systems, the auditor reads security
 * and audit settings and changes nothing. The access test checks the capability table; this one checks the edges.
 */
suite("Quality, integration administrator and auditor roles (P6-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let root: ReturnType<typeof client>;
  const as: Record<string, ReturnType<typeof client>> = {};
  const PW = "Roles-Passw0rd!";
  let recorded = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const role of ["tenant_admin", "quality", "integration_admin", "auditor", "agent"]) {
      expect((await root.post(`/tenants/${acme}/users`, { email: `${role}@acme.test`, display_name: role, roles: [role], password: PW })).status).toBe(201);
      as[role] = client(h.app);
      expect((await as[role]!.login(`${role}@acme.test`, PW)).status).toBe(200);
    }
    recorded = (await dbi.admin.query<{ id: string }>(
      `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp, duration, billsec, hangup_cause, recording_path)
       VALUES ($1, gen_random_uuid(), '+15550100', '1001', 'default', now() - interval '1 hour', now() - interval '59 minutes', now() - interval '58 minutes', 120, 60,
               'NORMAL_CLEARING', '/var/lib/freeswitch/recordings/acme.test/x.wav') RETURNING id::text`, [acme])).rows[0]!.id;
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  const status = async (who: string, method: "get" | "put" | "post", url: string, body: unknown = {}) => {
    const c = as[who]!;
    const u = url.replace(":tid", acme);
    return (method === "get" ? await c.get(u) : method === "put" ? await c.put(u, body) : await c.post(u, body)).status;
  };

  it("lets the database and the users API hold only known roles", async () => {
    await expect(dbi.admin.query("UPDATE web_users SET roles = '{reviewer}' WHERE email = 'agent@acme.test'")).rejects.toThrow(/roles_check/);
    expect((await as.tenant_admin!.post(`/tenants/${acme}/users`, { email: "x@acme.test", display_name: "X", roles: ["reviewer"], password: PW })).status).toBe(422);
    const all = await as.tenant_admin!.post(`/tenants/${acme}/users`,
      { email: "many@acme.test", display_name: "Many", roles: ["agent", "supervisor", "tenant_admin", "developer", "quality", "integration_admin", "auditor"], password: PW });
    expect(all.status).toBe(201);
  });

  it("gives a quality reviewer call reviews and nothing live or administrative", async () => {
    for (const url of ["/tenants/:tid/analytics/calls", "/tenants/:tid/analytics/calls/summary", "/tenants/:tid/coaching/moments"]) {
      expect(await status("quality", "get", url), url).toBe(200);
    }
    // Plays any recording: the same answer as an administrator (no file store in tests); an agent's is 403.
    const q = await status("quality", "get", `/tenants/:tid/cdrs/${recorded}/recording`);
    expect(q).not.toBe(403);
    expect(q).toBe(await status("tenant_admin", "get", `/tenants/:tid/cdrs/${recorded}/recording`));
    expect(await status("agent", "get", `/tenants/:tid/cdrs/${recorded}/recording`)).toBe(403);
    for (const url of ["/tenants/:tid/live/snapshot", "/tenants/:tid/audit", "/tenants/:tid/security", "/tenants/:tid/api-keys", "/tenants/:tid/users"]) {
      expect(await status("quality", "get", url), url).toBe(403);
    }
  });

  it("gives an integration administrator API keys and nothing else to change", async () => {
    expect(await status("integration_admin", "get", "/tenants/:tid/api-keys")).toBe(200);
    const k = await as.integration_admin!.post(`/tenants/${acme}/api-keys`, { name: "CRM sync", scopes: ["callbacks:read"] });
    expect(k.status).toBe(201);
    for (const [m, url] of [["get", "/tenants/:tid/audit"], ["get", "/tenants/:tid/users"], ["post", "/tenants/:tid/extensions"], ["get", "/tenants/:tid/analytics/calls"]] as const) {
      expect(await status("integration_admin", m, url), url).toBe(403);
    }
  });

  it("lets an auditor read security, audit and data-protection settings and change none of them", async () => {
    for (const url of ["/tenants/:tid/audit", "/tenants/:tid/audit/integrity", "/tenants/:tid/security", "/tenants/:tid/sso/providers", "/tenants/:tid/sign-in-policy",
      "/tenants/:tid/access-policy", "/tenants/:tid/access-report", "/tenants/:tid/access-report.csv", "/tenants/:tid/privacy/requests",
      "/tenants/:tid/privacy/retention", "/tenants/:tid/users"]) {
      expect(await status("auditor", "get", url), url).toBe(200);
    }
    for (const [m, url, body] of [
      ["put", "/tenants/:tid/security", { mfa_required_for_admins: true }],
      ["put", "/tenants/:tid/sign-in-policy", { min_length: 12 }],
      ["put", "/tenants/:tid/access-policy", { supervisors_see: "own_queues" }],
      ["post", "/tenants/:tid/sso/providers", { name: "x", issuer: "https://idp.test", client_id: "x" }],
      ["post", "/tenants/:tid/privacy/erase", { phones: ["+15550100"] }],
      ["post", "/tenants/:tid/privacy/retention/run", {}],
      ["post", "/tenants/:tid/users", { email: "y@acme.test", display_name: "Y", roles: ["agent"] }],
      ["post", "/tenants/:tid/audit/integrity/check", {}],
    ] as const) {
      expect(await status("auditor", m, url, body), url).toBe(403);
    }
    // Reading is itself on record.
    const n = (await dbi.admin.query(
      "SELECT count(*)::int AS n FROM audit_log a JOIN web_users u ON u.id = a.actor_user_id WHERE u.email = 'auditor@acme.test' AND a.action = 'security.access_report'")).rows[0].n;
    expect(n).toBe(2);
  });

  it("maps provider groups to the new roles in single sign-on", async () => {
    const r = await as.tenant_admin!.post(`/tenants/${acme}/sso/providers`, {
      name: "Entra", issuer: "https://login.example.test/v2.0", client_id: "abc",
      role_map: [{ group: "QA team", roles: ["quality"] }, { group: "Audit", roles: ["auditor"] }], default_roles: ["integration_admin"],
    });
    expect(r.status).toBe(201);
    expect(r.body.role_map[1].roles).toEqual(["auditor"]);
    expect(r.body.default_roles).toEqual(["integration_admin"]);
  });

  it("names the roles in the access report and its CSV", async () => {
    const csv = String((await as.auditor!.get(`/tenants/${acme}/access-report.csv`)).body);
    expect(csv).toMatch(/quality@acme\.test,Quality reviewer/);
    expect(csv).toMatch(/auditor@acme\.test,Auditor/);
    expect(csv).toMatch(/integration_admin@acme\.test,Integration administrator/);
  });
});
