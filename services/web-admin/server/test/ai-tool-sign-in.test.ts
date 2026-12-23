import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL } from "./helpers.js";
import { ClientDocs, clientHost, readClient, redirectMatches, redirectTarget } from "../src/public/client-docs.js";
import { HOST_RE, isPublicAddress, publicGet, publicLookup } from "../src/lib/public-fetch.js";
import { seeded, type Seeded } from "./public-seed.js";

// Plan phase 6, ADR 0175: AI tools that sign in with OAuth. The AI tool here is a stand-in with made-up addresses.
type Json = Record<string, any>;
const suite = ADMIN_URL ? describe : describe.skip;
const SITE = "https://phone.example.test";
const MCP = `${SITE}/api/public/mcp`;
const TOOL = "https://tool.example.com/oauth/client.json";
const BACK = "https://tool.example.com/oauth/return";
const DOC = { client_id: TOOL, client_name: "Sample  Chat\u202e tool", redirect_uris: [BACK, "http://127.0.0.1/return"], token_endpoint_auth_method: "none" };

describe("who an AI tool says it is", () => {
  it("takes a plain https address of a document as the client id, and nothing that could be written two ways", () => {
    expect(clientHost(TOOL)).toBe("tool.example.com");
    for (const bad of ["", "tool", "http://tool.example.com/c.json", "https://tool.example.com", "https://tool.example.com/", "https://tool.example.com:8443/c.json",
      "https://TOOL.example.com/c.json", "https://u:p@tool.example.com/c.json", "https://tool.example.com/c.json?x=1", "https://tool.example.com/c.json#x", "https://tool.example.com/a/../c.json",
      "https://127.0.0.1/c.json", "https://[::1]/c.json", "https://localhost/c.json", "https://2130706433/c.json", "https://tool.example.com./c.json"]) {
      expect(clientHost(bad), bad).toBeNull();
    }
  });

  it("checks the document", () => {
    const read = (change: Json) => readClient(TOOL, "tool.example.com", JSON.stringify({ ...DOC, ...change }));
    expect(read({})).toEqual({ client_id: TOOL, host: "tool.example.com", name: "Sample Chat tool", redirect_uris: DOC.redirect_uris });
    // A tool that prefers a signed client but can also do without is fine.
    expect(read({ token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["private_key_jwt", "none"] }).name).toBe("Sample Chat tool");
    expect(read({ redirect_uris: ["javascript:alert(1)", BACK] }).redirect_uris).toEqual([BACK]);
    for (const bad of [{ client_id: `${TOOL}x` }, { client_name: undefined }, { client_name: " \n" }, { redirect_uris: [] }, { redirect_uris: ["http://tool.example.com/return"] },
      { client_secret: "x" }, { token_endpoint_auth_method: "private_key_jwt" }]) {
      expect(() => read(bad), JSON.stringify(bad)).toThrow(/did not say properly/);
    }
    for (const text of ["<html>", "[]", "null"]) expect(() => readClient(TOOL, "tool.example.com", text)).toThrow(/not JSON/);
  });

  it("returns answers only to a listed address; a program on the same computer may choose its port", () => {
    expect(redirectMatches(BACK, BACK)).toBe(true);
    for (const other of [`${BACK}/`, `${BACK}?x=1`, "https://tool.example.com.evil.example/oauth/return", "https://tool.example.com:444/oauth/return"]) expect(redirectMatches(BACK, other), other).toBe(false);
    expect(redirectMatches("http://127.0.0.1/return", "http://127.0.0.1:51234/return")).toBe(true);
    expect(redirectMatches("http://127.0.0.1/return", "http://127.0.0.1:51234/other")).toBe(false);
    expect(redirectMatches("http://127.0.0.1/return", "http://localhost:51234/return")).toBe(false);
    for (const bad of ["http://tool.example.com/x", "javascript:alert(1)", "data:text/html,x", "sampletool://return", "https://a@tool.example.com/", `${BACK}#x`]) expect(redirectTarget(bad), bad).toBeNull();
  });

  it("never reads from the company's own network", async () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.8.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "x"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    expect(isPublicAddress("8.8.8.8") && isPublicAddress("2606:4700::1111")).toBe(true);
    const ask = (found: string[], all: boolean) => new Promise((ok) => publicLookup(async () => found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })))("x.example.com", { all }, (e, a) => ok(e ? "refused" : a)));
    expect(await ask(["8.8.8.8"], false)).toBe("8.8.8.8");
    expect(await ask(["8.8.8.8"], true)).toEqual([{ address: "8.8.8.8", family: 4 }]);
    expect(await ask(["8.8.8.8", "10.0.0.1"], true)).toBe("refused");
    expect(await ask([], true)).toBe("refused");
    for (const url of ["http://tool.example.com/c", "https://127.0.0.1/c", "https://tool.example.com:8443/c", "https://u@tool.example.com/c"]) await expect(publicGet(url, { bytes: 10, ms: 100 }), url).rejects.toThrow("not a public https address");
    // The check happens on the connection itself, so a name that points inside is refused there.
    await expect(publicGet("https://inside.example.com/c", { bytes: 10, ms: 1000 }, publicLookup(async () => [{ address: "127.0.0.1", family: 4 }]))).rejects.toThrow("not a public address");
    expect(["chatgpt.com", "a-b.example.co.uk", "xn--bcher-kva.example"].every((h) => HOST_RE.test(h))).toBe(true);
    expect(["localhost", "1.2.3.4", "-a.example", "a..example", "example.com.", "a_b.example"].some((h) => HOST_RE.test(h))).toBe(false);
  });

  it("keeps a document only as long as its maker allows", async () => {
    let asked = 0, t = 0;
    const docs = (maxAgeSeconds: number) => new ClientDocs(async () => { asked++; return { status: 200, body: JSON.stringify(DOC), maxAgeSeconds }; }, () => t);
    const keep = docs(60);
    await keep.load(TOOL, "tool.example.com"); await keep.load(TOOL, "tool.example.com");
    expect(asked).toBe(1);
    t = 61_000; await keep.load(TOOL, "tool.example.com");
    expect(asked).toBe(2);
    const never = docs(0);
    await never.load(TOOL, "tool.example.com"); await never.load(TOOL, "tool.example.com");
    expect(asked).toBe(4);
    await expect(new ClientDocs(async () => { throw new Error("ECONNREFUSED 10.0.0.1"); }).load(TOOL, "tool.example.com")).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining("10.0.0.1") });
  });
});

