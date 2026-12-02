// Runs against a real PostgreSQL with migrations 001, 002 and 004 applied.
// Set TEST_DATABASE_URL (as zen_app) and TEST_DATABASE_ADMIN_URL (owner, to
// seed tenants); skipped otherwise.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { PostgresFlowStore } from "../src/store/postgres.js";
import { ConflictError } from "../src/store/types.js";
import { menuFlow } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;

describe("PostgresFlowStore", { skip: !url || !adminUrl ? "TEST_DATABASE_URL / TEST_DATABASE_ADMIN_URL not set" : false }, () => {
  const t1 = randomUUID();
  const t2 = randomUUID();
  let store: PostgresFlowStore;
  let admin: pg.Client;
  const v = (definition: unknown, ok = true) => ({ definition, validation_ok: ok, errors: ok ? 0 : 1, warnings: 0, change_summary: null });

  before(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("INSERT INTO tenants (id, slug, name) VALUES ($1, $2, 'T1'), ($3, $4, 'T2')", [t1, `t1-${t1.slice(0, 8)}`, t2, `t2-${t2.slice(0, 8)}`]);
    store = new PostgresFlowStore(url!);
  });
  after(async () => {
    await admin.query("DELETE FROM tenants WHERE id = ANY($1)", [[t1, t2]]);
    await admin.end();
    await store.close();
  });

  it("creates flows and numbered versions", async () => {
    const f = await store.createFlow(t1, { name: "main", description: "d" }, "u1");
    assert.equal(f.latest_version, 0);
    const v1 = await store.addVersion(t1, f.id, v(menuFlow()), "u1");
    const v2 = await store.addVersion(t1, f.id, v({ ...menuFlow(), name: "two" }), "u2");
    assert.equal(v1!.version, 1);
    assert.equal(v2!.version, 2);
    assert.equal((await store.getVersion(t1, f.id, 2))!.definition && ((await store.getVersion(t1, f.id, 2))!.definition as { name: string }).name, "two");
    assert.deepEqual((await store.listVersions(t1, f.id)).map((x) => x.version), [2, 1]);
    await assert.rejects(store.createFlow(t1, { name: "main" }, "u1"), ConflictError);
  });

  it("numbers concurrent saves without gaps or duplicates", async () => {
    const f = await store.createFlow(t1, { name: "race" }, "u1");
    const saved = await Promise.all(Array.from({ length: 8 }, () => store.addVersion(t1, f.id, v(menuFlow()), "u")));
    assert.deepEqual(saved.map((s) => s!.version).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("isolates tenants with row-level security", async () => {
    const f = await store.createFlow(t1, { name: "secret" }, "u1");
    await store.addVersion(t1, f.id, v(menuFlow()), "u1");
    assert.equal(await store.getFlow(t2, f.id), null);
    assert.equal(await store.getVersion(t2, f.id, 1), null);
    assert.equal(await store.addVersion(t2, f.id, v(menuFlow()), "intruder"), null);
    assert.equal(await store.publish(t2, f.id, 1, "intruder"), null);
    assert.equal(await store.deleteFlow(t2, f.id), false);
    assert.equal((await store.listFlows(t2, { limit: 50 })).items.length, 0);
    // A tenant cannot write a row for another tenant even with raw SQL.
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [t2]);
    await assert.rejects(c.query("INSERT INTO ivr_flows (tenant_id, name, created_by) VALUES ($1, 'x', 'x')", [t1]), /row-level security/);
    await c.query("ROLLBACK");
    // Without a tenant nothing is visible.
    assert.equal((await c.query("SELECT count(*)::int AS n FROM ivr_flows")).rows[0].n, 0);
    await c.end();
  });

  it("keeps versions immutable for the app role", async () => {
    const f = await store.createFlow(t1, { name: "immutable" }, "u1");
    await store.addVersion(t1, f.id, v(menuFlow()), "u1");
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    for (const sql of ["UPDATE ivr_flow_versions SET definition = '{}'", "DELETE FROM ivr_flow_versions"]) {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [t1]);
      await assert.rejects(c.query(sql), /permission denied/);
      await c.query("ROLLBACK");
    }
    await c.end();
  });

  it("publishes only existing versions and deletes a flow with its history", async () => {
    const f = await store.createFlow(t1, { name: "pub" }, "u1");
    assert.equal(await store.publish(t1, f.id, 1, "u1"), null);
    await store.addVersion(t1, f.id, v(menuFlow()), "u1");
    const p = await store.publish(t1, f.id, 1, "admin");
    assert.equal(p!.published_version, 1);
    assert.equal(p!.published_by, "admin");
    assert.ok(await store.deleteFlow(t1, f.id));
    assert.equal(await store.getVersion(t1, f.id, 1), null);
  });

  it("pages by name and survives bad ids", async () => {
    for (const n of ["p-a", "p-b", "p-c"]) await store.createFlow(t1, { name: n }, "u");
    const p1 = await store.listFlows(t1, { limit: 2, q: "p-" });
    const p2 = await store.listFlows(t1, { limit: 2, q: "p-", cursor: p1.next_cursor! });
    assert.deepEqual([...p1.items, ...p2.items].map((f) => f.name), ["p-a", "p-b", "p-c"]);
    assert.equal(await store.getFlow(t1, "not-a-uuid"), null);
    assert.equal((await store.listFlows(t1, { limit: 10, q: "%" })).items.length, 0);
  });
});
