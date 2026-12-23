import { mailRoutes } from "./routes/company-mail.js";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Config } from "./config.js";
import { requestActor, type Db } from "./lib/db.js";
import type { SessionStore } from "./auth/sessions.js";
import type { TokenIssuer } from "./auth/jwt.js";
import type { Bus } from "./events/bus.js";
import type { Principal } from "./auth/principal.js";
import { Problem, fromPg } from "./lib/problem.js";
import { authRoutes, SESSION_COOKIE } from "./routes/auth.js";
import { mfaRoutes } from "./routes/mfa.js";
import { accessPolicyRoutes, accessRoutes } from "./routes/access.js";
import { directorySyncRoutes } from "./routes/directory.js";
import { ssoRoutes } from "./routes/sso.js";
import { signInPolicyRoutes } from "./routes/sign-in-policy.js";
import { platformRoutes } from "./routes/platform.js";
import { tenantRoutes } from "./routes/tenant.js";
import { auditRoutes } from "./routes/audit.js";
import { extensionRoutes } from "./routes/extensions.js";
import { extensionSettingsRoutes } from "./routes/extension-settings.js";
import { bulkUserRoutes } from "./routes/users-bulk.js";
import { switchoverRoutes } from "./routes/switchover.js";
import { trunkRoutes } from "./routes/trunks.js";
import { trunkHealthRoutes } from "./routes/trunk-health.js";
import { companyRoleRoutes } from "./routes/company-roles.js";
import { userRoutes } from "./routes/users.js";
import { phoneAppRoutes, phoneRequest, phoneUser } from "./routes/phone-app.js";
import { mobileRoutes } from "./routes/mobile.js";
import { serviceRoutes } from "./routes/services.js";
import { recordingRoutes } from "./routes/recordings.js";
import { recordingLibraryRoutes } from "./routes/recording-library.js";
import { coachingRoutes } from "./routes/coaching.js";
import { adminAssistant } from "./routes/admin-assistant.js";
import { askRoutes } from "./routes/ask.js";
import { privacyRoutes } from "./routes/privacy.js";
import { retentionRoutes } from "./routes/retention.js";
import { gettingStartedRoutes } from "./routes/getting-started.js";
import { liveRoutes } from "./routes/live.js";
import { monitoringRoutes } from "./routes/monitoring.js";
import { aiAgentRoutes } from "./routes/ai-agents.js";
import { wallboardRoutes } from "./routes/wallboard.js";
import { workforceRoutes } from "./routes/workforce.js";
import { aiAgentRegistryRoutes } from "./routes/ai-agent-registry.js";
import { aiEvalRoutes } from "./routes/ai-evals.js";
import { phoneRoutes } from "./routes/phone.js";
import { phoneCallRoutes } from "./routes/phone-calls.js";
import { callHistoryRoutes } from "./routes/call-history.js";
import { analyticsCallRoutes } from "./routes/analytics-calls.js";
import { callIntelligenceRoutes } from "./routes/call-intelligence.js";
import { departmentRoutes } from "./routes/departments.js";
import { featureCodeRoutes } from "./routes/feature-codes.js";
import { conferenceRoomRoutes } from "./routes/conference-rooms.js";
import { spokenLanguageRoutes } from "./routes/spoken-language.js";
import { voicemailPolicyRoutes } from "./routes/voicemail-policy.js";
import { meetingRoutes } from "./routes/meetings.js";
import { callRuleRoutes } from "./routes/call-rules.js";
import type { LiveHub } from "./live/hub.js";
import { Site } from "./lib/site.js";
import { siteRoutes } from "./routes/site.js";
import { apiKeyRoutes } from "./routes/api-keys.js";
import { aiToolRoutes } from "./routes/ai-tools.js";
import { statusPageRoutes } from "./routes/status-page.js";
import { publicApiRoutes } from "./public/api.js";
import { ApiKeyAuth } from "./public/keys.js";
import type { ClientDocs } from "./public/client-docs.js";
import { AiToolSignIn, oauthMetadataRoutes } from "./public/oauth.js";
import { aiToolSignInRoutes } from "./routes/ai-tool-sign-in.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
    sessionToken: string | null;
  }
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearerToken(h: string | undefined): string | null {
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})\s*$/i.exec(h ?? "");
  return m ? m[1]! : null;
}

