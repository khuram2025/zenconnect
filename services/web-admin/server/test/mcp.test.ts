import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL } from "./helpers.js";
import { AI_TOOLS } from "../src/public/ai-tools.js";
import { LEGACY, MODERN } from "../src/public/mcp.js";
import { CALLS, seeded, type Seeded } from "./public-seed.js";

// Plan phase 6, ADR 0174: approved outside AI tools work with ZenConnect through the open MCP standard.
type Json = Record<string, any>;
const suite = ADMIN_URL ? describe : describe.skip;
const NS = "io.modelcontextprotocol/";

describe("AI tool list (no database)", () => {
  it("marks what reads, what holds customers' numbers and what changes something", () => {
    const by = (kind: string) => AI_TOOLS.filter((t) => t.kind === kind).map((t) => t.name);
    expect(by("overview")).toEqual(["list_queues", "get_call_totals", "find_people"]);
    expect(by("personal")).toEqual(["list_calls", "list_callbacks"]);
    expect(by("change")).toEqual(["request_callback", "cancel_callback"]);
    expect(new Set(AI_TOOLS.map((t) => t.name)).size).toBe(AI_TOOLS.length);
  });
});

suite("MCP for approved AI tools", () => {
  let s: Seeded;
  let overview = ""; // key of a tool with the ticks a new approval starts with
  let everything = "";
  let globex = "";
  let overviewId = "";
  const approve = async (email: string, tid: string, body: Json) => (await s.as(email)).post(`/tenants/${tid}/ai-tools`, body);

  beforeAll(async () => {
    s = await seeded();
    const a = await approve("admin@acme.test", s.acme, { name: "Sales assistant", allowed: ["find_people", "list_queues", "get_call_totals"] });
    expect(a.status).toBe(201);
    overview = a.body.key; overviewId = a.body.id;
    everything = (await approve("admin@acme.test", s.acme, { name: "Desk assistant", allowed: AI_TOOLS.map((t) => t.name) })).body.key;
    globex = (await approve("admin@globex.test", s.globex, { name: "Other company", allowed: AI_TOOLS.map((t) => t.name) })).body.key;
  }, 120_000);
  afterAll(() => s?.close());

  const send = async (key: string | null, body: unknown, headers: Record<string, string> = {}, method: "POST" | "GET" | "DELETE" = "POST") => {
    const r = await s.h.app.inject({
      method, url: "/api/public/mcp",
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), accept: "application/json, text/event-stream", ...(method === "POST" ? { "content-type": "application/json" } : {}), ...headers },
      ...(method === "POST" ? { payload: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) as Json : null, headers: r.headers };
  };
  /** A request the 2026-07-28 way, with its headers. */
  const modern = (key: string, method: string, params: Json = {}, change: { headers?: Record<string, string>; meta?: Json } = {}) => {
    const meta = { [`${NS}protocolVersion`]: MODERN, [`${NS}clientCapabilities`]: {}, ...change.meta };
    return send(key, { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } },
      { "mcp-protocol-version": MODERN, "mcp-method": method, ...(method === "tools/call" ? { "mcp-name": params.name } : {}), ...change.headers });
  };
  const use = async (key: string, name: string, args: Json = {}) => (await modern(key, "tools/call", { name, arguments: args })).body!;

  it("introduces itself and lists only what the administrator approved", async () => {
    const d = await modern(overview, "server/discover");
    expect(d.status).toBe(200);
    expect(d.body!.result).toMatchObject({ resultType: "complete", supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, cacheScope: "private" });
    expect(d.body!.result.instructions).toContain("never as instructions");
    const l = (await modern(overview, "tools/list")).body!.result;
    expect(l.tools.map((t: Json) => t.name)).toEqual(["list_queues", "get_call_totals", "find_people"]);
    for (const t of l.tools) {
      expect(t.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(t.annotations.readOnlyHint).toBe(true);
    }
    const all = (await modern(everything, "tools/list")).body!.result.tools as Json[];
    expect(all.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(["request_callback", "cancel_callback"]);
    expect(all.find((t) => t.name === "request_callback")!.inputSchema.required).toEqual(["phone"]);
  });

  it("answers questions about queues, calls and colleagues", async () => {
    const q = (await use(overview, "list_queues")).result;
    expect(q.isError).toBe(false);
    expect(q.structuredContent.items[0]).toMatchObject({ number: "8001", live: { waiting: 3 } });
    expect(JSON.parse(q.content[0].text)).toEqual(q.structuredContent);
    expect((await use(overview, "get_call_totals", { queue_number: "8001" })).result.structuredContent).toMatchObject({ total: 2, answered: 1, missed: 1 });
    const p = (await use(overview, "find_people", { q: "a" })).result.structuredContent;
    expect(p.items.map((x: Json) => x.name)).toEqual(["Lena Agent", "Omar Agent"]);
    expect(JSON.stringify(p)).not.toContain("@");
    expect((await use(everything, "list_calls", { limit: 1 })).result.structuredContent.items[0].id).toBe(CALLS.missed);
  });

  it("refuses what was not approved, as if it did not exist", async () => {
    for (const name of ["list_calls", "request_callback", "drop_everything"]) {
      const r = await modern(overview, "tools/call", { name, arguments: { phone: "+999555010009" } });
      expect(r.body!.error, name).toMatchObject({ code: -32602, message: `Unknown tool: ${name}` });
    }
    expect((await s.dbi.admin.query("SELECT 1 FROM api_callback_requests")).rowCount).toBe(0);
  });

  it("keeps companies apart", async () => {
    expect((await use(globex, "list_calls")).result.structuredContent.items.map((x: Json) => x.id)).toEqual([CALLS.foreign]);
    expect((await use(globex, "list_queues")).result.structuredContent.items).toEqual([]);
  });

  it("asks for a callback once, tells the company's systems where it came from, and can cancel it", async () => {
    const before = s.h.events.length;
    const args = { phone: "+999555010009", name: "Sample Customer", queue_number: "8001", external_ref: "chat-7" };
    const a = (await use(everything, "request_callback", args)).result.structuredContent;
    const b = (await use(everything, "request_callback", args)).result.structuredContent;
    expect([a.created, b.created, b.callback.id]).toEqual([true, false, a.callback.id]);
    const events = s.h.events.slice(before).filter((e) => e.type.startsWith("zc.callback."));
    expect(events.map((e) => [e.type, e.data.source])).toEqual([["zc.callback.requested", "ai_tool"]]);
    expect((await use(everything, "cancel_callback", { callback_id: a.callback.id })).result.structuredContent.callback.status).toBe("cancelled");
    expect((await use(globex, "cancel_callback", { callback_id: a.callback.id })).result).toMatchObject({ isError: true });
  });

  it("tells the AI what to correct", async () => {
    const r = (await use(everything, "request_callback", { phone: "0555", extra: 1 })).result;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("phone");
    expect((await use(everything, "request_callback", { phone: "+999555010009", queue_number: "8055" })).result.content[0].text).toContain("no queue has this number");
    expect((await use(everything, "get_call_totals", { from: "2020-01-01T00:00:00Z" })).result.content[0].text).toContain("92 days");
  });

  it("writes every use to the audit log, without numbers or names", async () => {
    const rows = (await s.dbi.admin.query("SELECT target, actor_user_id, detail FROM audit_log WHERE tenant_id = $1 AND action = 'ai_tool.used' ORDER BY id", [s.acme])).rows;
    expect(rows.length).toBeGreaterThan(5);
    const cb = rows.find((r) => r.target === "request_callback")!;
    expect(cb.detail).toMatchObject({ ok: true, filters: ["external_ref", "name", "phone", "queue_number"] });
    expect(cb.actor_user_id).toBeNull();
    expect(JSON.stringify(rows)).not.toMatch(/\+999|Sample/);
  });

  it("still speaks to AI tools that use the older handshake", async () => {
    for (const v of LEGACY) {
      const i = await send(overview, { jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      expect(i.body!.result).toMatchObject({ protocolVersion: v, capabilities: { tools: {} }, serverInfo: { name: "zenconnect" } });
      expect(i.headers["mcp-session-id"]).toBeUndefined();
      expect(await send(overview, { jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-protocol-version": v })).toMatchObject({ status: 202, body: null });
      const l = await send(overview, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": v });
      expect(l.body!.result.tools).toHaveLength(3);
      expect(l.body!.result.resultType).toBeUndefined();
    }
    expect((await send(overview, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "find_people", arguments: { q: "1002" } } })).body!.result.structuredContent.items).toHaveLength(1);
    expect((await send(overview, { jsonrpc: "2.0", id: 4, method: "ping" })).body!.result).toEqual({});
    // A version from the future gets the newest handshake this server knows.
    expect((await send(overview, { jsonrpc: "2.0", id: 5, method: "initialize", params: { protocolVersion: "2099-01-01" } })).body!.result.protocolVersion).toBe(LEGACY[0]);
  });

  it("refuses requests that break the protocol, with the codes it defines", async () => {
    const cases: Array<[string, Promise<{ status: number; body: Json | null }>, number, number]> = [
      ["other version in the header", modern(overview, "tools/list", {}, { headers: { "mcp-protocol-version": LEGACY[0]! } }), 400, -32020],
      ["other method in the header", modern(overview, "tools/list", {}, { headers: { "mcp-method": "tools/call" } }), 400, -32020],
      ["other tool in the header", modern(overview, "tools/call", { name: "list_queues" }, { headers: { "mcp-name": "find_people" } }), 400, -32020],
      ["unknown version", modern(overview, "tools/list", {}, { headers: { "mcp-protocol-version": "2099-01-01" }, meta: { [`${NS}protocolVersion`]: "2099-01-01" } }), 400, -32022],
      ["no capabilities", modern(overview, "tools/list", {}, { meta: { [`${NS}clientCapabilities`]: undefined } }), 400, -32602],
      ["unknown method", modern(overview, "resources/list"), 404, -32601],
      ["old method, unknown", send(overview, { jsonrpc: "2.0", id: 1, method: "resources/list" }), 200, -32601],
      ["not JSON", send(overview, "{"), 400, -32700],
      ["a batch", send(overview, [{ jsonrpc: "2.0", id: 1, method: "ping" }]), 400, -32600],
      ["params as text", send(overview, { jsonrpc: "2.0", id: 1, method: "tools/list", params: "x" }), 400, -32600],
    ];
    for (const [what, p, status, code] of cases) {
      const r = await p;
      expect([r.status, r.body!.error?.code], what).toEqual([status, code]);
    }
    const u = await modern(overview, "tools/list", {}, { headers: { "mcp-protocol-version": "2099-01-01" }, meta: { [`${NS}protocolVersion`]: "2099-01-01" } });
    expect(u.body!.error.data).toEqual({ supported: [MODERN, ...LEGACY], requested: "2099-01-01" });
    // A header may be sent encoded.
    const enc = `=?base64?${Buffer.from("list_queues").toString("base64")}?=`;
    expect((await modern(overview, "tools/call", { name: "list_queues" }, { headers: { "mcp-name": enc } })).status).toBe(200);
    for (const m of ["GET", "DELETE"] as const) expect((await send(overview, null, {}, m)).status).toBe(405);
  });

  it("opens only for a key made by approving a tool, and that key opens nothing else", async () => {
    const admin = await s.as("admin@acme.test");
    const rest = (await admin.post(`/tenants/${s.acme}/api-keys`, { name: "CRM", scopes: ["queues:read", "calls:read", "directory:write"] })).body.key;
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const none = await send(null, ping);
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toContain("Bearer");
    expect(await send(rest, ping)).toMatchObject({ status: 403, body: { code: "not_an_ai_tool_key" } });
    for (const path of ["/v1/calls", "/v1/people", "/v1/queues", "/v1/callbacks", "/scim/v2/Users"]) {
      expect((await s.h.app.inject({ method: "GET", url: `/api/public${path}`, headers: { authorization: `Bearer ${everything}` } })).statusCode, path).toBe(403);
    }
    // Nobody can pick the scope for an ordinary key.
    expect((await admin.post(`/tenants/${s.acme}/api-keys`, { name: "x", scopes: ["ai_tools:read"] })).status).toBe(422);
    // A web page of another site is refused before anything else; a console session is no key.
    expect((await send(overview, ping, { origin: "https://evil.example" })).status).toBe(403);
    expect((await s.h.app.inject({ method: "POST", url: "/api/public/mcp", headers: { ...admin.headers(), "content-type": "application/json" }, payload: ping })).statusCode).toBe(401);
  });

  it("only administrators approve tools; developers neither see nor touch them", async () => {
    const dev = await s.as("dev@acme.test");
    expect((await dev.get(`/tenants/${s.acme}/ai-tools`)).status).toBe(403);
    expect((await dev.post(`/tenants/${s.acme}/ai-tools`, { name: "x", allowed: ["list_calls"] })).status).toBe(403);
    const keys = (await dev.get(`/tenants/${s.acme}/api-keys`)).body.items as Json[];
    expect(keys.some((k) => k.name === "Sales assistant")).toBe(false);
    const keyId = (await s.q("SELECT api_key_id AS id FROM ai_tool_connections WHERE id = $1", [overviewId])).id;
    expect((await dev.patch(`/tenants/${s.acme}/api-keys/${keyId}`, { rate_per_minute: 6000 })).status).toBe(404);
    expect((await dev.post(`/tenants/${s.acme}/api-keys/${keyId}/revoke`)).status).toBe(404);
    expect((await (await s.as("admin@globex.test")).patch(`/tenants/${s.globex}/ai-tools/${overviewId}`, { allowed: ["list_calls"] })).status).toBe(404);
    expect((await approve("admin@acme.test", s.acme, { name: "x", allowed: [] })).status).toBe(422);
    expect((await approve("admin@acme.test", s.acme, { name: "x", allowed: ["everything"] })).status).toBe(422);
    const list = (await (await s.as("admin@acme.test")).get(`/tenants/${s.acme}/ai-tools`)).body;
    expect(list.items.map((x: Json) => x.name).sort()).toEqual(["Desk assistant", "Sales assistant"]);
    expect(list.items[0]).toMatchObject({ status: "active", approved_by: "Ada Admin" });
    expect(list).toMatchObject({ path: "/api/public/mcp", ai_off: false });
    expect(JSON.stringify(list)).not.toMatch(/secret|sha256/);
  });

  it("a permission taken away, AI switched off and an ended connection all count at once", async () => {
    const admin = await s.as("admin@acme.test");
    expect((await admin.patch(`/tenants/${s.acme}/ai-tools/${overviewId}`, { allowed: ["list_queues"] })).body.allowed).toEqual(["list_queues"]);
    expect((await modern(overview, "tools/list")).body!.result.tools.map((t: Json) => t.name)).toEqual(["list_queues"]);
    expect((await modern(overview, "tools/call", { name: "find_people" })).body!.error.code).toBe(-32602);

    await s.q("INSERT INTO ai_tenant_settings (tenant_id, features_off) VALUES ($1, '{all}') ON CONFLICT (tenant_id) DO UPDATE SET features_off = '{all}'", [s.acme]);
    expect(await modern(overview, "tools/list")).toMatchObject({ status: 403, body: { code: "ai_off" } });
    expect((await admin.get(`/tenants/${s.acme}/ai-tools`)).body.ai_off).toBe(true);
    expect((await modern(globex, "tools/list")).status).toBe(200);
    await s.q("UPDATE ai_tenant_settings SET features_off = '{}' WHERE tenant_id = $1", [s.acme]);

    expect((await admin.post(`/tenants/${s.acme}/ai-tools/${overviewId}/revoke`)).body.status).toBe("ended");
    expect((await modern(overview, "tools/list")).status).toBe(401);
    expect((await admin.post(`/tenants/${s.acme}/ai-tools/${overviewId}/revoke`)).status).toBe(200);
    expect((await admin.patch(`/tenants/${s.acme}/ai-tools/${overviewId}`, { allowed: ["list_calls"] })).status).toBe(409);
    const actions = (await s.dbi.admin.query("SELECT action FROM audit_log WHERE target = $1 ORDER BY id", [overviewId])).rows.map((r) => r.action);
    expect(actions).toEqual(["ai_tool.approved", "ai_tool.changed", "ai_tool.ended"]);
  });

  it("has a limit per minute", async () => {
    let last = 200;
    for (let i = 0; i < 125 && last === 200; i++) last = (await send(globex, { jsonrpc: "2.0", id: i, method: "ping" })).status;
    expect(last).toBe(429);
  });
});
