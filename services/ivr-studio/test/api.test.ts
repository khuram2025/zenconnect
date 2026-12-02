import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { CachedJwks } from "../src/auth/jwt.js";
import { MemoryPublisher } from "../src/events/index.js";
import type { CollectDtmfNode } from "../src/flow/types.js";
import { MockFlowGenerator } from "../src/generator/index.js";
import { createApp } from "../src/server.js";
import { MemoryFlowStore } from "../src/store/memory.js";
import { menuFlow, OPEN } from "./helpers.js";

const T1 = "0b7e1f3a-6c2d-4e5f-8a9b-1c2d3e4f5a6b";
const T2 = "7d1c2b3a-4e5f-4a6b-9c8d-0e1f2a3b4c5d";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const { privateKey: otherKey } = generateKeyPairSync("ed25519");
const kid = "test-key-1";

function token(claims: Record<string, unknown> = {}, opts: { key?: KeyObject; kid?: string; alg?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: opts.alg ?? "EdDSA", typ: "JWT", kid: opts.kid ?? kid };
  const body = { iss: "zenconnect", aud: "ivr-studio", sub: "user-1", tid: T1, roles: ["tenant_admin"], iat: now, exp: now + 120, jti: randomUUID(), ...claims };
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${enc(header)}.${enc(body)}`;
  return `${data}.${sign(null, Buffer.from(data), opts.key ?? privateKey).toString("base64url")}`;
}

describe("HTTP API", () => {
  let server: Server;
  let base = "";
  const events = new MemoryPublisher();

  before(async () => {
    const dir = mkdtempSync(join(tmpdir(), "ivr-jwks-"));
    const jwk = publicKey.export({ format: "jwk" });
    writeFileSync(join(dir, "jwks.json"), JSON.stringify({ keys: [{ ...jwk, kid, use: "sig", alg: "EdDSA" }] }));
    server = createApp({
      store: new MemoryFlowStore(),
      events,
      generator: new MockFlowGenerator(),
      jwks: new CachedJwks({ file: join(dir, "jwks.json") }),
      log: () => {},
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const call = async (method: string, path: string, body?: unknown, tok: string | null = token(), tenant = T1) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (tok) headers.authorization = `Bearer ${tok}`;
    const res = await fetch(`${base}/api/v1/tenants/${tenant}/ivr${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, type: res.headers.get("content-type") ?? "", body: text ? JSON.parse(text) : null };
  };

  it("serves health, schema and the studio without auth", async () => {
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: "ok" });
    assert.deepEqual(await (await fetch(`${base}/readyz`)).json(), { status: "ok" });
    const schema = await (await fetch(`${base}/api/v1/ivr/schema`)).json();
    assert.equal(schema.properties.schema_version.const, "zenconnect.ivr/v1");
    const page = await fetch(`${base}/studio/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(await page.text(), /data-dev-auth="false"/);
    assert.equal((await fetch(`${base}/studio/../package.json`)).status, 404);
  });

  describe("auth", () => {
    it("requires a valid token", async () => {
      const r = await call("POST", "/validate", { flow: menuFlow() }, null);
      assert.equal(r.status, 401);
      assert.match(r.type, /application\/problem\+json/);
      assert.equal(r.body.code, "unauthorized");
      assert.equal(r.body.type, "https://zenconnect.dev/errors/unauthorized");
    });

    const cases: Array<[string, string, number]> = [
      ["wrong signature", token({}, { key: otherKey }), 401],
      ["unknown key", token({}, { kid: "nope" }), 401],
      ["wrong alg", token({}, { alg: "HS256" }), 401],
      ["wrong audience", token({ aud: "web-admin" }), 401],
      ["wrong issuer", token({ iss: "evil" }), 401],
      ["expired", token({ iat: Math.floor(Date.now() / 1000) - 600, exp: Math.floor(Date.now() / 1000) - 300 }), 401],
      ["lifetime over 5 minutes", token({ exp: Math.floor(Date.now() / 1000) + 3600 }), 401],
      ["other tenant", token({ tid: T2 }), 403],
      ["agent role", token({ roles: ["agent"] }), 403],
    ];
    for (const [name, tok, status] of cases)
      it(`rejects ${name}`, async () => {
        assert.equal((await call("POST", "/validate", { flow: menuFlow() }, tok)).status, status);
      });

    it("lets a platform admin act on any tenant", async () => {
      assert.equal((await call("POST", "/validate", { flow: menuFlow() }, token({ tid: undefined, roles: ["platform_admin"] }), T2)).status, 200);
    });

    it("lets developers draft but not publish", async () => {
      const dev = token({ roles: ["developer"] });
      const created = await call("POST", "/flows", { name: "dev flow", definition: menuFlow() }, dev);
      assert.equal(created.status, 201);
      const pub = await call("POST", `/flows/${created.body.id}/publish`, { version: 1 }, dev);
      assert.equal(pub.status, 403);
    });
  });

  it("validates, simulates, tests and diffs", async () => {
    const v = await call("POST", "/validate", { flow: menuFlow() });
    assert.equal(v.status, 200);
    assert.equal(v.body.ok, true);
    const s = await call("POST", "/simulate", { flow: menuFlow(), scenario: { now: OPEN, events: [{ dtmf: "1" }] } });
    assert.equal(s.body.target, "queue:sales");
    const bad = menuFlow();
    delete (bad as Partial<typeof bad>).emergency;
    const s2 = await call("POST", "/simulate", { flow: bad, scenario: { events: [] } });
    assert.equal(s2.status, 422);
    assert.equal(s2.body.validation.ok, false);
    const t = await call("POST", "/test", { flow: { ...menuFlow(), tests: [{ name: "a", scenario: { now: OPEN, events: [{ dtmf: "2" }] }, expect: { target: "queue:support" } }] } });
    assert.equal(t.body.passed, 1);
    const d = await call("POST", "/diff", { from: menuFlow(), to: { ...menuFlow(), nodes: menuFlow().nodes.slice(0, -1) } });
    assert.deepEqual(d.body.nodes_removed, ["bye"]);
  });

  it("generates a flow from a prompt", async () => {
    const r = await call("POST", "/generate", { prompt: "Press 1 for sales, press 2 for support. After hours offer a callback." });
    assert.equal(r.status, 200);
    assert.equal(r.body.validation.ok, true);
    assert.equal(r.body.test_run.failed, 0);
    assert.equal((await call("POST", "/generate", { prompt: "" })).status, 400);
  });

  it("refuses bad bodies", async () => {
    const res = await fetch(`${base}/api/v1/tenants/${T1}/ivr/validate`, { method: "POST", headers: { authorization: `Bearer ${token()}`, "content-type": "text/plain" }, body: "x" });
    assert.equal(res.status, 415);
    const res2 = await fetch(`${base}/api/v1/tenants/${T1}/ivr/validate`, { method: "POST", headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" }, body: "{not json" });
    assert.equal(res2.status, 400);
    assert.equal((await call("GET", "/flows", undefined, token(), "not-a-uuid")).status, 404);
    assert.equal((await call("PUT", "/flows")).status, 405);
  });

  it("stores versions, blocks invalid publishes, publishes and rolls back", async () => {
    events.sent.length = 0;
    const created = await call("POST", "/flows", { name: "Main line", definition: menuFlow() });
    assert.equal(created.status, 201);
    const id = created.body.id as string;
    assert.equal(created.body.latest_version, 1);
    assert.equal(created.body.version.validation.ok, true);
    assert.equal((await call("POST", "/flows", { name: "Main line" })).status, 409);

    // v2: broken
    const broken = menuFlow();
    (broken.nodes[3] as CollectDtmfNode).on_failure = "ghost";
    const v2 = await call("POST", `/flows/${id}/versions`, { definition: broken });
    assert.equal(v2.status, 201);
    assert.equal(v2.body.version, 2);
    assert.equal(v2.body.validation_ok, false);
    assert.equal(v2.body.change_summary, "1 node changed, 2 edges changed");
    const blocked = await call("POST", `/flows/${id}/publish`, { version: 2 });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.code, "flow_invalid");

    // v3: valid but its stored test fails
    const failing = { ...menuFlow(), tests: [{ name: "wrong", scenario: { now: OPEN, events: [{ dtmf: "1" }] }, expect: { target: "queue:support" } }] };
    await call("POST", `/flows/${id}/versions`, { definition: failing });
    const blocked2 = await call("POST", `/flows/${id}/publish`, { version: 3 });
    assert.equal(blocked2.status, 422);
    assert.equal(blocked2.body.code, "flow_tests_failed");

    // Publish v1, then v4, then roll back to v1.
    assert.equal((await call("POST", `/flows/${id}/publish`, { version: 1 })).body.published_version, 1);
    await call("POST", `/flows/${id}/versions`, { definition: { ...menuFlow(), name: "v4" } });
    const p4 = await call("POST", `/flows/${id}/publish`, {});
    assert.equal(p4.body.published_version, 4);
    const rb = await call("POST", `/flows/${id}/publish`, { version: 1 });
    assert.equal(rb.body.published_version, 1);

    const published = events.sent.filter((e) => e.event.type === "zc.ivr.flow.published");
    assert.equal(published.length, 3);
    const last = published.at(-1)!;
    assert.equal(last.subject, `zc.${T1}.ivr.flow.published`);
    assert.equal(last.event.tenantid, T1);
    assert.equal(last.event.specversion, "1.0");
    assert.match(last.event.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(last.event.data, { flow_id: id, name: "Main line", version: 1, previous_version: 4, rollback: true, published_by: "user-1" });

    const versions = await call("GET", `/flows/${id}/versions`);
    assert.deepEqual(versions.body.items.map((v: { version: number }) => v.version), [4, 3, 2, 1]);
    assert.equal(versions.body.items[0].definition, undefined);
    const diff = await call("GET", `/flows/${id}/versions/4/diff?against=1`);
    assert.deepEqual(diff.body.settings_changed, ["name"]);

    // Tenant isolation: T2 cannot see T1's flow.
    const other = token({ tid: T2 });
    assert.equal((await call("GET", `/flows/${id}`, undefined, other, T2)).status, 404);
    assert.equal((await call("GET", "/flows", undefined, other, T2)).body.items.length, 0);
  });

  it("pages, searches, renames and deletes", async () => {
    for (const n of ["alpha", "beta", "gamma"]) await call("POST", "/flows", { name: `page-${n}` });
    const p1 = await call("GET", "/flows?limit=2&q=page-");
    assert.equal(p1.body.items.length, 2);
    const p2 = await call("GET", `/flows?limit=2&q=page-&cursor=${p1.body.next_cursor}`);
    assert.deepEqual(p2.body.items.map((f: { name: string }) => f.name), ["page-gamma"]);
    assert.equal(p2.body.next_cursor, null);
    assert.equal((await call("GET", "/flows?cursor=garbage")).status, 400);
    const id = p2.body.items[0].id;
    assert.equal((await call("PATCH", `/flows/${id}`, { name: "page-delta" })).body.name, "page-delta");
    assert.equal((await call("DELETE", `/flows/${id}`)).status, 204);
    assert.equal((await call("GET", `/flows/${id}`)).status, 404);
  });
});

describe("dev-insecure auth", () => {
  it("acts as tenant admin without a token", async () => {
    const server = createApp({ store: new MemoryFlowStore(), events: new MemoryPublisher(), generator: new MockFlowGenerator(), devInsecureAuth: true, log: () => {} });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = await fetch(`${base}/api/v1/tenants/${T1}/ivr/flows`);
    assert.equal(r.status, 200);
    assert.match(await (await fetch(`${base}/studio/`)).text(), /data-dev-auth="true"/);
    server.close();
  });
});
