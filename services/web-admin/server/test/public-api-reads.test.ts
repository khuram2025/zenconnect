import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL } from "./helpers.js";
import { PUBLIC_SPEC } from "../src/public/spec.gen.js";
import { checkAnswer } from "./openapi-check.js";
import { CALLS, seeded, type Seeded } from "./public-seed.js";

// Plan phase 6: outside systems read people, queues and calls. Every answer is checked against the published document.
const suite = ADMIN_URL ? describe : describe.skip;

suite("public API: people, queues and calls", () => {
  let s: Seeded;
  const keys: Record<string, string> = {};
  beforeAll(async () => {
    s = await seeded();
    const key = async (email: string, tid: string, scopes: string[]) => (await (await s.as(email)).post(`/tenants/${tid}/api-keys`, { name: scopes.join(), scopes })).body.key as string;
    keys.people = await key("dev@acme.test", s.acme, ["directory:read"]);
    keys.queues = await key("admin@acme.test", s.acme, ["queues:read"]);
    keys.calls = await key("admin@acme.test", s.acme, ["calls:read"]);
    keys.globex = await key("admin@globex.test", s.globex, ["directory:read", "queues:read", "calls:read"]);
  }, 120_000);
  afterAll(() => s?.close());

  const get = async (key: string, path: string, spec: string) => {
    const r = await s.h.app.inject({ method: "GET", url: `/api/public/v1${path}`, headers: { authorization: `Bearer ${keys[key]}` } });
    const body = JSON.parse(r.body);
    expect(checkAnswer(PUBLIC_SPEC, "get", spec, r.statusCode, body), `${path} ${r.statusCode}`).toBeNull();
    return { status: r.statusCode, body };
  };

  it("lists people by extension, with departments, without hidden staff or other companies", async () => {
    const all = await get("people", "/people", "/people");
    expect(all.body.items).toEqual([
      { extension: "1001", name: "Lena Agent", email: "lena@acme.test", departments: ["Sales"] },
      { extension: "1002", name: "Omar Agent", email: "omar@acme.test", departments: [] },
    ]);
    const p1 = await get("people", "/people?limit=1", "/people");
    expect(p1.body.next_cursor).toBeTruthy();
    const p2 = await get("people", `/people?limit=1&cursor=${p1.body.next_cursor}`, "/people");
    expect(p2.body.items.map((x: any) => x.extension)).toEqual(["1002"]);
    expect(p2.body.next_cursor).toBeNull();
    expect((await get("people", "/people?q=omar", "/people")).body.items).toHaveLength(1);
    expect((await get("people", "/people/1001", "/people/{extension}")).body.name).toBe("Lena Agent");
    expect((await get("people", "/people/1003", "/people/{extension}")).status).toBe(404);
    expect((await get("globex", "/people", "/people")).body.items.map((x: any) => x.name)).toEqual(["Gus Agent"]);
    const bad = await get("people", "/people?limit=500", "/people");
    expect([bad.status, bad.body.errors[0].field]).toEqual([422, "limit"]);
    expect((await get("people", "/people?cursor=%25%25", "/people")).status).toBe(422);
  });

  it("gives each queue its figures of this moment, and still lists queues when those cannot be read", async () => {
    const r = await get("queues", "/queues", "/queues");
    expect(r.body.items.map((x: any) => [x.number, x.name])).toEqual([["8001", "Support"], ["8002", "Sales line"]]);
    expect(r.body.items[0].live).toMatchObject({ waiting: 3, longest_wait_seconds: 42, agents_available: 1, agents_on_call: 2, offered_today: 20, service_level_pct: 75.5 });
    expect(r.body.items[1].live).toBeNull();
    // Two questions within a moment ask the queue service once.
    await get("queues", "/queues/8001", "/queues/{queue_number}");
    expect(s.asked).toHaveLength(1);
    expect((await get("queues", "/queues/8099", "/queues/{queue_number}")).status).toBe(404);
    expect((await get("globex", "/queues", "/queues")).body.items).toEqual([]);
    const url = process.env.ACD_URL;
    process.env.ACD_URL = "http://127.0.0.1:1";
    await new Promise((ok) => setTimeout(ok, 2_100));
    expect((await get("queues", "/queues/8001", "/queues/{queue_number}")).body.live).toBeNull();
    process.env.ACD_URL = url;
  });

  it("lists calls of the last week, or of the period asked for", async () => {
    const r = await get("calls", "/calls", "/calls");
    expect(r.body.items.map((x: any) => x.id)).toEqual([CALLS.missed, CALLS.answered]);
    expect(r.body.items[1]).toMatchObject({
      direction: "inbound", status: "answered", talk_seconds: 90, from: { number: "+999555010001", name: "Sample Caller", extension: null },
      queue: { number: "8001", name: "Support" }, answered_by: { extension: "1001", name: "Lena Agent" },
    });
    const from = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const p1 = await get("calls", `/calls?from=${from}&limit=2`, "/calls");
    const p2 = await get("calls", `/calls?from=${from}&limit=2&cursor=${p1.body.next_cursor}`, "/calls");
    expect([...p1.body.items, ...p2.body.items].map((x: any) => x.id)).toEqual([CALLS.missed, CALLS.answered, CALLS.outbound]);
    expect((await get("calls", "/calls?status=missed&queue_number=8001", "/calls")).body.items.map((x: any) => x.id)).toEqual([CALLS.missed]);
    expect((await get("calls", "/calls?extension=1001", "/calls")).body.items.map((x: any) => x.id)).toEqual([CALLS.answered]);
    for (const [q, field] of [["from=yesterday", "from"], ["queue_number=8050", "queue_number"], ["status=lost", "status"], ["cursor=x", "cursor"], ["from=2020-01-01T00:00:00Z", "from"]]) {
      const bad = await get("calls", `/calls?${q}`, "/calls");
      expect([bad.status, bad.body.errors[0].field], q).toEqual([422, field]);
    }
  });

  it("gives one call, and never another company's", async () => {
    expect((await get("calls", `/calls/${CALLS.outbound}`, "/calls/{call_id}")).body).toMatchObject({ direction: "outbound", from: { extension: "1002" }, queue: null });
    expect((await get("calls", `/calls/${CALLS.foreign}`, "/calls/{call_id}")).status).toBe(404);
    expect((await get("calls", "/calls/not-an-id", "/calls/{call_id}")).status).toBe(404);
    expect((await get("globex", "/calls", "/calls")).body.items.map((x: any) => x.id)).toEqual([CALLS.foreign]);
  });

  it("counts calls in all and by queue", async () => {
    const r = await get("calls", "/calls/summary", "/calls/summary");
    expect(r.body).toMatchObject({ total: 2, answered: 1, missed: 1, inbound: 2, outbound: 0, talk_seconds: 90, by_queue: [{ number: "8001", name: "Support", total: 2, answered: 1, missed: 1 }] });
    expect(JSON.stringify(r.body)).not.toContain("+999");
    expect((await get("calls", "/calls/summary?queue_number=8002", "/calls/summary")).body).toMatchObject({ total: 0, by_queue: [] });
  });

  it("refuses a key without the scope", async () => {
    for (const [key, path, spec] of [["people", "/calls", "/calls"], ["queues", "/people", "/people"], ["calls", "/queues", "/queues"], ["people", "/calls/summary", "/calls/summary"]] as const) {
      expect((await get(key, path, spec)).status, `${key} ${path}`).toBe(403);
    }
  });
});
