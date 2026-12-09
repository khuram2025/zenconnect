// Post-call CSAT survey settings API (migration 054, docs/csat-and-cdr-export.md) on the synthetic IVR 8252
// survey flow (services/pbx-control/fixtures/csat-8252-flow.json). Memory store, loopback HTTP only.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import { MemoryPublisher } from "../src/events/index.js";
import type { Flow } from "../src/flow/types.js";
import { MockFlowGenerator } from "../src/generator/index.js";
import { createApp } from "../src/server.js";
import { runTests } from "../src/simulator/index.js";
import { MemoryFlowStore } from "../src/store/memory.js";
import { validateFlow } from "../src/validator/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = here.includes("/dist/") ? join(here, "..", "..") : join(here, "..");
const SURVEY: Flow = JSON.parse(readFileSync(join(ROOT, "..", "pbx-control", "fixtures", "csat-8252-flow.json"), "utf8"));
const T1 = "0b7e1f3a-6c2d-4e5f-8a9b-1c2d3e4f5a6b";
const T2 = "7d1c2b3a-4e5f-4a6b-9c8d-0e1f2a3b4c5d";
const QUESTIONS = [{ node: "rating", tag: "rating" }, { node: "solved", tag: "solved" }];

describe("IVR 8252 survey flow fixture", () => {
  it("is a valid zenconnect.ivr/v1 flow and its scripted calls pass", () => {
    const v = validateFlow(SURVEY);
    assert.equal(v.ok, true, JSON.stringify(v.issues));
    const r = runTests(SURVEY);
    assert.equal(r.failed, 0, JSON.stringify(r.results.filter((x) => !x.ok)));
    assert.ok(r.passed >= 3);
  });
});

