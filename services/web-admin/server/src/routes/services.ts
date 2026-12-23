import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { TENANT_ROLES, requireTenant, requireUser, isPlatformAdmin } from "../auth/principal.js";
import type { Audience } from "../auth/jwt.js";
import { Problem, forbidden, notFound } from "../lib/problem.js";
import { isUuid } from "../lib/db.js";
import { queueKeys, rolesForService, supervisorScope } from "../auth/scope.js";

/**
 * Backend-for-frontend proxy (ADR 0003 §5): the browser calls
 * /api/v1/svc/<service>/<path>, and web-admin forwards it to that service's
 * /api/v1/<path> with a token minted for the signed-in user (aud = service, 5 min max).
 * The browser never sees service tokens or service addresses.
 *
 * Tenant paths (tenants/{tid}/...) need membership of that tenant; the token carries
 * the caller's roles there and the service applies its own role rules. A few
 * tenant-less catalogue paths are allowed for reading only.
 */
export interface ServiceDef {
  aud: Audience;
  port: number;
  /** Tenant-less GET paths (prefixes, after /api/v1/) the console may read. */
  publicGets?: string[];
  /** A browser UI the service ships, embedded in the console (files under <base>/<ui.dir>/). */
  ui?: { dir: string; files: string[]; apiBaseVar: string };
  /** Tenant-less path prefixes platform admins may call with any method (site-wide settings). */
  platformPaths?: string[];
  /** Tell the service when a platform admin acts in a tenant (adds platform_admin to the token's roles). */
  platformRole?: boolean;
  /** GET paths (after /api/v1/) that are long-lived server-sent event streams: piped, never buffered or timed out. */
  streams?: RegExp[];
}

export const SERVICES: Record<string, ServiceDef> = {
  // AI provider keys and model choices (ADR 0016). Site-wide keys under ai/platform/.
  "ai-gateway": { aud: "ai-gateway", port: 8091, publicGets: ["ai/catalog"], platformPaths: ["ai/platform/"], platformRole: true },
  acd: { aud: "acd", port: 8093 },
  "ivr-studio": { aud: "ivr-studio", port: 8092, ui: { dir: "studio", files: ["index.html", "app.js", "studio.css"], apiBaseVar: "ZC_IVR_API_BASE" } },
  "device-provisioning": { aud: "device-provisioning", port: 8094, publicGets: ["phone-models"] },
  integrations: { aud: "integrations", port: 8095, publicGets: ["integrations/connectors"] },
  // The live inbox (ADR 0030) is an event stream.
  channels: { aud: "channels", port: 8100, streams: [/^tenants\/[0-9a-f-]{36}\/inbox\/stream$/] },
  "conv-intel": { aud: "conv-intel", port: 8102 },
  reporting: { aud: "reporting", port: 8104 },
  dialer: { aud: "dialer", port: 8105 },
  collab: { aud: "collab", port: 8107, streams: [/^tenants\/[0-9a-f-]{36}\/stream$/] },
  recordings: { aud: "recordings", port: 8108, platformRole: true, publicGets: ["recording-policy/default"] },
  // Live AI calls and the AI agent catalogue (voice/sessions, voice/agents); supervisors watch and take over.
  "voice-agent": { aud: "voice-agent", port: 8101 },
  // Appliance operations (P6): System status, alerts, logs, support bundle, backups, licence, settings history.
  ops: { aud: "ops", port: 8110, platformRole: true },
};

/** Base URL for a service: <NAME>_URL (e.g. IVR_STUDIO_URL), else http://<name>:<port> in production. */
export function serviceUrl(name: string, env: NodeJS.ProcessEnv = process.env, production = env.NODE_ENV === "production"): string | null {
  const def = SERVICES[name];
  if (!def) return null;
  const key = `${name.toUpperCase().replace(/-/g, "_")}_URL`;
  const v = env[key];
  if (v !== undefined) return v ? v.replace(/\/$/, "") : null;
  return production ? `http://${name}:${def.port}` : null;
}