export interface Ctx {
  cfg: Config;
  db: Db;
  sessions: SessionStore;
  issuer: TokenIssuer;
  bus: Bus;
  live: LiveHub;
  /** One company per appliance (ZC_DEPLOYMENT=appliance) or several (multi). */
  site: Site;
}

export async function buildApp(input: Omit<Ctx, "site"> & { site?: Site; apiKeys?: ApiKeyAuth; aiClients?: ClientDocs }): Promise<FastifyInstance> {
  const ctx: Ctx = { ...input, site: input.site ?? new Site(input.cfg, input.db) };
  const apiKeys = input.apiKeys ?? new ApiKeyAuth(ctx.db);
  const signIn = new AiToolSignIn(ctx.cfg.publicUrl, ctx.db, apiKeys, input.aiClients);
  const app = Fastify({
    logger: ctx.cfg.production ? { level: "info" } : { level: process.env.LOG_LEVEL ?? "info" },
    // Only trust X-Forwarded-For behind a known reverse proxy, or login rate limits can be bypassed.
    trustProxy: process.env.TRUST_PROXY === "1",
    bodyLimit: 256 * 1024,
    genReqId: (req) => (req.headers["x-correlation-id"] as string) || crypto.randomUUID(),
  });

  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  app.decorateRequest("principal", null);
  app.decorateRequest("sessionToken", null);

  // Security headers on every response.
  // The softphone's SIP WebSocket is same-origin (/sip/ws) unless SIP_WSS_URL points elsewhere.
  const connectSrc = ["'self'", ctx.cfg.sipWssUrl ? new URL(ctx.cfg.sipWssUrl).origin : null, ctx.cfg.livekit?.publicUrl ? new URL(ctx.cfg.livekit.publicUrl).origin : null].filter(Boolean).join(" ");
  app.addHook("onSend", async (req, reply, payload) => {
    // Revalidate the app shell on navigation. Versioned assets retain their normal cache policy.
    if (!req.url.startsWith("/api/") && String(reply.getHeader("content-type") ?? "").startsWith("text/html")) {
      reply.header("Cache-Control", "no-cache, must-revalidate");
    }
    reply.header("X-Content-Type-Options", "nosniff");
    // Service UIs embedded in the console (/api/v1/svc-ui/...) may be framed by the console itself.
    const embeddable = req.url.startsWith("/api/v1/svc-ui/");
    reply.header("X-Frame-Options", embeddable ? "SAMEORIGIN" : "DENY");
    reply.header("Referrer-Policy", "same-origin");
    reply.header("Permissions-Policy", "camera=(self), geolocation=(), microphone=(self), display-capture=(self)");
    reply.header(
      "Content-Security-Policy",
      `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src ${connectSrc}; media-src 'self' blob:; font-src 'self' data:; frame-ancestors ${embeddable ? "'self'" : "'none'"}; base-uri 'none'; form-action 'self'`,
    );
    if (ctx.cfg.cookieSecure) reply.header("Strict-Transport-Security", "max-age=31536000");
    reply.header("X-Correlation-Id", req.id);
    return payload;
  });

  // Load the signed-in user, and require the CSRF header on state-changing API calls.
  // Native clients (Chrome extension, Android, desktop) send `Authorization: Bearer <token>`
  // from POST /auth/token instead of the cookie. A bearer request ignores any cookie, and a
  // browser cannot attach that header to a cross-site request without a CORS preflight (which
  // this API never allows), so bearer calls do not need the CSRF header.
  // Every request runs with its user available to database transactions (settings history, 094).
  app.addHook("onRequest", (req, _reply, done) => {
    requestActor.run({ actor: () => req.principal?.id }, done);
  });
  const lastTouch = new Map<string, number>();
  const touchDevice = (deviceId: string, tid: string) => {
    const now = Date.now();
    if (now - (lastTouch.get(deviceId) ?? 0) < 300_000) return;
    lastTouch.set(deviceId, now);
    if (lastTouch.size > 10_000) lastTouch.clear();
    ctx.db.tenant(tid, (c) => c.query("UPDATE mobile_devices SET last_seen_at = now() WHERE id = $1", [deviceId])).catch(() => lastTouch.delete(deviceId));
  };
  app.addHook("onRequest", async (req,reply) => {
    if (!req.url.startsWith("/api/")) return;
    // The public API (/api/public, ADR 0028) authenticates with API keys only, in its own plugin.
    if (req.url.startsWith("/api/public/")) return;
    const bearer = bearerToken(req.headers.authorization);
    // LiveKit's webhook signs its own body (routes/meetings.ts) and carries no session.
    if (req.url === "/api/v1/meetings/livekit/webhook") return;
    // A SAML identity provider posts the signed answer here from its own site (ADR 0035 s14). The answer is
    // signed, names the request it answers, and is bound to the browser by the zc_sso cookie at .../saml/finish.
    if (req.url === "/api/v1/auth/sso/saml/acs" && req.method === "POST") return;
    if (!bearer && !["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers["x-requested-with"] !== "zenconnect") {
      throw new Problem(403, "csrf", "Missing X-Requested-With header");
    }
    const phone = req.headers["x-zen-phone"] === "1";
    if (phone) reply.header("Cache-Control","no-store");
    const token = phone ? req.cookies.zc_phone : bearer ?? req.cookies[SESSION_COOKIE];
    if (!token) return;
    const s = await ctx.sessions.get(token);
    // A sign-in still waiting for its second step (ADR 0035) is nobody yet.
    if (!s || s.mfa_pending || s.sso || s.sso_result) return;
    const uid = phone ? phoneRequest(req,s) : s.user_id;
    if (!uid || (!phone && s.phone)) return;
    const r = await ctx.db.platform((c) => c.query("SELECT * FROM auth_load_session($1)", [uid]));
    const u = r.rows[0];
    // Signed out everywhere (or the password changed) since this session began; or a console session past the
    // company's longest lifetime (migration 113). Phone apps keep their own lifetime.
    const revoked = u && (s.epoch ?? 0) < u.session_epoch;
    const tooOld = u?.max_session_hours && !s.client && Date.now() - s.created_at > u.max_session_hours * 3_600_000;
    if (!u || u.disabled || revoked || tooOld) {
      await ctx.sessions.destroy(token);
      return;
    }
    if (phone && s.phone && (s.phone.tid !== u.tenant_id || !(await phoneUser(ctx, s.phone, s.epoch)))) return;
    req.sessionToken = token;
    // The phone app's record shows when each phone was last used (migration 125), at most every 5 minutes.
    if (s.device_id && u.tenant_id) touchDevice(s.device_id, u.tenant_id);
    req.principal = {
      id: u.id,
      tenant_id: u.tenant_id,
      email: u.email,
      display_name: u.display_name,
      roles: u.roles,
      sip_subscriber_id: u.sip_subscriber_id,
    };
  });

  app.setErrorHandler((err, req, reply) => {
    let p = err instanceof Problem ? err : fromPg(err);
    if (!p && (err as { statusCode?: number }).statusCode === 429) {
      p = new Problem(429, "rate_limited", "Too many attempts", "Wait a minute and try again");
    }
    if (!p && (err as { validation?: unknown }).validation) p = new Problem(400, "bad_request", "Bad request", (err as Error).message);
    // Fastify's own client errors (empty or broken JSON body, unsupported media type, too large) keep their 4xx.
    const sc = (err as { statusCode?: number }).statusCode;
    if (!p && sc && sc >= 400 && sc < 500) p = new Problem(sc, sc === 413 ? "too_large" : sc === 415 ? "unsupported_media_type" : "bad_request", "Bad request", (err as Error).message);
    if (!p) {
      req.log.error(err);
      p = new Problem(500, "internal", "Something went wrong", `Reference ${req.id}`);
    }
    reply.status(p.status).type("application/problem+json").send(p.body());
  });

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    const [db, sess] = await Promise.all([ctx.db.ready(), ctx.sessions.ready()]);
    const ok = db && sess && ctx.bus.connected;
    reply.status(ok ? 200 : 503);
    return { status: ok ? "ok" : "degraded", db, sessions: sess, events: ctx.bus.connected };
  });

  await app.register(async (api) => {
    await authRoutes(api, ctx);
    await mfaRoutes(api, ctx);
    await accessRoutes(api, ctx);
    await accessPolicyRoutes(api, ctx);
    await directorySyncRoutes(api, ctx);
    await ssoRoutes(api, ctx);
    await signInPolicyRoutes(api, ctx);
    await siteRoutes(api, ctx);
    await platformRoutes(api, ctx);
    await tenantRoutes(api, ctx);
    await auditRoutes(api, ctx);
    await extensionRoutes(api, ctx);
    await extensionSettingsRoutes(api, ctx);
    await trunkRoutes(api, ctx);
    await trunkHealthRoutes(api, ctx);
    await userRoutes(api, ctx);
    await companyRoleRoutes(api, ctx);
    await bulkUserRoutes(api, ctx);
    await switchoverRoutes(api, ctx);
    await liveRoutes(api, ctx);
    await monitoringRoutes(api, ctx);
    await aiAgentRoutes(api, ctx);
    await wallboardRoutes(api, ctx);
    await workforceRoutes(api, ctx);
    await aiAgentRegistryRoutes(api, ctx);
    await aiEvalRoutes(api, ctx);
    await serviceRoutes(api, ctx);
    await recordingRoutes(api, ctx);
    await recordingLibraryRoutes(api, ctx);
    await phoneRoutes(api, ctx);
    await phoneCallRoutes(api, ctx);
    await callHistoryRoutes(api, ctx);
    await analyticsCallRoutes(api, ctx);
    await callIntelligenceRoutes(api, ctx);
    await departmentRoutes(api, ctx);
    await meetingRoutes(api, ctx);
    await callRuleRoutes(api, ctx);
    await featureCodeRoutes(api, ctx);
    await conferenceRoomRoutes(api, ctx);
    await voicemailPolicyRoutes(api, ctx);
    await spokenLanguageRoutes(api, ctx);
    await coachingRoutes(api, ctx);
    await privacyRoutes(api, ctx);
    await retentionRoutes(api, ctx);
    await gettingStartedRoutes(api, ctx);
    await askRoutes(api, ctx);
    await adminAssistant(api, ctx);
    await apiKeyRoutes(api, { ...ctx, apiKeys });
    await aiToolRoutes(api, { ...ctx, apiKeys });
    await aiToolSignInRoutes(api, { ...ctx, signIn });
    await mobileRoutes(api, ctx);
    await phoneAppRoutes(api, ctx);
    await mailRoutes(api, ctx);
    await statusPageRoutes(api, ctx);
  }, { prefix: "/api/v1" });

  await app.register(async (pub) => publicApiRoutes(pub, { ...ctx, apiKeys, signIn }), { prefix: "/api/public" });
  await oauthMetadataRoutes(app, signIn);

  // Built single-page app, with history-API fallback.
  // dist/server -> dist/web when built; server/src -> dist/web when run with tsx.
  const webRoot = ctx.cfg.webRoot ?? [resolve(import.meta.dirname, "../web"), resolve(import.meta.dirname, "../../dist/web")].find((p) => existsSync(p)) ?? "";
  if (webRoot && existsSync(webRoot)) {
    await app.register(fastifyStatic, { root: webRoot, wildcard: false, maxAge: "1h", immutable: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/")) return reply.type("text/html").sendFile("index.html");
      const p = new Problem(404, "not_found", "Not found");
      reply.status(404).type("application/problem+json").send(p.body());
    });
  }
  return app;
}