describe("CSAT surveys API", () => {
  let server: Server;
  let base = "";
  const events = new MemoryPublisher();
  const store = new MemoryFlowStore();

  before(async () => {
    server = createApp({ store, events, generator: new MockFlowGenerator(), devInsecureAuth: true, log: () => {} });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const call = async (method: string, path: string, body?: unknown, tenant = T1) => {
    const res = await fetch(`${base}/api/v1/tenants/${tenant}/ivr${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  let flowId = "";
  let otherFlow = "";
  before(async () => {
    const f = await call("POST", "/flows", { name: "Post-call CSAT", definition: structuredClone(SURVEY) });
    assert.equal(f.status, 201, JSON.stringify(f.body));
    flowId = f.body.id;
    assert.equal((await call("POST", `/flows/${flowId}/publish`, { version: 1 })).status, 200);
    assert.equal((await call("PUT", "/numbers/8252", { flow_id: flowId, name: "Post-call survey" })).status, 201);
    otherFlow = (await call("POST", "/flows", { name: "Other", definition: structuredClone(SURVEY) })).body.id;
  });

  it("a new survey is off, keeps abandoned runs and has no webhook unless asked", async () => {
    events.sent.length = 0;
    const r = await call("PUT", `/surveys/${flowId}`, {});
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(
      [r.body.enabled, r.body.campaign_slug, r.body.transfer_alias, r.body.questions, r.body.store_abandoned, r.body.webhook_enabled, r.body.webhook_url],
      [false, "post-call-csat", null, [], true, false, null],
    );
    assert.deepEqual(r.body.ivr_numbers, ["8252"]);
    assert.equal(events.sent[0]!.subject, `zc.${T1}.ivr.survey.created`);
  });

  it("switches the survey on with the calleva alias and the two questions", async () => {
    events.sent.length = 0;
    const r = await call("PUT", `/surveys/${flowId}`, { enabled: true, transfer_alias: "calleva", questions: QUESTIONS });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.enabled, true);
    assert.deepEqual(r.body.questions, QUESTIONS);
    assert.equal(r.body.warnings, undefined);
    assert.deepEqual(events.sent[0]!.event.data, { flow_id: flowId, enabled: true, transfer_alias: "calleva" });
    assert.equal(events.sent[0]!.subject, `zc.${T1}.ivr.survey.updated`);
    // a question's tag defaults to its node id
    const d = await call("PUT", `/surveys/${flowId}`, { enabled: true, transfer_alias: "calleva", questions: [{ node: "rating" }, { node: "solved" }] });
    assert.deepEqual(d.body.questions, QUESTIONS);
  });

  it("refuses bad settings", async () => {
    const bad = async (body: Record<string, unknown>, re: RegExp) => {
      const r = await call("PUT", `/surveys/${flowId}`, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.body.detail, re);
    };
    await bad({ transfer_alias: "8252" }, /transfer_alias/);
    await bad({ transfer_alias: "zc_ivr" }, /transfer_alias/);
    await bad({ campaign_slug: "Post Call" }, /campaign_slug/);
    await bad({ questions: [{ node: "intro" }] }, /does not collect keys/);
    await bad({ questions: [{ node: "nope" }] }, /no node "nope"/);
    await bad({ questions: [{ node: "rating", tag: "Rating" }] }, /tag/);
    await bad({ questions: [{ node: "rating" }, { node: "rating", tag: "again" }] }, /each node and tag once/);
    await bad({ webhook_enabled: true }, /webhook_url: needed/);
    await bad({ webhook_url: "ftp://127.0.0.1/x" }, /webhook_url/);
    await bad({ webhook_url: "http://user:pw@127.0.0.1/x" }, /webhook_url/);
    await bad({ enabled: "yes" }, /enabled/);
  });

  it("never records a node marked sensitive", async () => {
    const f = structuredClone(SURVEY);
    (f.nodes.find((n) => n.id === "rating") as unknown as Record<string, unknown>).sensitive = true;
    const id = (await call("POST", "/flows", { name: "Sensitive", definition: f })).body.id;
    const r = await call("PUT", `/surveys/${id}`, { questions: [{ node: "rating" }] });
    assert.equal(r.status, 400);
    assert.match(r.body.detail, /sensitive/);
  });

  it("one alias per company; another company may use it", async () => {
    const r = await call("PUT", `/surveys/${otherFlow}`, { transfer_alias: "calleva" });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "alias_in_use");
    const t2Flow = (await call("POST", "/flows", { name: "T2 survey", definition: structuredClone(SURVEY) }, T2)).body.id;
    assert.equal((await call("PUT", `/surveys/${t2Flow}`, { transfer_alias: "calleva" }, T2)).status, 201);
    assert.equal((await call("GET", `/surveys/${flowId}`, undefined, T2)).status, 404);
  });

  it("warns when nothing reaches a switched-on survey, and when the webhook needs the export worker", async () => {
    const r = await call("PUT", `/surveys/${otherFlow}`, { enabled: true, webhook_enabled: true, webhook_url: "http://127.0.0.1:18080/csat" });
    assert.equal(r.status, 201);
    assert.ok(r.body.warnings.some((w: string) => /not published/.test(w)));
    assert.ok(r.body.warnings.some((w: string) => /No IVR number and no transfer alias/.test(w)));
    assert.ok(r.body.warnings.some((w: string) => /CALL_EXPORT_CSAT_WEBHOOK/.test(w)));
  });

  it("lists finished surveys as zenconnect.csat/v1 documents, oldest first, with paging and filters", async () => {
    const doc = (i: number, status: "completed" | "abandoned") => ({
      schema: "zenconnect.csat/v1" as const, id: `00000000-0000-4000-8000-00000000000${i}`, tenant_id: T1, flow_id: flowId,
      call_id: `10000000-0000-4000-8000-00000000000${i}`, campaign_slug: "post-call-csat", ivr_number: "8252", transfer_alias: "calleva",
      caller_number: `+97150000000${i}`, transferring_extension: "1001", status, end_reason: status === "completed" ? "finished" : "caller_hangup",
      started_at: `2026-12-09T10:0${i}:00.000Z`, completed_at: status === "completed" ? `2026-12-09T10:0${i}:20.000Z` : null,
      ended_at: `2026-12-09T10:0${i}:20.000Z`, answers: [{ tag: "rating", value: String(i) }],
    });
    store.surveyResponses.push(doc(3, "abandoned"), doc(1, "completed"), doc(2, "completed"));
    const all = await call("GET", `/surveys/${flowId}/responses`);
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.items.map((d: { caller_number: string }) => d.caller_number), ["+971500000001", "+971500000002", "+971500000003"]);
    assert.equal(all.body.next_cursor, null);
    const p1 = await call("GET", `/surveys/${flowId}/responses?limit=2`);
    assert.equal(p1.body.items.length, 2);
    const p2 = await call("GET", `/surveys/${flowId}/responses?limit=2&cursor=${p1.body.next_cursor}`);
    assert.deepEqual(p2.body.items.map((d: { status: string }) => d.status), ["abandoned"]);
    const done = await call("GET", `/surveys/${flowId}/responses?status=completed&from=2026-12-09T10:02:00Z`);
    assert.deepEqual(done.body.items.map((d: { answers: unknown }) => d.answers), [[{ tag: "rating", value: "2" }]]);
    assert.equal((await call("GET", `/surveys/${flowId}/responses?status=open`)).status, 400);
    assert.equal((await call("GET", `/surveys/${flowId}/responses?limit=0`)).status, 400);
    assert.equal((await call("GET", `/surveys/${flowId}/responses`, undefined, T2)).body.items.length, 0);
  });

  it("deletes the settings (answers stay) and tells the dial plan", async () => {
    events.sent.length = 0;
    assert.equal((await call("DELETE", `/surveys/${otherFlow}`)).status, 204);
    assert.equal(events.sent[0]!.subject, `zc.${T1}.ivr.survey.deleted`);
    assert.equal((await call("GET", `/surveys/${otherFlow}`)).status, 404);
    const list = await call("GET", "/surveys");
    assert.deepEqual(list.body.items.map((v: { flow_id: string }) => v.flow_id), [flowId]);
  });
});
