import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/app.js";
import { statusPageRoutes } from "../src/routes/status-page.js";
import { Problem } from "../src/lib/problem.js";

/** GET /status-page: what anybody gets without signing in. */
describe("public status page", () => {
  let app: FastifyInstance, ops: Server;
  let answer: { status: number; body: string };
  let asked: Array<Record<string, unknown>>;

  beforeEach(async () => {
    asked = [];
    answer = { status: 200, body: '{"state":"up"}' };
    ops = createServer((req, res) => { asked.push({ url: req.url, ...req.headers }); res.writeHead(answer.status).end(answer.body); });
    await new Promise<void>((ok) => ops.listen(0, "127.0.0.1", ok));
    vi.stubEnv("OPS_URL", `http://127.0.0.1:${(ops.address() as AddressInfo).port}`);
    app = Fastify();
    await app.register(rateLimit, { global: false });
    app.setErrorHandler((e, _req, reply) => reply.code(e instanceof Problem ? e.status : ((e as { statusCode?: number }).statusCode ?? 500)).send({}));
    await app.register(async (api) => statusPageRoutes(api, {} as Ctx));
  });
  afterEach(async () => { vi.unstubAllEnvs(); vi.useRealTimers(); await app.close(); ops.close(); });
  const get = () => app.inject({ method: "GET", url: "/status-page", headers: { cookie: "zc_session=secret", authorization: "Bearer secret" } });

  it("passes the content on, nothing of the visitor, and asks once for many visitors", async () => {
    const all = await Promise.all([get(), get(), get()]);
    expect(all.map((r) => [r.statusCode, r.json()])).toEqual(Array(3).fill([200, { state: "up" }]));
    await get();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe("/public/status");
    expect(JSON.stringify(asked)).not.toContain("secret");
  });

  it("answers 404 while the page is off, and 503 without the words of an error", async () => {
    answer = { status: 404, body: "off" };
    expect((await get()).statusCode).toBe(404);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11_000 });
    answer = { status: 500, body: "pq: password authentication failed" };
    const r = await get();
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toContain("password");
    vi.setSystemTime(Date.now() + 11_000);
    ops.close(); ops.closeAllConnections();
    expect((await get()).statusCode).toBe(503);
  });

  it("limits one address", async () => {
    let last = 200;
    for (let i = 0; i < 61; i++) last = (await get()).statusCode;
    expect(last).toBe(429);
  });
});
