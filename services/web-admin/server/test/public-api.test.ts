import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { ApiKeyAuth, CACHE_MS, hasScope, KEY_RE, newKey } from "../src/public/keys.js";
import { REGISTERED } from "../src/public/api.js";
import { renderDocs, markdown } from "../src/public/docs.js";
import { PUBLIC_SPEC } from "../src/public/spec.gen.js";
// @ts-expect-error plain ES module script without types
import { render, SOURCE, TARGET } from "../scripts/gen-public-spec.mjs";

/**
 * Public API (build plan P3-13, migration 085, ADR 0028): API keys with scopes and limits, callback
 * requests from an outside script, revocation within 60 seconds, the developer portal rendered from
 * openapi-public.json, and every answer checked against that same OpenAPI document.
 */

type Json = Record<string, any>;

/** Checks a value against the subset of JSON Schema the public spec uses; returns the first problem. */
function check(schema: Json, v: unknown, path = "$"): string | null {
  if (schema.$ref) return check(schema.$ref.replace(/^#\//, "").split("/").reduce((o: Json, k: string) => o[k], PUBLIC_SPEC), v, path);
  for (const part of schema.allOf ?? []) {
    const e = check(part, v, path);
    if (e) return e;
  }
  const types: string[] = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : [];
  const actual = v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" && Number.isInteger(v) ? "integer" : typeof v;
  if (types.length && !types.some((t) => t === actual || (t === "number" && actual === "integer"))) return `${path}: ${actual} is not ${types.join("|")}`;
  if (schema.enum && !schema.enum.includes(v)) return `${path}: ${String(v)} not in enum`;
  if (schema.const !== undefined && schema.const !== v) return `${path}: not ${schema.const}`;
  if (actual === "object") {
    for (const r of schema.required ?? []) if (!(r in (v as Json))) return `${path}.${r}: missing`;
    for (const [k, s] of Object.entries(schema.properties ?? {})) {
      if (k in (v as Json)) { const e = check(s as Json, (v as Json)[k], `${path}.${k}`); if (e) return e; }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(v as Json)) if (!(k in (schema.properties ?? {}))) return `${path}.${k}: not in schema`;
    }
  }
  if (actual === "array" && schema.items) {
    for (let i = 0; i < (v as unknown[]).length; i++) { const e = check(schema.items, (v as unknown[])[i], `${path}[${i}]`); if (e) return e; }
  }
  return null;
}

/** The documented schema for an answer: operation by method and path, then status and content type. */
function responseSchema(method: string, path: string, status: number): Json | null {
  const op = PUBLIC_SPEC.paths[path]?.[method];
  if (!op) throw new Error(`${method} ${path} is not in openapi-public.json`);
  let r = op.responses[String(status)];
  if (!r) throw new Error(`${method} ${path} answered ${status}, which openapi-public.json does not list`);
  if (r.$ref) r = r.$ref.replace(/^#\//, "").split("/").reduce((o: Json, k: string) => o[k], PUBLIC_SPEC);
  const c = r.content?.["application/json"] ?? r.content?.["application/problem+json"];
  return c?.schema ?? null;
}

describe("public API spec and portal (no database)", () => {
  it("spec.gen.ts is generated from openapi-public.json", () => {
    expect(readFileSync(TARGET, "utf8")).toBe(render(readFileSync(SOURCE, "utf8")));
  });

  it("the portal shows every operation, webhook and the signature check", () => {
    const html = renderDocs(PUBLIC_SPEC);
    for (const item of Object.values(PUBLIC_SPEC.paths) as Json[]) {
      for (const op of Object.values(item) as Json[]) expect(html).toContain(op.summary);
    }
    for (const name of Object.keys(PUBLIC_SPEC.webhooks)) expect(html).toContain(name);
    expect(html).toContain("webhook-signature");
    expect(html).toContain("timingSafeEqual");
    expect(html).not.toMatch(/<script/i);
    expect(markdown("a `<b>` **c**\n\n```\nx < y\n```\n- one\n- two")).toBe(
      "<p>a <code>&lt;b&gt;</code> <strong>c</strong></p>\n<pre><code>x &lt; y</code></pre>\n<ul><li>one</li><li>two</li></ul>");
  });

  it("keys look right and write scopes imply read", () => {
    const k = newKey();
    expect(k.key).toMatch(KEY_RE);
    expect(k.key).toContain(k.prefix);
    expect(k.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(hasScope(["callbacks:write"], "callbacks:read")).toBe(true);
    expect(hasScope(["callbacks:read"], "callbacks:write")).toBe(false);
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

suite("public API with API keys (P3-13)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  const PW = "Public-Api-Passw0rd!";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [tid, email, roles] of [
      [acme, "admin@acme.test", ["tenant_admin"]], [acme, "dev@acme.test", ["developer"]], [acme, "agent@acme.test", ["agent"]],
      [globex, "admin@globex.test", ["tenant_admin"]],
    ] as const) {
      expect((await root.post(`/tenants/${tid}/users`, { email, display_name: email, roles, password: PW })).status).toBe(201);
    }
    await dbi.admin.query("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'support', 'Support', '8001')", [acme]);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  // Sign in once per user: sign-ins are rate limited.
  const signedIn = new Map<string, ReturnType<typeof client>>();
  const as = async (email: string) => {
    if (signedIn.has(email)) return signedIn.get(email)!;
    const c = client(h.app);
    expect((await c.login(email, PW)).status).toBe(200);
    signedIn.set(email, c);
    return c;
  };
  /** A call with an API key only: no cookie, no X-Requested-With. Checks the answer against the spec. */
  const call = async (key: string | null, method: string, path: string, body?: unknown, specPath?: string) => {
    const res = await h.app.inject({
      method: method as any, url: `/api/public/v1${path}`,
      headers: key ? { authorization: `Bearer ${key}` } : {},
      ...(body !== undefined ? { payload: body as any } : {}),
    });
    const json = res.body ? JSON.parse(res.body) : null;
    const sp = specPath ?? path.split("?")[0]!.replace(/\/[0-9a-f-]{36}/, "/{callback_id}");
    const schema = responseSchema(method.toLowerCase(), sp, res.statusCode);
    if (schema) expect(check(schema, json), `${method} ${path} ${res.statusCode}`).toBeNull();
    return { status: res.statusCode, body: json, headers: res.headers };
  };
  const makeKey = async (c: Awaited<ReturnType<typeof as>>, tid: string, body: Json) => {
    const r = await c.post(`/tenants/${tid}/api-keys`, body);
    expect(r.status).toBe(201);
    return r.body as Json & { key: string; id: string };
  };

  it("every key route is documented and every documented operation exists", () => {
    const documented = Object.entries(PUBLIC_SPEC.paths).flatMap(([path, item]) => Object.keys(item as Json).map((method) => ({ method, path })));
    const sort = (xs: Array<{ method: string; path: string }>) => xs.map((x) => `${x.method} ${x.path}`).sort();
    expect(sort(REGISTERED)).toEqual(sort(documented));
  });

  it("portal and OpenAPI document are served without a key or session", async () => {
    const d = await h.app.inject({ method: "GET", url: "/api/public/docs" });
    expect(d.statusCode).toBe(200);
    expect(d.headers["content-type"]).toContain("text/html");
    expect(d.body).toContain("Ask for a callback");
    const o = await h.app.inject({ method: "GET", url: "/api/public/v1/openapi.json" });
    expect(JSON.parse(o.body)).toEqual(JSON.parse(readFileSync(SOURCE, "utf8")));
    expect(o.headers["zenconnect-api-version"]).toBe("1");
  });

  it("administrators and developers manage keys; agents cannot; the key is shown once", async () => {
    const admin = await as("admin@acme.test");
    const dev = await as("dev@acme.test");
    const agent = await as("agent@acme.test");
    expect((await agent.post(`/tenants/${acme}/api-keys`, { name: "x", scopes: ["callbacks:read"] })).status).toBe(403);
    expect((await agent.get(`/tenants/${acme}/api-keys`)).status).toBe(403);
    expect((await admin.post(`/tenants/${acme}/api-keys`, { name: "x", scopes: ["calls:delete"] })).status).toBe(422);
    const k = await makeKey(dev, acme, { name: "Website form", scopes: ["callbacks:write"], rate_per_minute: 60 });
    expect(k.key).toMatch(KEY_RE);
    expect(k.status).toBe("active");
    const list = (await admin.get(`/tenants/${acme}/api-keys`)).body.items as Json[];
    const row = list.find((x) => x.id === k.id)!;
    expect(row.name).toBe("Website form");
    expect(JSON.stringify(list)).not.toContain(KEY_RE.exec(k.key)![2]);
    expect(row).not.toHaveProperty("secret_sha256");
    expect(row).not.toHaveProperty("key");
    // Another company sees none of it.
    const g = await as("admin@globex.test");
    expect((await g.get(`/tenants/${globex}/api-keys`)).body.items).toEqual([]);
    expect((await g.post(`/tenants/${acme}/api-keys/${k.id}/revoke`, {})).status).toBe(404);
    const aud = await dbi.admin.query("SELECT action FROM audit_log WHERE tenant_id = $1 AND target = $2", [acme, k.id]);
    expect(aud.rows.map((r) => r.action)).toContain("api_key.created");
  });

  it("an outside script creates a callback; retries are safe; scopes and companies are enforced", async () => {
    const admin = await as("admin@acme.test");
    const w = await makeKey(admin, acme, { name: "CRM", scopes: ["callbacks:write"] });
    const r = await makeKey(admin, acme, { name: "Reader", scopes: ["callbacks:read"] });
    const gk = await makeKey(await as("admin@globex.test"), globex, { name: "Globex", scopes: ["callbacks:write"] });

    const me = await call(w.key, "GET", "/me");
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ key_id: w.id, company_id: acme, scopes: ["callbacks:write"], api_version: "1" });

    const before = h.events.length;
    const body = { phone: "+999555010203", name: "Sample Customer", queue_number: "8001", note: "Order ZC100004", external_ref: "form-1" };
    const c1 = await call(w.key, "POST", "/callbacks", body);
    expect(c1.status).toBe(201);
    expect(c1.body).toMatchObject({ phone: "+999555010203", status: "requested", external_ref: "form-1" });
    expect(Number(c1.headers["x-ratelimit-limit"])).toBe(120);
    const ev = h.events.slice(before).filter((e) => e.type === "zc.callback.requested");
    expect(ev).toHaveLength(1);
    expect(ev[0]!.subject).toBe(`zc.${acme}.callback.requested`);
    expect(ev[0]!.data).toMatchObject({ callback_id: c1.body.id, phone: "+999555010203", source: "public_api", api_key_id: w.id });

    // Same external_ref: the first request again, no second event.
    const c2 = await call(w.key, "POST", "/callbacks", body);
    expect(c2.status).toBe(200);
    expect(c2.body.id).toBe(c1.body.id);
    expect(h.events.slice(before).filter((e) => e.type === "zc.callback.requested")).toHaveLength(1);

    // Field errors, unknown queue.
    const bad = await call(w.key, "POST", "/callbacks", { phone: "0555", queue_number: "9999" });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map((e: Json) => e.field)).toContain("phone");
    expect((await call(w.key, "POST", "/callbacks", { phone: "+999555010204", queue_number: "9999" })).body.errors[0].field).toBe("queue_number");
    expect((await call(w.key, "POST", "/callbacks", { phone: "+999555010204", extra: 1 })).status).toBe(422);

    // Read scope: may read, may not write.
    expect((await call(r.key, "POST", "/callbacks", { phone: "+999555010205" })).status).toBe(403);
    expect((await call(r.key, "GET", `/callbacks/${c1.body.id}`)).body.id).toBe(c1.body.id);
    // Write implies read.
    expect((await call(w.key, "GET", `/callbacks/${c1.body.id}`)).status).toBe(200);
    // Another company's key cannot see it.
    expect((await call(gk.key, "GET", `/callbacks/${c1.body.id}`)).status).toBe(404);
    expect((await call(gk.key, "GET", "/callbacks")).body.items).toEqual([]);

    // Paging.
    for (let i = 0; i < 3; i++) expect((await call(w.key, "POST", "/callbacks", { phone: `+99955501030${i}` })).status).toBe(201);
    const p1 = await call(r.key, "GET", "/callbacks?limit=3", undefined, "/callbacks");
    expect(p1.body.items).toHaveLength(3);
    expect(p1.body.next_cursor).toBeTruthy();
    const p2 = await call(r.key, "GET", `/callbacks?limit=3&cursor=${p1.body.next_cursor}`, undefined, "/callbacks");
    expect(p2.body.items.map((x: Json) => x.id)).toEqual([c1.body.id]);
    expect(p2.body.next_cursor).toBeNull();
    expect((await call(r.key, "GET", "/callbacks?status=maybe", undefined, "/callbacks")).status).toBe(422);

    // Cancel, twice.
    const x1 = await call(w.key, "POST", `/callbacks/${c1.body.id}/cancel`);
    expect(x1.body.status).toBe("cancelled");
    const x2 = await call(w.key, "POST", `/callbacks/${c1.body.id}/cancel`);
    expect(x2.status).toBe(200);
    expect(h.events.slice(before).filter((e) => e.type === "zc.callback.cancelled")).toHaveLength(1);
    await dbi.admin.query("UPDATE api_callback_requests SET status = 'completed' WHERE phone = '+999555010300'");
    const done = (await call(r.key, "GET", "/callbacks?status=completed", undefined, "/callbacks")).body.items[0];
    expect((await call(w.key, "POST", `/callbacks/${done.id}/cancel`)).status).toBe(409);

    const aud = await dbi.admin.query("SELECT action, actor_user_id, detail FROM audit_log WHERE tenant_id = $1 AND target = $2 ORDER BY id", [acme, c1.body.id]);
    expect(aud.rows.map((x) => x.action)).toEqual(["api.callback.requested", "api.callback.cancelled"]);
    expect(aud.rows[0].actor_user_id).toBeNull();
    expect(aud.rows[0].detail.api_key_id).toBe(w.id);
    // last_used_at was noted.
    const used = await dbi.admin.query("SELECT last_used_at FROM api_keys WHERE id = $1", [w.id]);
    expect(used.rows[0].last_used_at).not.toBeNull();
  });

  it("no key, a wrong key and a malformed key are refused", async () => {
    const admin = await as("admin@acme.test");
    const k = await makeKey(admin, acme, { name: "Good", scopes: ["callbacks:read"] });
    const none = await call(null, "GET", "/me");
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toContain("Bearer");
    const wrong = k.key.slice(0, -4) + (k.key.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect((await call(wrong, "GET", "/me")).status).toBe(401);
    expect((await call("zck_nothing", "GET", "/me")).status).toBe(401);
    // A browser session is not a key: the cookie is ignored.
    const res = await h.app.inject({ method: "GET", url: "/api/public/v1/me", headers: admin.headers() });
    expect(res.statusCode).toBe(401);
  });

  it("a revoked key stops at once here and within 60 seconds on every other instance", async () => {
    const admin = await as("admin@acme.test");
    const k = await makeKey(admin, acme, { name: "Revoke me", scopes: ["callbacks:read"] });
    let t = Date.now();
    const other = new ApiKeyAuth(h.db, () => t); // another web-admin instance with its own cache
    expect((await other.verify(k.key)).ok).toBe(true);
    expect((await call(k.key, "GET", "/me")).status).toBe(200);

    const rv = await admin.post(`/tenants/${acme}/api-keys/${k.id}/revoke`, {});
    expect(rv.status).toBe(200);
    expect(rv.body.status).toBe("revoked");
    const gone = await call(k.key, "GET", "/me");
    expect(gone.status).toBe(401);
    expect(gone.body.detail).toContain("revoked");

    t += CACHE_MS - 1000;
    expect((await other.verify(k.key)).ok).toBe(true); // still cached there
    t += 2000;
    expect(await other.verify(k.key)).toEqual({ ok: false, reason: "revoked" });
    expect(CACHE_MS).toBeLessThanOrEqual(60_000);
    // Revoking again answers the same; a revoked key cannot be changed.
    expect((await admin.post(`/tenants/${acme}/api-keys/${k.id}/revoke`, {})).status).toBe(200);
    expect((await admin.patch(`/tenants/${acme}/api-keys/${k.id}`, { name: "again" })).status).toBe(409);
  });

  it("an expired key stops working", async () => {
    const admin = await as("admin@acme.test");
    const k = await makeKey(admin, acme, { name: "Short", scopes: ["callbacks:read"], expires_in_days: 1 });
    let t = Date.now();
    const auth = new ApiKeyAuth(h.db, () => t);
    expect((await auth.verify(k.key)).ok).toBe(true);
    t += 86_400_000 + 1000;
    expect(await auth.verify(k.key)).toEqual({ ok: false, reason: "expired" });
  });

  it("each key has its own limit per minute", async () => {
    const admin = await as("admin@acme.test");
    const k = await makeKey(admin, acme, { name: "Slow", scopes: ["callbacks:read"], rate_per_minute: 3 });
    const other = await makeKey(admin, acme, { name: "Other", scopes: ["callbacks:read"] });
    const got: number[] = [];
    for (let i = 0; i < 4; i++) got.push((await call(k.key, "GET", "/me")).status);
    // A new minute may start between calls; then the 4th is allowed too.
    const last = await call(k.key, "GET", "/me");
    expect(got.slice(0, 3)).toEqual([200, 200, 200]);
    const limited = got[3] === 429 ? got[3] : last.status;
    expect(limited).toBe(429);
    const r = await call(k.key, "GET", "/me");
    if (r.status === 429) {
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
      expect(r.headers["x-ratelimit-remaining"]).toBe("0");
    }
    expect((await call(other.key, "GET", "/me")).status).toBe(200);
    // Raising the limit takes effect at once on this instance.
    expect((await admin.patch(`/tenants/${acme}/api-keys/${k.id}`, { rate_per_minute: 100 })).body.rate_per_minute).toBe(100);
    expect((await call(k.key, "GET", "/me")).status).toBe(200);
  });
});
