import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

type Item = { key: string; done: boolean; optional: boolean; detail: string; to: string };
type Body = { steps: Array<{ key: string; done: boolean; items: Item[] }>; required: number; required_done: number; complete: boolean };
const items = (b: Body) => Object.fromEntries(b.steps.flatMap((s) => s.items).map((i) => [i.key, i]));

/**
 * First run checklist (P6-10): the four steps worked out from what the company has, per company, read by
 * administrators and auditors only.
 */
suite("Getting started checklist (P6-10)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let admin: ReturnType<typeof client>;
  const PW = "Getting-Started-1!";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [email, roles] of [["admin@acme.test", ["tenant_admin"]], ["agent@acme.test", ["agent"]], ["audit@acme.test", ["auditor"]],
      ["sup@acme.test", ["supervisor"]], ["admin@globex.test", ["tenant_admin"]]] as const) {
      const tid = email.endsWith("globex.test") ? globex : acme;
      expect((await root.post(`/tenants/${tid}/users`, { email, display_name: email.split("@")[0], roles, password: PW })).status).toBe(201);
    }
    admin = client(h.app);
    expect((await admin.login("admin@acme.test", PW)).status).toBe(200);
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("starts with only the company done, and only administrators and auditors read it", async () => {
    const r = await admin.get(`/tenants/${acme}/getting-started`);
    expect(r.status).toBe(200);
    const b = r.body as Body;
    expect(b.steps.map((s) => s.key)).toEqual(["install", "connect", "teach", "live"]);
    const i = items(b);
    expect(i.company.done).toBe(true);
    for (const k of ["trunk", "number", "people", "queue", "hours", "knowledge", "ai_agent", "test_call"]) expect(i[k].done, k).toBe(false);
    expect(i.agents).toMatchObject({ done: false, detail: "0 of 1 agent have signed in" });
    expect(i.menu.optional && i.systems.optional && i.channels.optional && i.ai_models.optional && i.two_step.optional && i.alerts.optional).toBe(true);
    expect(b.complete).toBe(false);
    expect(b.required_done).toBe(1);
    expect(b.steps[0].done).toBe(true); // optional two-step does not hold Install open
    for (const k of Object.keys(i)) expect(i[k].to).toMatch(/^[a-z-]+(\/[a-z-]+)?$/);

    for (const [email, status] of [["audit@acme.test", 200], ["agent@acme.test", 403], ["sup@acme.test", 403], ["admin@globex.test", 404]] as const) {
      const c = client(h.app);
      expect((await c.login(email, PW)).status).toBe(200);
      expect((await c.get(`/tenants/${acme}/getting-started`)).status, email).toBe(status);
    }
  });

  it("ticks itself as the company is set up, and another company's setup does not count", async () => {
    const q = (sql: string, args: unknown[] = []) => dbi.admin.query(sql, args);
    // globex gets everything first: acme must not see any of it
    for (const tid of [globex, acme]) {
      const dom = tid === acme ? "acme.test" : "globex.test";
      const trunk = (await q(`INSERT INTO sip_trunks (tenant_id, name, host, username, caller_id_number) VALUES ($1, 'Carrier', 'sip.carrier.test', 'u', '+97140000000') RETURNING id`, [tid])).rows[0].id;
      await q(`INSERT INTO sip_trunk_status (trunk_id, tenant_id, state) VALUES ($1, $2, 'up')`, [trunk, tid]);
      await q(`INSERT INTO did_numbers (tenant_id, e164, target_type, target_value) VALUES ($1, $2, 'queue', '8000')`, [tid, tid === acme ? "+97140000001" : "+97140000002"]);
      for (const ext of ["1001", "1002"]) {
        const sub = (await q(`INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b) VALUES ($1, $2, $3, repeat('0', 32), repeat('0', 32)) RETURNING id`, [tid, ext, dom])).rows[0].id;
        const user = (await q(`INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id, last_login_at)
          VALUES ($1, $2, $2, '$argon2id$dummy', ARRAY['agent'], $3, now()) RETURNING id`, [tid, `a${ext}@${dom}`, sub])).rows[0].id;
        await q(`INSERT INTO acd_agents (tenant_id, sip_subscriber_id, user_id, display_name) VALUES ($1, $2, $3, $4)`, [tid, sub, user, ext]);
      }
      const queue = (await q(`INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'sales', 'Sales', '8000') RETURNING id`, [tid])).rows[0].id;
      await q(`INSERT INTO acd_queue_members (tenant_id, queue_id, agent_id, position) SELECT $1, $2, id, row_number() OVER () FROM acd_agents WHERE tenant_id = $1`, [tid, queue]);
      await q(`INSERT INTO ivr_schedules (tenant_id, name, timezone, created_by, updated_by) VALUES ($1, 'Business hours', 'Asia/Dubai', 'test', 'test')`, [tid]);
      const coll = (await q(`INSERT INTO kb_collections (tenant_id, name, is_default) VALUES ($1, 'General', true) RETURNING id`, [tid])).rows[0].id;
      await q(`INSERT INTO kb_documents (tenant_id, collection_id, title, source_kind, format, status, published_at) VALUES ($1, $2, 'Returns', 'text', 'text', 'published', now())`, [tid, coll]);
      await q(`BEGIN`);
      await q(`INSERT INTO ai_agents (tenant_id, agent_id, name, status, published_version) VALUES ($1, 'helper', 'Helper', 'published', 1)`, [tid]);
      await q(`INSERT INTO ai_agent_versions (tenant_id, agent_id, version, definition) VALUES ($1, 'helper', 1, '{}')`, [tid]);
      await q(`COMMIT`);
      await q(`INSERT INTO cdrs (tenant_id, call_uuid, start_stamp, end_stamp, duration, billsec) VALUES ($1, gen_random_uuid(), now(), now(), 5, 3)`, [tid]);
      if (tid === globex) {
        const g = items((await admin.get(`/tenants/${acme}/getting-started`)).body);
        expect(Object.values(g).filter((x) => x.done).map((x) => x.key)).toEqual(["company", "agents"]); // agent@acme signed in above
      }
    }
    const b = (await admin.get(`/tenants/${acme}/getting-started`)).body as Body;
    const i = items(b);
    expect(i.trunk.detail).toBe("1 line, 1 connected");
    expect(i.people.detail).toBe("2 people");
    expect(i.queue.detail).toBe("1 queue, 1 with agents");
    expect(i.agents.detail).toBe("3 of 3 agents have signed in");
    expect(b.complete).toBe(true);
    expect(b.required_done).toBe(b.required);
    expect(b.steps.every((s) => s.done)).toBe(true);
    expect(i.menu.done).toBe(false); // optional, still open

    // A carrier that never confirms the registration but carries calls is connected too.
    await q("UPDATE sip_trunk_status SET state = 'failed' WHERE tenant_id = $1", [acme]);
    const trunk = async () => items((await admin.get(`/tenants/${acme}/getting-started`)).body).trunk.detail;
    expect(await trunk()).toBe("1 line, 0 connected");
    await q("UPDATE cdrs SET direction = 'inbound', trunk_id = (SELECT id FROM sip_trunks WHERE tenant_id = $1 LIMIT 1) WHERE tenant_id = $1", [acme]);
    expect(await trunk()).toBe("1 line, 1 connected");
  });
});
