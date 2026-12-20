// Runs against a real PostgreSQL with all migrations applied (004 and 018 are ivr-studio's).
// Set TEST_DATABASE_URL (as zen_app) and TEST_DATABASE_ADMIN_URL (owner, to
// seed tenants); skipped otherwise.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { PostgresFlowStore } from "../src/store/postgres.js";
import { ConflictError } from "../src/store/types.js";
import { makeWav } from "../src/audio/wav.js";
import { menuFlow, node } from "./helpers.js";
import type { CollectDtmfNode } from "../src/flow/types.js";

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

  it("keeps shared schedules per tenant and inlines them into the published flow", async () => {
    const sch = await store.createSchedule(t1, { name: "Office", description: null, timezone: "Asia/Dubai", weekly: [{ days: ["mon"], open: "08:00", close: "17:00" }], holidays: [] }, "u1");
    await assert.rejects(store.createSchedule(t1, { name: "Office", description: null, timezone: "UTC", weekly: [], holidays: [] }, "u1"), ConflictError);
    assert.equal(await store.getSchedule(t2, sch.id), null);
    assert.equal((await store.listSchedules(t2)).length, 0);
    assert.equal(await store.updateSchedule(t2, sch.id, { name: "x", description: null, timezone: "UTC", weekly: [], holidays: [] }, "intruder"), null);

    const f = menuFlow();
    f.schedules = { office: { timezone: "UTC", weekly: [], ref: sch.id } };
    node<CollectDtmfNode>(f, "menu").prompt = { audio: { en: "greet", ar: "greet-ar" } };
    const fl = await store.createFlow(t1, { name: "rt" }, "u1");
    await store.addVersion(t1, fl.id, v(f), "u1");
    assert.equal(await store.runtimeFlow(t1, fl.id), null); // not published yet
    await store.publish(t1, fl.id, 1, "u1");

    const wav = makeWav(new Int16Array(800), 8000);
    await store.putPrompt(t1, { name: "greet", language: "en", description: null, audio: wav, sample_rate: 8000, duration_ms: 100, sha256: "a".repeat(64) }, "u1");
    await store.putPrompt(t1, { name: "unused", language: "en", description: null, audio: wav, sample_rate: 8000, duration_ms: 100, sha256: "b".repeat(64) }, "u1");
    await store.putPrompt(t2, { name: "greet-ar", language: "ar", description: null, audio: wav, sample_rate: 8000, duration_ms: 100, sha256: "c".repeat(64) }, "u2");
    await store.setOverride(t1, sch.id, { mode: "closed", reason: "drill", set_by: "u1", set_at: "2026-12-05T00:00:00Z" }, "u1");
    await store.updateSchedule(t1, sch.id, { name: "Office", description: null, timezone: "Asia/Dubai", weekly: [{ days: ["tue"], open: "09:00", close: "10:00" }], holidays: [{ name: "Eid", date: "2027-03-10" }] }, "u1");

    const rt = await store.runtimeFlow(t1, fl.id);
    assert.ok(rt);
    assert.equal(rt.version, 1);
    const office = (rt.definition as { schedules: Record<string, Record<string, unknown>> }).schedules.office!;
    assert.deepEqual(office.weekly, [{ days: ["tue"], open: "09:00", close: "10:00" }]);
    assert.deepEqual(office.override, { mode: "closed", reason: "drill" }); // set_by/set_at stay out
    assert.equal(office.ref, sch.id);
    assert.equal(office.ref_name, "Office");
    // Only this tenant's recordings that the flow uses.
    assert.deepEqual(rt.prompts, [{ name: "greet", language: "en", sha256: "a".repeat(64) }]);
    assert.equal(await store.runtimeFlow(t2, fl.id), null);

    assert.deepEqual(await store.scheduleUses(t1, sch.id), [{ flow_id: fl.id, name: "rt" }]);
    const audio = await store.getPromptAudio(t1, "greet", "en");
    assert.equal(audio!.audio.length, wav.length);
    assert.equal(audio!.meta.size_bytes, wav.length);
    assert.equal(await store.getPromptAudio(t2, "greet", "en"), null);
  });

  it("lets the PBX provisioner read every tenant's published flow, read only", async () => {
    const sch = await store.createSchedule(t2, { name: "T2 hours", description: null, timezone: "UTC", weekly: [], holidays: [] }, "u2");
    const f = menuFlow();
    f.schedules = { office: { timezone: "UTC", weekly: [], ref: sch.id } };
    const fl = await store.createFlow(t2, { name: "prov" }, "u2");
    await store.addVersion(t2, fl.id, v(f), "u2");
    await store.publish(t2, fl.id, 1, "u2");
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL ROLE zen_pbx_provisioner");
      const r = await admin.query("SELECT ivr_published_flow($1) AS f", [fl.id]);
      assert.equal(r.rows[0].f.tenant_id, t2);
      assert.equal(r.rows[0].f.definition.schedules.office.ref_name, "T2 hours");
      assert.equal((await admin.query("SELECT ivr_published_flow($1) AS f", [randomUUID()])).rows[0].f, null);
      await assert.rejects(admin.query("UPDATE ivr_schedules SET name = 'x'"), /permission denied/);
    } finally {
      await admin.query("ROLLBACK");
    }
  });
  it("keeps IVR numbers and queues in one number space (044)", async () => {
    const fl = await store.createFlow(t1, { name: "numbers" }, "u1");
    await store.addVersion(t1, fl.id, v(menuFlow()), "u1");
    await store.publish(t1, fl.id, 1, "u1");
    await admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'sales', 'Sales', '8001')", [t1]);
    const input = { flow_id: fl.id, start_node: "menu", language: "ar", name: "Arabic menu", enabled: true };
    const made = await store.putNumber(t1, "8000", input, "u1");
    assert.equal(made.created, true);
    assert.equal(made.record.start_node, "menu");
    const again = await store.putNumber(t1, "8000", { ...input, enabled: false }, "u2");
    assert.equal(again.created, false);
    assert.equal(again.record.enabled, false);
    await assert.rejects(store.putNumber(t1, "8001", input, "u1"), (e: ConflictError) => e.code === "number_in_use" && /queue/.test(e.message));
    await assert.rejects(store.putNumber(t1, "3001", input, "u1"), (e: ConflictError) => e.code === "number_reserved");
    await assert.rejects(admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'support', 'Support', '8000')", [t1]), /already used by a ivr/);
    const ov = await store.setNumberOverride(t1, "8000", { mode: "closed", from: "2030-01-01T00:00:00Z" }, "u1");
    assert.deepEqual(ov!.schedule_override, { mode: "closed", from: "2030-01-01T00:00:00Z" });
    const numbers = await store.listNumbers(t1);
    assert.deepEqual(numbers.map((n) => [n.number, n.flow_name, n.published, n.enabled]), [["8000", "numbers", true, false]]);
    assert.deepEqual(numbers[0]!.schedule_override, ov!.schedule_override);
    assert.deepEqual(await store.listNumbers(t2), []);
    assert.equal(await store.getNumber(t2, "8000"), null);
    assert.deepEqual(await store.flowNumbers(t1, fl.id), ["8000"]);
    await assert.rejects(store.deleteFlow(t1, fl.id), (e: ConflictError) => e.code === "flow_has_numbers");
    assert.equal(await store.deleteNumber(t1, "8000"), true);
    assert.equal(await store.deleteFlow(t1, fl.id), true);
  });
});
