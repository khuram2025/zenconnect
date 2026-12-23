import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { notFound, Problem } from "../lib/problem.js";
import { serviceUrl } from "./services.js";

/**
 * GET /status-page: the public status page's content (ADR 0170), for anybody, without signing in. services/ops
 * decides what is in it and answers 404 until an administrator turns the page on. Nothing of the request is
 * passed on, and one answer serves everybody for a few seconds, so visitors cannot load the system.
 */
const FRESH_MS = 10_000;

export async function statusPageRoutes(api: FastifyInstance, _ctx: Ctx) {
  let last: { at: number; status: number; body: string } | null = null;
  let asking: Promise<{ at: number; status: number; body: string }> | null = null;

  const ask = async () => {
    const base = serviceUrl("ops");
    if (!base) return { at: Date.now(), status: 404, body: "" };
    try {
      const res = await fetch(`${base}/public/status`, { signal: AbortSignal.timeout(5000), redirect: "manual" });
      return { at: Date.now(), status: res.status, body: res.status === 200 ? await res.text() : "" };
    } catch {
      return { at: Date.now(), status: 503, body: "" };
    }
  };

  api.get("/status-page", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (_req, reply) => {
    if (!last || Date.now() - last.at > FRESH_MS) {
      asking ??= ask().finally(() => { asking = null; });
      last = await asking;
    }
    if (last.status === 404) throw notFound("Status page");
    if (last.status !== 200) throw new Problem(503, "service_unavailable", "The status is not known", "The monitoring service does not answer. Try again in a moment.");
    return reply.type("application/json; charset=utf-8").header("cache-control", "public, max-age=10").send(last.body);
  });
}