const FORWARD_REQ = ["content-type", "accept", "idempotency-key", "x-correlation-id", "if-match"];
const FORWARD_RES = ["content-type", "content-disposition", "etag", "cache-control", "retry-after"];

type Req = FastifyRequest<{ Params: { service: string; "*": string }; Querystring: Record<string, string> }>;

export async function serviceRoutes(api: FastifyInstance, ctx: Ctx) {
  const health = new Map<string, { at: number; ok: boolean }>();

  /**
   * Running preview campaigns an agent can take records from. The dialer lists campaigns to
   * supervisors only, so web-admin asks as itself (sub service:web-admin, act = the agent) and
   * returns just what the agent desktop needs. Preview actions then go through the normal proxy
   * with the agent's own token and extension.
   */
  api.get<{ Params: { tid: string } }>("/tenants/:tid/agent/preview_campaigns", async (req) => {
    const { tid } = req.params;
    if (!isUuid(tid)) throw notFound("Tenant");
    await requireTenant(req, ctx.db, tid, ["tenant_admin", "supervisor", "agent"]);
    const base = serviceUrl("dialer");
    if (!base) return { items: [] };
    const token = await ctx.issuer.mint({ sub: "service:web-admin", aud: "dialer", tid, roles: [], act: { sub: requireUser(req).id }, ttlSeconds: 60 });
    let res: Response;
    try {
      res = await fetch(`${base}/api/v1/tenants/${tid}/campaigns?status=running&limit=200`, {
        headers: { authorization: `Bearer ${token}`, "x-correlation-id": req.id },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Problem(503, "service_unavailable", "Service unavailable", "The dialer did not answer. Try again in a moment.");
    }
    if (!res.ok) throw new Problem(502, "service_error", "Dialer error", `The dialer answered ${res.status}.`);
    const body = (await res.json()) as { items?: Array<Record<string, unknown>> | null };
    const items = (body.items ?? [])
      .filter((c) => c.mode === "preview" && c.status === "running" && (!c.start_at || Date.parse(String(c.start_at)) <= Date.now()))
      .map((c) => ({
        id: c.id, name: c.name, description: c.description ?? null, queue_number: c.queue_number ?? null,
        preview_seconds: c.preview_seconds ?? null, preview_auto_dial: !!c.preview_auto_dial, dispositions: c.dispositions ?? [],
      }));
    return { items };
  });

  async function available(name: string): Promise<boolean> {
    const base = serviceUrl(name);
    if (!base) return false;
    const h = health.get(name);
    if (h && Date.now() - h.at < 30_000) return h.ok;
    let ok = false;
    try {
      ok = (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1500) })).ok;
    } catch {
      ok = false;
    }
    health.set(name, { at: Date.now(), ok });
    return ok;
  }

  // Which services this console can reach (screens show "not installed" for the rest).
  api.get("/services", async (req) => {
    requireUser(req);
    const names = Object.keys(SERVICES);
    const ok = await Promise.all(names.map(available));
    return { items: names.map((name, i) => ({ name, available: ok[i] })) };
  });

  // A service's own browser UI, served same-origin so it calls the proxy with the console's
  // session cookie (no token in the browser). Only the listed files; index.html gets a small
  // script that points the UI at /api/v1/svc/<service>.
  api.get("/svc-ui/:service/*", async (req: FastifyRequest<{ Params: { service: string; "*": string } }>, reply) => {
    requireUser(req);
    const { service } = req.params;
    const ui = SERVICES[service]?.ui;
    if (!ui) throw notFound("Page");
    const file = req.params["*"] || "index.html";
    if (file === "zc-console.js") {
      return reply
        .type("text/javascript; charset=utf-8")
        .header("cache-control", "no-cache")
        .send(`window.${ui.apiBaseVar} = ${JSON.stringify(`/api/v1/svc/${service}`)};\n`);
    }
    if (!ui.files.includes(file)) throw notFound("Page");
    const base = serviceUrl(service);
    if (!base) throw new Problem(503, "service_not_installed", "Not installed", `The ${service} service is not part of this installation yet.`);
    let res: Response;
    try {
      res = await fetch(`${base}/${ui.dir}/${file}`, { signal: AbortSignal.timeout(10_000), redirect: "manual" });
    } catch {
      throw new Problem(503, "service_unavailable", "Service unavailable", `The ${service} service did not answer. Try again in a moment.`);
    }
    if (!res.ok) throw notFound("Page");
    const type = file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8";
    let body = Buffer.from(await res.arrayBuffer());
    if (file === "index.html") {
      body = Buffer.from(body.toString("utf8").replace(/<script type="module"/, '<script src="zc-console.js"></script>\n  <script type="module"'));
    }
    return reply.type(type).header("cache-control", "no-cache").send(body);
  });

  await api.register(async (svc) => {
    // Pass CSV and plain-text bodies through (e.g. dialer list imports).
    svc.addContentTypeParser(["text/csv", "text/plain"], { parseAs: "string", bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    // JSON as usual, but an empty body (curl -X DELETE -H 'Content-Type: application/json') is no body.
    svc.removeContentTypeParser("application/json");
    svc.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => {
      const text = String(body);
      if (!text.trim()) return done(null, undefined);
      try {
        done(null, JSON.parse(text));
      } catch {
        done(Object.assign(new Error("The request body is not valid JSON"), { statusCode: 400 }), undefined);
      }
    });
    // Any other body (file uploads: images, PDFs, octet-stream) passes through as bytes.
    svc.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => done(null, body));

    svc.all("/svc/:service/*", { bodyLimit: 10 * 1024 * 1024 }, async (req: Req, reply: FastifyReply) => {
      const { service } = req.params;
      const def = SERVICES[service];
      if (!def) throw notFound("Service");
      // Embedded service UIs call <api base>/api/v1/<path>; accept that form too.
      const path = req.params["*"].replace(/^\/+/, "").replace(/^api\/v1\//, "");
      if (/[?#\\]/.test(path) || path.split("/").some((seg) => seg === ".." || seg === ".")) throw notFound("Path");

      const user = requireUser(req);
      let tid: string | null = null;
      let roles: string[];
      let queues: string[] | undefined;
      const m = /^tenants\/([^/]+)(\/|$)/.exec(path);
      if (m) {
        tid = m[1]!;
        if (!isUuid(tid)) throw notFound("Tenant");
        roles = (await requireTenant(req, ctx.db, tid, TENANT_ROLES)).roles;
        // A supervisor limited to their own queues (migration 115): no supervisor role for services that cannot
        // filter by queue yet, so they refuse instead of showing other queues.
        if (roles.includes("supervisor")) {
          const scope = await supervisorScope(ctx.db, tid, user);
          roles = rolesForService(roles, scope, def.aud);
          if (scope && def.aud === "voice-agent") queues = await queueKeys(ctx.db, tid, scope);
        }
        if (def.platformRole && isPlatformAdmin(user)) roles = ["platform_admin", ...roles];
      } else {
        const platformOk = isPlatformAdmin(user) && (def.platformPaths ?? []).some((p) => path.startsWith(p));
        const ok = platformOk || (req.method === "GET" && (def.publicGets ?? []).some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`)));
        if (!ok) throw forbidden("This service path is not available from the console");
        roles = isPlatformAdmin(user) ? ["platform_admin"] : user.roles;
      }

      const base = serviceUrl(service);
      if (!base) throw new Problem(503, "service_not_installed", "Not installed", `The ${service} service is not part of this installation yet.`);

      let ext: string | null = null;
      if (tid && user.sip_subscriber_id) {
        const r = await ctx.db.tenant(tid, (c) => c.query("SELECT username FROM sip_subscribers WHERE id = $1", [user.sip_subscriber_id]));
        ext = r.rows[0]?.username ?? null;
      }
      const token = await ctx.issuer.mint({ sub: user.id, aud: def.aud, tid, roles, ext, queues });

      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      // Plain-language report questions: reporting calls the AI gateway, which takes service tokens
      // only. web-admin mints one for this call (sub service:reporting, act = the user, 60 s), and
      // only for supervisors and tenant admins (agreed with the reporting thread).
      if (service === "reporting" && tid && req.method === "POST" && path === `tenants/${tid}/reporting/analytics/ask`
        && (roles.includes("supervisor") || roles.includes("tenant_admin"))) {
        headers["x-ai-gateway-token"] = await ctx.issuer.mint({ sub: "service:reporting", aud: "ai-gateway", tid, roles: [], act: { sub: user.id }, ttlSeconds: 60 });
      }
      for (const h of FORWARD_REQ) {
        const v = req.headers[h];
        if (typeof v === "string") headers[h] = v;
      }
      headers["x-correlation-id"] ??= req.id;
      const qs = req.raw.url!.includes("?") ? req.raw.url!.slice(req.raw.url!.indexOf("?")) : "";
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== undefined && req.body !== null;
      const isStream = req.method === "GET" && (def.streams ?? []).some((re) => re.test(path));
      if (isStream) return pipeStream(req, reply, service, `${base}/api/v1/${path}${qs}`, headers);
      let res: Response;
      try {
        res = await fetch(`${base}/api/v1/${path}${qs}`, {
          method: req.method,
          headers,
          body: hasBody ? (typeof req.body === "string" ? req.body : Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : JSON.stringify(req.body)) : undefined,
          signal: AbortSignal.timeout(30_000),
          redirect: "manual",
        });
      } catch {
        health.set(service, { at: Date.now(), ok: false });
        throw new Problem(503, "service_unavailable", "Service unavailable", `The ${service} service did not answer. Try again in a moment.`);
      }
      // A 401 from the service means it rejected web-admin's token (e.g. it has not loaded the
      // current signing key). Passing 401 on would read as "your session ended" in the browser.
      if (res.status === 401) {
        req.log.warn({ service, status: 401 }, "service rejected the console's token");
        throw new Problem(502, "service_auth_failed", "Service refused the request", `The ${service} service did not accept this console's sign-in. Check that it uses web-admin's key set (AUTH_JWKS_URL).`);
      }
      reply.status(res.status);
      for (const h of FORWARD_RES) {
        const v = res.headers.get(h);
        if (v) reply.header(h, v);
      }
      if (res.status === 204 || res.status === 304) return reply.send();
      return reply.send(Buffer.from(await res.arrayBuffer()));
    });
  });
}

/**
 * Pipes a service's server-sent event stream to the caller (collab's live stream). The token
 * was checked when the stream opened; it ends when either side closes. Comments the service
 * sends every 25 s keep proxies from closing an idle stream.
 */
async function pipeStream(req: FastifyRequest, reply: FastifyReply, service: string, url: string, headers: Record<string, string>) {
  const ac = new AbortController();
  const onClose = () => ac.abort();
  req.raw.on("close", onClose);
  let res: Response;
  try {
    res = await fetch(url, { headers: { ...headers, accept: "text/event-stream" }, signal: ac.signal, redirect: "manual" });
  } catch {
    req.raw.off("close", onClose);
    throw new Problem(503, "service_unavailable", "Service unavailable", `The ${service} service did not answer. Try again in a moment.`);
  }
  if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
    req.raw.off("close", onClose);
    if (res.status === 401) throw new Problem(502, "service_auth_failed", "Service refused the request", `The ${service} service did not accept this console's sign-in.`);
    reply.status(res.status === 200 ? 502 : res.status);
    const ct = res.headers.get("content-type");
    if (ct) reply.header("content-type", ct);
    return reply.send(Buffer.from(await res.arrayBuffer()));
  }
  reply.hijack();
  const out = reply.raw;
  out.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  out.flushHeaders?.();
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || out.destroyed) break;
      out.write(value);
    }
  } catch {
    // Client went away or the service closed the stream: just end ours.
  } finally {
    req.raw.off("close", onClose);
    ac.abort();
    if (!out.destroyed) out.end();
  }
}
