import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { Problem } from "../lib/problem.js";
import {
  callSummary, cancelCallback, createCallback, getCall, getCallback, getPerson, getQueue, listCallbacks, listCalls, listPeople, listQueues,
} from "./data.js";
import { renderDocs } from "./docs.js";
import { mcpRoutes } from "./mcp.js";
import { scimRoutes } from "./scim.js";
import { hasScope, type ApiKeyAuth, type ApiKeyPrincipal, type Verdict } from "./keys.js";
import { isAccessToken, oauthTokenRoutes, type AiToolSignIn } from "./oauth.js";
import { PUBLIC_SPEC } from "./spec.gen.js";

/**
 * Public REST API for a company's own systems (build plan P3-13, ADR 0028), under /api/public:
 *   GET  /docs                     developer portal, rendered from openapi-public.json
 *   GET  /v1/openapi.json          the same OpenAPI document
 *   /v1/me, /v1/people, /v1/queues, /v1/calls, /v1/callbacks   API-key calls (Authorization: Bearer zck_...)
 *   /mcp                           tools for approved outside AI (mcp.ts, ADR 0174)
 *   /oauth/token, /oauth/revoke    tokens for AI tools that sign in with OAuth (oauth.ts, ADR 0175)
 * No session cookie and no CSRF header: the key is the only credential, and the API never answers
 * CORS preflights, so a browser on another site cannot call it with a key it does not hold.
 */

declare module "fastify" {
  interface FastifyRequest {
    apiKey: ApiKeyPrincipal | null;
  }
}

export const API_VERSION = "1";

/** Method and path (OpenAPI style) of every key-authenticated route, for the spec parity test. */
export const REGISTERED: Array<{ method: string; path: string }> = [];
export const CALLBACK_SUBJECTS = ["zc.*.callback.requested", "zc.*.callback.cancelled"];

const unauthorized = (detail: string) => new Problem(401, "invalid_key", "API key required", detail);

export async function publicApiRoutes(app: FastifyInstance, ctx: Ctx & { apiKeys: ApiKeyAuth; signIn: AiToolSignIn }) {
  const docs = renderDocs(PUBLIC_SPEC);
  app.decorateRequest("apiKey", null);

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("ZenConnect-Api-Version", API_VERSION);
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  app.get("/docs", async (_req, reply) => reply.type("text/html; charset=utf-8").send(docs));
  app.get("/v1/openapi.json", async () => PUBLIC_SPEC);

  /** Authentication with a bearer credential and its rate limit. */
  const bearerAuth = (verify: (raw: string) => Promise<Verdict>, challenge: (sent: boolean) => string | Promise<string>) => async (req: FastifyRequest, reply: FastifyReply) => {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
    const v = m ? await verify(m[1]!) : null;
    if (!v?.ok) reply.header("WWW-Authenticate", await challenge(!!m));
    if (!v) throw unauthorized("Send Authorization: Bearer <API key>");
    if (!v.ok) {
      throw unauthorized(v.reason === "revoked" ? "This API key was revoked" : v.reason === "expired" ? "This API key has expired" : "This API key is not valid");
    }
    const t = ctx.apiKeys.take(v.key);
    reply.header("X-RateLimit-Limit", String(v.key.rate_per_minute));
    if (!t.ok) {
      reply.header("X-RateLimit-Remaining", "0").header("X-RateLimit-Reset", String(t.retryAfter)).header("Retry-After", String(t.retryAfter));
      throw new Problem(429, "rate_limited", "Too many requests", `This key allows ${v.key.rate_per_minute} requests a minute`);
    }
    reply.header("X-RateLimit-Remaining", String(t.remaining)).header("X-RateLimit-Reset", String(t.reset));
    req.apiKey = v.key;
  };
  /** API keys, for /v1 and /scim/v2. */
  const keyAuth = bearerAuth((raw) => ctx.apiKeys.verify(raw), () => 'Bearer realm="zenconnect"');
  /** An approved AI tool: its key, or the access token it got by signing in. */
  const aiToolAuth = bearerAuth((raw) => isAccessToken(raw) ? ctx.signIn.verify(raw) : ctx.apiKeys.verify(raw), (sent) => ctx.signIn.challenge(sent));

  await app.register(async (scim) => scimRoutes(scim, ctx, keyAuth), { prefix: "/scim/v2" });

  await app.register(async (mcp) => mcpRoutes(mcp, ctx, aiToolAuth), { prefix: "/mcp" });

  await app.register(async (oauth) => oauthTokenRoutes(oauth, ctx.signIn), { prefix: "/oauth" });

  await app.register(async (v1) => {
    v1.addHook("onRoute", (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      const path = r.url.replace(/^\/api\/public\/v1/, "").replace(/:([A-Za-z_]+)/g, "{$1}");
      for (const m of methods) {
        if (m === "HEAD") continue;
        if (!REGISTERED.some((x) => x.method === m.toLowerCase() && x.path === path)) REGISTERED.push({ method: m.toLowerCase(), path });
      }
    });
    v1.addHook("onRequest", keyAuth);

    const need = (req: FastifyRequest, scope: string): ApiKeyPrincipal => {
      const k = req.apiKey!;
      if (!hasScope(k.scopes, scope)) throw new Problem(403, "insufficient_scope", "Missing scope", `This key needs the ${scope} scope`);
      return k;
    };
    v1.get("/me", async (req) => {
      const k = req.apiKey!;
      return { key_id: k.key_id, company_id: k.tenant_id, scopes: k.scopes, rate_per_minute: k.rate_per_minute, api_version: API_VERSION };
    });

    v1.get("/people", async (req) => listPeople(ctx, need(req, "directory:read"), req.query));
    v1.get<{ Params: { extension: string } }>("/people/:extension", async (req) => getPerson(ctx, need(req, "directory:read"), req.params.extension));

    v1.get("/queues", async (req) => listQueues(ctx, need(req, "queues:read")));
    v1.get<{ Params: { queue_number: string } }>("/queues/:queue_number", async (req) => getQueue(ctx, need(req, "queues:read"), req.params.queue_number));

    v1.get("/calls", async (req) => listCalls(ctx, need(req, "calls:read"), req.query));
    v1.get("/calls/summary", async (req) => callSummary(ctx, need(req, "calls:read"), req.query));
    v1.get<{ Params: { call_id: string } }>("/calls/:call_id", async (req) => getCall(ctx, need(req, "calls:read"), req.params.call_id));

    v1.post("/callbacks", async (req, reply) => {
      const r = await createCallback(ctx, need(req, "callbacks:write"), "public_api", req.body);
      reply.status(r.created ? 201 : 200);
      return r.row;
    });
    v1.get<{ Querystring: { status?: string; limit?: string; cursor?: string } }>("/callbacks", async (req) =>
      listCallbacks(ctx, need(req, "callbacks:read"), req.query));
    v1.get<{ Params: { callback_id: string } }>("/callbacks/:callback_id", async (req) =>
      getCallback(ctx, need(req, "callbacks:read"), req.params.callback_id));
    v1.post<{ Params: { callback_id: string } }>("/callbacks/:callback_id/cancel", async (req) =>
      cancelCallback(ctx, need(req, "callbacks:write"), "public_api", req.params.callback_id));
  }, { prefix: "/v1" });
}
