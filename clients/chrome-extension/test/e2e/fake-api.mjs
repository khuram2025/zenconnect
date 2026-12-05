// A faithful stand-in for the parts of the ZenConnect console API (services/web-admin) the
// extension uses: POST /auth/token, bearer auth on every call, /auth/me, /auth/token/revoke,
// GET /tenants/{tid}/agent/sip, live snapshot and agent/control. Same shapes, same status codes,
// same CSRF rule. It also serves the far-end phone page and a CRM-like page for click-to-call.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export async function startApi({ tenant, users, wssUrl }) {
  const peerJs = (await build({ entryPoints: [join(here, "peer.ts")], bundle: true, write: false, format: "iife", target: "chrome116", logLevel: "warning" })).outputFiles[0].text;
  const tokens = new Map(); // token -> email
  const agents = new Map(users.filter((u) => u.extension).map((u) => [u.extension, { extension: u.extension, name: u.display_name, state: "offline", since: Date.now(), call_uuid: null, handled: 0, talk_seconds: 0, simulated_human: false, reason: null }]));
  const requests = [];

  const userView = (u) => ({ id: u.id, tenant_id: tenant.id, email: u.email, display_name: u.display_name, roles: u.roles, sip_subscriber_id: u.extension ? `sub-${u.extension}` : null, extension: u.extension ?? null });
  const problem = (res, status, code, title, detail) => send(res, status, { type: "about:blank", status, code, title, detail }, "application/problem+json");
  function send(res, status, body, type = "application/json") {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    for await (const c of req) body += c;
    const auth = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null;
    requests.push({ method: req.method, path: url.pathname, bearer: !!auth, at: Date.now() });

    if (url.pathname === "/peer.html") return send(res, 200, `<!doctype html><title>peer</title><script>${peerJs}</script>`, "text/html");
    if (url.pathname === "/crm.html") {
      return send(res, 200, `<!doctype html><html><head><title>CRM</title></head><body style="font: 16px sans-serif; padding: 40px">
        <h1>Acme Corp</h1>
        <p id="main">Main line: <span id="num">+1 (415) 555-0100</span></p>
        <p>Reception: <a id="tel" href="tel:1002">ext 1002</a></p>
        <p>Order 2026-12-05 total 1234.56 from 192.168.10.20</p>
        <textarea>+1 415 555 0199</textarea>
      </body></html>`, "text/html");
    }
    if (!url.pathname.startsWith("/api/v1/")) return send(res, 404, "not found", "text/plain");
    const path = url.pathname.slice("/api/v1".length);
    if (!auth && !["GET", "HEAD"].includes(req.method) && req.headers["x-requested-with"] !== "zenconnect") return problem(res, 403, "csrf", "Missing X-Requested-With header");
    const json = body ? JSON.parse(body) : {};

    if (req.method === "POST" && path === "/auth/token") {
      if (!["chrome-extension", "android", "desktop"].includes(json.client)) return problem(res, 422, "validation", "Invalid request", "client");
      const u = users.find((x) => x.email === String(json.email ?? "").toLowerCase());
      if (!u || u.password !== json.password || u.disabled) return problem(res, 401, "invalid_credentials", "Sign-in failed", "The e-mail or password is not correct");
      const token = randomBytes(32).toString("base64url");
      tokens.set(token, u.email);
      return send(res, 200, { access_token: token, token_type: "Bearer", expires_in: 2592000, user: userView(u), tenants: [{ id: tenant.id, slug: tenant.slug, name: tenant.name, sip_domain: tenant.domain }] });
    }
    const email = auth ? tokens.get(auth) : null;
    const u = email ? users.find((x) => x.email === email && !x.disabled) : null;
    if (!u) return problem(res, 401, "unauthorized", "Not signed in", "Sign in first");

    if (req.method === "POST" && path === "/auth/token/revoke") {
      tokens.delete(auth);
      res.writeHead(204).end();
      return;
    }
    if (req.method === "GET" && path === "/auth/me") return send(res, 200, { user: userView(u), tenants: [{ id: tenant.id, slug: tenant.slug, name: tenant.name, sip_domain: tenant.domain }] });
    const m = /^\/tenants\/([^/]+)\/(.+)$/.exec(path);
    if (!m || m[1] !== tenant.id) return problem(res, 404, "not_found", "Tenant not found");
    const [, , rest] = m;
    if (req.method === "GET" && rest === "agent/sip") {
      if (!u.extension) return problem(res, 422, "bad_request", "Bad request", "Your account has no extension. Ask an admin to link one in Users.");
      return send(res, 200, { extension: u.extension, sip_domain: tenant.domain, ha1: u.ha1, display_name: u.display_name, wss_url: wssUrl });
    }
    if (req.method === "GET" && rest === "live/snapshot") return send(res, 200, { simulated: false, server_time: Date.now(), calls: [], agents: [...agents.values()], queues: [], alerts: [] });
    if (req.method === "POST" && rest === "agent/control") {
      if (json.action !== "set_state" || !["available", "away", "wrap_up", "offline"].includes(json.state)) return problem(res, 422, "bad_request", "Bad request", "That action is not possible right now");
      const a = agents.get(u.extension);
      if (!a) return problem(res, 422, "bad_request", "Bad request", "Your account has no extension.");
      Object.assign(a, { state: json.state, since: Date.now() });
      return send(res, 202, { accepted: true, extension: u.extension });
    }
    return problem(res, 404, "not_found", "Not found");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    agents,
    tokens,
    /** Ends every session (as when an admin disables the user or the token expires). */
    revokeAll() { tokens.clear(); },
    stop() { server.close(); },
  };
}
