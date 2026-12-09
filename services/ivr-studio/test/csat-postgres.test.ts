// Post-call CSAT surveys (054) in the PostgreSQL store: settings under RLS, alias conflicts, finished answers
// read back through csat_responses_export. Real PostgreSQL with migrations applied (loopback); set
// TEST_DATABASE_URL (as zen_app) and TEST_DATABASE_ADMIN_URL (owner); skipped otherwise. Synthetic data only.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { PostgresFlowStore } from "../src/store/postgres.js";
import { ConflictError, type SurveyInput } from "../src/store/types.js";

const url = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = here.includes("/dist/") ? join(here, "..", "..") : join(here, "..");
const SURVEY = JSON.parse(readFileSync(join(ROOT, "..", "pbx-control", "fixtures", "csat-8252-flow.json"), "utf8"));

describe("PostgresFlowStore: CSAT surveys", { skip: !url || !adminUrl ? "TEST_DATABASE_URL / TEST_DATABASE_ADMIN_URL not set" : false }, () => {
  const t1 = randomUUID();
  const t2 = randomUUID();
  let store: PostgresFlowStore;
  let admin: pg.Client;
  let f1 = "";
  let f2 = "";
  const input = (over: Partial<SurveyInput> = {}): SurveyInput => ({
    enabled: true, campaign_slug: "post-call-csat", transfer_alias: "calleva", questions: [{ node: "rating", tag: "rating" }, { node: "solved", tag: "solved" }],
    store_abandoned: true, webhook_enabled: false, webhook_url: null, ...over,
  });

  before(async () => {
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("INSERT INTO tenants (id, slug, name) VALUES ($1, $2, 'T1'), ($3, $4, 'T2')", [t1, `t1-${t1.slice(0, 8)}`, t2, `t2-${t2.slice(0, 8)}`]);
    store = new PostgresFlowStore(url!);
    const v = { definition: SURVEY, validation_ok: true, errors: 0, warnings: 0, change_summary: null };
    f1 = (await store.createFlow(t1, { name: "csat" }, "u1")).id;
    await store.addVersion(t1, f1, v, "u1");
    await store.publish(t1, f1, 1, "u1");
    f2 = (await store.createFlow(t1, { name: "csat 2" }, "u1")).id;
  });
  after(async () => {
    await admin.query("DELETE FROM tenants WHERE id = ANY($1)", [[t1, t2]]);
    await admin.end();
    await store.close();
  });

  it("creates, replaces and isolates survey settings", async () => {
    const a = await store.putSurvey(t1, f1, input({ enabled: false }), "u1");
    assert.equal(a.created, true);
    const b = await store.putSurvey(t1, f1, input(), "u2");
    assert.equal(b.created, false);
    assert.deepEqual([b.record.enabled, b.record.transfer_alias, b.record.updated_by], [true, "calleva", "u2"]);
    assert.equal(await store.getSurvey(t2, f1), null);
    assert.deepEqual((await store.listSurveys(t2)), []);
    await assert.rejects(store.putSurvey(t1, f2, input(), "u1"), (e: ConflictError) => e.code === "alias_in_use");
    await assert.rejects(store.putSurvey(t2, f1, input({ transfer_alias: null }), "u1")); // flow of another company (FK)
  });

  it("reads finished answers the phone system recorded, not runs in progress", async () => {
    const rec = (call: string, doc: unknown) => admin.query("SELECT csat_record($1, $2, $3, $4::jsonb)", [t1, f1, call, JSON.stringify(doc)]);
    const c1 = randomUUID(), c2 = randomUUID(), c3 = randomUUID();
    await rec(c1, { status: "completed", end_reason: "finished", caller_number: "+971500000001", transferring_extension: "1001", ivr_number: "8252",
      answers: [{ tag: "rating", value: "5" }, { tag: "solved", value: "1" }], started_at: "2026-12-09T10:00:00Z", ended_at: "2026-12-09T10:00:20Z" });
    await rec(c2, { status: "abandoned", end_reason: "caller_hangup", answers: [{ tag: "rating", value: "2" }], started_at: "2026-12-09T10:05:00Z", ended_at: "2026-12-09T10:05:09Z" });
    await rec(c3, { status: "in_progress", answers: [], started_at: "2026-12-09T10:06:00Z" });
    const all = await store.listSurveyResponses(t1, f1, { limit: 10 });
    assert.deepEqual(all.map((d) => [d.call_id, d.status]), [[c1, "completed"], [c2, "abandoned"]]);
    assert.equal(all[0]!.schema, "zenconnect.csat/v1");
    assert.deepEqual(all[0]!.answers, [{ tag: "rating", value: "5" }, { tag: "solved", value: "1" }]);
    const page2 = await store.listSurveyResponses(t1, f1, { limit: 10, after: [all[0]!.started_at, all[0]!.id] });
    assert.deepEqual(page2.map((d) => d.call_id), [c2]);
    assert.deepEqual((await store.listSurveyResponses(t1, f1, { limit: 10, status: "abandoned" })).map((d) => d.call_id), [c2]);
    assert.deepEqual(await store.listSurveyResponses(t2, f1, { limit: 10 }), []);
  });

  it("deleting the settings keeps the answers", async () => {
    assert.equal(await store.deleteSurvey(t1, f1), true);
    assert.equal(await store.getSurvey(t1, f1), null);
    assert.equal((await store.listSurveyResponses(t1, f1, { limit: 10 })).length, 2);
  });
});