suite("an AI tool signs in with OAuth", () => {
  let s: Seeded;
  let doc: Json = DOC;
  const asked: string[] = [];
  beforeAll(async () => {
    s = await seeded({ publicUrl: SITE, aiClients: new ClientDocs(async (url) => { asked.push(url); return { status: 200, body: JSON.stringify(doc), maxAgeSeconds: 0 }; }) });
  }, 120_000);
  afterAll(() => s?.close());

  const admin = () => s.as("admin@acme.test");
  const at = (tid = s.acme) => `/tenants/${tid}/ai-tool-sign-in`;
  const raw = async (method: "GET" | "POST", url: string, headers: Record<string, string> = {}, payload?: string) => {
    const r = await s.h.app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });
    return { status: r.statusCode, headers: r.headers, body: (r.body ? JSON.parse(r.body) : null) as Json };
  };
  const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    raw("POST", `/api/public/oauth/${path}`, { "content-type": "application/x-www-form-urlencoded", ...headers }, new URLSearchParams(fields).toString());
  const mcp = (token: string | null, method = "tools/list", params: Json = {}) =>
    raw("POST", "/api/public/mcp", { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", accept: "application/json, text/event-stream" }, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));

  /** What the AI tool puts in the address it opens, with its own secret half. */
  const ask = (change: Json = {}) => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, request: { response_type: "code", client_id: TOOL, redirect_uri: BACK, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: MCP, state: "st&1", ...change } as Json };
  };
  const approve = async (a = ask(), choice: Json = {}, email = "admin@acme.test", tid = s.acme) => {
    const r = await (await s.as(email)).post(`${at(tid)}/approve`, { ...a.request, name: "Sample chat", allowed: ["list_queues", "find_people"], expires_in_days: 90, ...choice });
    const back = r.status === 200 ? new URL(r.body.redirect_to) : null;
    return { ...r, back, code: back?.searchParams.get("code") ?? "", verifier: a.verifier };
  };
  const exchange = (p: { code: string; verifier: string }, change: Record<string, string> = {}) =>
    form("token", { grant_type: "authorization_code", code: p.code, code_verifier: p.verifier, client_id: TOOL, redirect_uri: BACK, resource: MCP, ...change });
  const connect = async () => (await exchange(await approve())).body as { access_token: string; refresh_token: string; expires_in: number };
  const refresh = (token: string, change: Record<string, string> = {}) => form("token", { grant_type: "refresh_token", refresh_token: token, client_id: TOOL, resource: MCP, ...change });

  it("is off until an administrator switches it on, and nothing shows that it exists", async () => {
    for (const url of ["/.well-known/oauth-protected-resource/api/public/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) expect((await raw("GET", url)).status, url).toBe(404);
    expect((await form("token", { grant_type: "refresh_token" })).status).toBe(404);
    expect((await form("revoke", { token: "x" })).status).toBe(404);
    expect((await mcp(null)).headers["www-authenticate"]).toBe('Bearer realm="zenconnect"');
    const a = await admin();
    expect((await a.get(at())).body).toEqual({ enabled: false, client_hosts: [], address: SITE });
    expect((await a.post(`${at()}/check`, ask().request)).body.code).toBe("sign_in_off");
    expect((await approve()).body.code).toBe("sign_in_off");
    expect(asked).toEqual([]);
  });

  it("only an administrator switches it on, for the makers they name", async () => {
    const on = { enabled: true, client_hosts: ["Tool.example.com", "tool.example.com"] };
    const dev = await s.as("dev@acme.test");
    for (const r of [await dev.get(at()), await dev.put(at(), on), await dev.post(`${at()}/check`, ask().request), await dev.post(`${at()}/approve`, {})]) expect(r.status).toBe(403);
    expect((await (await s.as("admin@globex.test")).put(at(), on)).status).toBe(404);
    const a = await admin();
    for (const client_hosts of [[], ["https://tool.example.com"], ["localhost"], ["10.0.0.1"], ["*.example.com"]]) expect((await a.put(at(), { enabled: true, client_hosts })).status, client_hosts[0]).toBe(422);
    expect((await a.put(at(), on)).body).toEqual({ enabled: true, client_hosts: ["tool.example.com"], address: SITE });
    expect((await s.dbi.admin.query("SELECT detail FROM audit_log WHERE action = 'ai_tool.sign_in_changed'")).rows[0].detail).toMatchObject({ enabled: true, client_hosts: ["tool.example.com"] });
  });

  it("tells an AI tool where to sign in", async () => {
    const r = await mcp(null);
    expect(r.status).toBe(401);
    const where = /resource_metadata="([^"]+)"/.exec(String(r.headers["www-authenticate"]))![1]!;
    expect(r.headers["www-authenticate"]).toContain('scope="ai_tools"');
    expect((await raw("GET", new URL(where).pathname)).body).toMatchObject({ resource: MCP, authorization_servers: [SITE], scopes_supported: ["ai_tools"] });
    expect((await raw("GET", "/.well-known/oauth-authorization-server")).body).toMatchObject({
      issuer: SITE, authorization_endpoint: `${SITE}/connect-ai-tool`, token_endpoint: `${SITE}/api/public/oauth/token`, code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    });
    // The REST API says nothing of it: these tokens are not for it.
    expect((await raw("GET", "/api/public/v1/me")).headers["www-authenticate"]).toBe('Bearer realm="zenconnect"');
  });

  it("shows the administrator who asks and where the answer goes", async () => {
    const r = await (await admin()).post(`${at()}/check`, ask().request);
    expect(r.body).toMatchObject({ name: "Sample Chat tool", from: "tool.example.com", returns_to: "tool.example.com", this_computer: false, problem: null });
    expect(r.body.cancel_url).toBe(`${BACK}?error=access_denied&state=st%261&iss=${encodeURIComponent(SITE)}`);
    expect(r.body.permissions.map((p: Json) => p.kind)).toContain("personal");
    expect((await (await admin()).post(`${at()}/check`, ask({ redirect_uri: "http://127.0.0.1:50123/return" }).request)).body).toMatchObject({ returns_to: "127.0.0.1", this_computer: true });
  });

  it("sends nobody to an address the AI tool's maker did not list", async () => {
    const a = await admin();
    const cases: Array<[Json, string]> = [
      [{ client_id: undefined }, "bad_ai_tool"], [{ client_id: "https://other.example.com/c.json" }, "ai_tool_not_listed"],
      [{ redirect_uri: "https://evil.example/return" }, "bad_return_address"], [{ redirect_uri: undefined }, "bad_return_address"], [{ redirect_uri: "javascript:alert(1)" }, "bad_return_address"],
    ];
    asked.length = 0;
    for (const [change, code] of cases) for (const path of ["check", "approve"]) {
      const r = await a.post(`${at()}/${path}`, { ...ask(change).request, name: "x", allowed: ["list_queues"], expires_in_days: 90 });
      expect(r.body.code, `${path} ${JSON.stringify(change)}`).toBe(code);
      expect(JSON.stringify(r.body)).not.toContain("redirect_to");
    }
    expect(new Set(asked)).toEqual(new Set([TOOL])); // a maker that is not listed is not even contacted
    doc = { ...DOC, client_id: "https://tool.example.com/other.json" };
    expect((await a.post(`${at()}/check`, ask().request)).body.code).toBe("ai_tool_unreadable");
    doc = DOC;
  });

  it("refuses a request without PKCE, of another kind or for another server, and tells the tool", async () => {
    const a = await admin();
    for (const [change, error] of [[{ code_challenge: undefined }, "invalid_request"], [{ code_challenge_method: "plain" }, "invalid_request"], [{ response_type: "token" }, "unsupported_response_type"], [{ resource: "https://other.example.com/mcp" }, "invalid_target"]] as const) {
      const c = await a.post(`${at()}/check`, ask(change).request);
      expect(c.body.problem).toBeTruthy();
      expect(new URL(c.body.cancel_url).searchParams.get("error")).toBe(error);
      expect((await approve(ask(change))).status).toBe(422);
    }
    expect((await s.dbi.admin.query("SELECT 1 FROM ai_tool_codes")).rowCount).toBe(0);
  });

  it("connects after approval, for what was approved only", async () => {
    const p = await approve();
    expect(p.back!.origin + p.back!.pathname).toBe(BACK);
    expect([p.back!.searchParams.get("state"), p.back!.searchParams.get("iss")]).toEqual(["st&1", SITE]);
    // Approved, but the tool has not collected anything: no connection yet.
    expect((await (await admin()).get(`/tenants/${s.acme}/ai-tools`)).body.items).toEqual([]);
    const t = await exchange(p);
    expect(t.status).toBe(200);
    expect(t.headers["cache-control"]).toBe("no-store");
    expect(t.body).toMatchObject({ token_type: "Bearer", scope: "ai_tools" });
    expect(t.body.expires_in).toBeGreaterThan(3500);
    expect((await mcp(t.body.access_token)).body.result.tools.map((x: Json) => x.name)).toEqual(["list_queues", "find_people"]);
    expect((await mcp(t.body.access_token, "tools/call", { name: "find_people", arguments: { q: "1001" } })).body.result.structuredContent.items[0].name).toBe("Lena Agent");
    expect((await mcp(t.body.access_token, "tools/call", { name: "list_calls" })).body.error.message).toBe("Unknown tool: list_calls");
    const [item] = (await (await admin()).get(`/tenants/${s.acme}/ai-tools`)).body.items;
    expect(item).toMatchObject({ name: "Sample chat", status: "active", signs_in_from: "tool.example.com", key_hint: null, approved_by: "Ada Admin", allowed: ["list_queues", "find_people"] });
    // Neither tokens nor codes are kept as they are.
    const kept = JSON.stringify([(await s.dbi.admin.query("SELECT * FROM ai_tool_tokens")).rows, (await s.dbi.admin.query("SELECT * FROM ai_tool_codes")).rows, (await s.dbi.admin.query("SELECT detail FROM audit_log")).rows]);
    for (const v of [p.code, t.body.access_token, t.body.refresh_token]) expect(kept).not.toContain(v);
    expect((await s.dbi.admin.query("SELECT action FROM audit_log WHERE target = $1 ORDER BY id", [item.id])).rows.map((r) => r.action)).toEqual(["ai_tool.approved", "ai_tool.connected"]);
  });

  it("its tokens open the MCP address and nothing else, and only the access token does", async () => {
    const t = await connect();
    for (const path of ["/api/public/v1/me", "/api/public/v1/calls", "/api/public/scim/v2/Users"]) expect((await raw("GET", path, { authorization: `Bearer ${t.access_token}` })).status, path).toBe(401);
    expect((await raw("GET", `/api/v1/tenants/${s.acme}/users`, { authorization: `Bearer ${t.access_token}` })).status).toBe(401);
    const r = await mcp(t.refresh_token);
    expect(r.status).toBe(401);
    expect((await mcp(`${t.access_token.slice(0, -1)}${t.access_token.endsWith("A") ? "B" : "A"}`)).headers["www-authenticate"]).toContain('error="invalid_token"');
    // Issued while the server had another address: meant for another server.
    await s.q("UPDATE ai_tool_connections SET resource = 'https://old.example.test/api/public/mcp' WHERE id = (SELECT connection_id FROM ai_tool_tokens WHERE token_sha256 = $1)", [createHash("sha256").update(t.access_token).digest("hex")]);
    expect((await mcp(t.access_token)).status).toBe(401);
    expect((await refresh(t.refresh_token)).body.error).toBe("invalid_grant");
  });

  it("a code works once, for the tool that asked, with its secret half, within two minutes", async () => {
    const p = await approve();
    for (const [change, error] of [[{ code_verifier: "x".repeat(43) }, "invalid_grant"], [{ code_verifier: "short" }, "invalid_request"], [{ client_id: "https://tool.example.com/other.json" }, "invalid_grant"], [{ redirect_uri: "https://evil.example/" }, "invalid_grant"],
      [{ resource: "https://other.example.com/mcp" }, "invalid_target"], [{ client_secret: "x" }, "invalid_client"], [{ grant_type: "password" }, "unsupported_grant_type"], [{ code: "zcc_unknown" }, "invalid_grant"]] as Array<[Record<string, string>, string]>) {
      expect((await exchange(p, change)).body.error, JSON.stringify(change)).toBe(error);
    }
    expect((await raw("POST", "/api/public/oauth/token", { "content-type": "application/x-www-form-urlencoded" }, "grant_type=refresh_token&grant_type=refresh_token")).body.error).toBe("invalid_request");
    expect((await raw("POST", "/api/public/oauth/token", { "content-type": "application/json" }, "{}")).body.error).toBe("invalid_request");
    const both = await Promise.all([exchange(p), exchange(p)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    // The same code twice means somebody else has it: what it opened is closed.
    const won = both.find((r) => r.status === 200)!.body;
    expect((await mcp(won.access_token)).status).toBe(401);
    expect((await refresh(won.refresh_token)).body.error).toBe("invalid_grant");
    const late = await approve();
    await s.q("UPDATE ai_tool_codes SET expires_at = now() - interval '1 second' WHERE code_sha256 = $1", [createHash("sha256").update(late.code).digest("hex")]);
    expect((await exchange(late)).body.error).toBe("invalid_grant");
  });

  it("replaces the refresh token at each use and ends the connection when an old one comes back", async () => {
    const a = await connect();
    expect((await refresh(a.refresh_token, { client_id: "https://tool.example.com/other.json" })).body.error).toBe("invalid_grant");
    expect((await refresh(a.access_token)).body.error).toBe("invalid_grant");
    const b = (await refresh(a.refresh_token)).body;
    expect(b.refresh_token).not.toBe(a.refresh_token);
    expect((await mcp(b.access_token)).status).toBe(200);
    // The answer got lost and the tool asks again at once: fine.
    expect((await refresh(a.refresh_token)).status).toBe(200);
    await s.q("UPDATE ai_tool_tokens SET used_at = now() - interval '1 minute' WHERE token_sha256 = $1", [createHash("sha256").update(a.refresh_token).digest("hex")]);
    expect((await refresh(a.refresh_token)).body.error).toBe("invalid_grant");
    expect((await mcp(b.access_token)).status).toBe(401);
    expect((await refresh(b.refresh_token)).body.error).toBe("invalid_grant");
    expect((await s.dbi.admin.query("SELECT detail->>'reason' AS r FROM audit_log WHERE action = 'ai_tool.ended' ORDER BY id DESC LIMIT 1")).rows[0].r).toBe("token_used_twice");
  });

  it("no token outlives the end the administrator chose", async () => {
    const t = (await exchange(await approve(ask(), { expires_in_days: 1 }))).body;
    const rows = (await s.dbi.admin.query("SELECT t.kind, t.expires_at <= k.expires_at AS within, t.expires_at = k.expires_at AS same FROM ai_tool_tokens t JOIN ai_tool_connections a ON a.id = t.connection_id JOIN api_keys k ON k.id = a.api_key_id WHERE t.connection_id = (SELECT connection_id FROM ai_tool_tokens WHERE token_sha256 = $1) ORDER BY kind", [createHash("sha256").update(t.access_token).digest("hex")])).rows;
    expect(rows).toEqual([{ kind: "access", within: true, same: false }, { kind: "refresh", within: true, same: true }]);
    const never = (await exchange(await approve(ask(), { expires_in_days: null }))).body;
    expect((await mcp(never.access_token)).status).toBe(200);
    await s.q("UPDATE ai_tool_tokens SET expires_at = now() WHERE token_sha256 = $1", [createHash("sha256").update(never.access_token).digest("hex")]);
    expect((await mcp(never.access_token)).status).toBe(401);
    expect((await refresh(never.refresh_token)).status).toBe(200);
  });

  it("stops at once when it is switched off, its maker is taken off the list, or the person is no administrator any more", async () => {
    const a = await admin();
    const t = await connect();
    const id = (await a.get(`/tenants/${s.acme}/ai-tools`)).body.items[0].id;
    const state = async () => [(await mcp(t.access_token)).status, (await a.get(`/tenants/${s.acme}/ai-tools`)).body.items.find((x: Json) => x.id === id).status];
    expect(await state()).toEqual([200, "active"]);
    await a.put(at(), { enabled: true, client_hosts: ["another.example.com"] });
    expect(await state()).toEqual([401, "paused"]);
    expect((await refresh(t.refresh_token)).body.error).toBe("invalid_grant");
    await a.put(at(), { enabled: false, client_hosts: ["tool.example.com"] });
    expect(await state()).toEqual([401, "paused"]);
    await a.put(at(), { enabled: true, client_hosts: ["tool.example.com"] });
    expect(await state()).toEqual([200, "active"]);

    await s.q("INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles) SELECT tenant_id, 'second@acme.test', 'Second Admin', password_hash, roles FROM web_users WHERE email = 'admin@acme.test'");
    const p = await approve(ask(), {}, "second@acme.test");
    const mine = (await exchange(p)).body;
    expect((await mcp(mine.access_token)).status).toBe(200);
    await s.q("UPDATE web_users SET roles = '{supervisor}' WHERE email = 'second@acme.test'");
    expect((await mcp(mine.access_token)).status).toBe(401);
    await s.q("UPDATE web_users SET roles = '{tenant_admin}' WHERE email = 'second@acme.test'");
    const waiting = await approve(ask(), {}, "second@acme.test");
    await s.q("UPDATE web_users SET disabled = true WHERE email = 'second@acme.test'");
    expect((await mcp(mine.access_token)).status).toBe(401);
    expect((await exchange(waiting)).body.error).toBe("invalid_grant");
    expect((await mcp(t.access_token)).status).toBe(200);
  });

  it("can be ended by the administrator and by the tool", async () => {
    const a = await admin();
    const t = await connect();
    const id = (await a.get(`/tenants/${s.acme}/ai-tools`)).body.items[0].id;
    expect((await a.patch(`/tenants/${s.acme}/ai-tools/${id}`, { allowed: ["get_call_totals"] })).status).toBe(200);
    expect((await mcp(t.access_token)).body.result.tools.map((x: Json) => x.name)).toEqual(["get_call_totals"]);
    expect((await a.post(`/tenants/${s.acme}/ai-tools/${id}/revoke`)).body.status).toBe("ended");
    expect((await mcp(t.access_token)).status).toBe(401);
    expect((await refresh(t.refresh_token)).status).toBe(400);

    const u = await connect();
    expect((await form("revoke", { token: u.refresh_token, client_id: "https://tool.example.com/other.json" })).status).toBe(200);
    expect((await mcp(u.access_token)).status).toBe(200);
    expect((await form("revoke", { token: u.refresh_token, client_id: TOOL })).status).toBe(200);
    expect((await mcp(u.access_token)).status).toBe(401);
    expect((await form("revoke", { token: "zco_nothing", client_id: TOOL })).status).toBe(200);
  });

  it("keeps companies apart", async () => {
    const g = await s.as("admin@globex.test");
    // Acme switched it on; Globex did not.
    expect((await g.get(at(s.globex))).body.enabled).toBe(false);
    expect((await approve(ask(), {}, "admin@globex.test", s.globex)).body.code).toBe("sign_in_off");
    expect((await approve(ask(), {}, "admin@globex.test", s.acme)).status).toBe(404);
    await g.put(at(s.globex), { enabled: true, client_hosts: ["tool.example.com"] });
    const t = (await exchange(await approve(ask(), { allowed: ["find_people"] }, "admin@globex.test", s.globex))).body;
    expect((await mcp(t.access_token, "tools/call", { name: "find_people", arguments: {} })).body.result.structuredContent.items.map((x: Json) => x.name)).toEqual(["Gus Agent"]);
    // One company's session sees none of the other's rows, also without a WHERE.
    const seen = await s.h.db.tenant(s.globex, async (c) => (await c.query("SELECT DISTINCT tenant_id FROM (SELECT tenant_id FROM ai_tool_tokens UNION ALL SELECT tenant_id FROM ai_tool_codes UNION ALL SELECT tenant_id FROM ai_tool_sign_in) x")).rows);
    expect(seen).toEqual([{ tenant_id: s.globex }]);
  });

  it("approves nothing while AI is switched off", async () => {
    await s.q("INSERT INTO ai_tenant_settings (tenant_id, features_off) VALUES ($1, '{all}') ON CONFLICT (tenant_id) DO UPDATE SET features_off = '{all}'", [s.acme]);
    expect((await approve()).body.code).toBe("ai_off");
    await s.q("UPDATE ai_tenant_settings SET features_off = '{}' WHERE tenant_id = $1", [s.acme]);
  });
});

suite("a server without a public https address", () => {
  it("cannot switch it on", async () => {
    const s = await seeded({ publicUrl: "http://10.0.0.5:8090" });
    try {
      const a = await s.as("admin@acme.test");
      expect((await a.get(`/tenants/${s.acme}/ai-tool-sign-in`)).body.address).toBeNull();
      expect((await a.put(`/tenants/${s.acme}/ai-tool-sign-in`, { enabled: true, client_hosts: ["chatgpt.com"] })).body.code).toBe("no_public_address");
    } finally { await s.close(); }
  }, 120_000);
});
