// A faithful stand-in for the parts of the ZenConnect console API (services/web-admin) the
// extension uses: POST /auth/token, bearer auth on every call, /auth/me, /auth/token/revoke,
// GET /tenants/{tid}/agent/sip, the directory, the user's own voicemail (/me/voicemail) and the
// call-center profile (agent/profile, agent/state). Same shapes, same status codes, same CSRF rule.
// `faults` makes a route fail (or `delays` slow it down) so tests can see error and loading states. It also serves the far-end phone page and a CRM-like page for click-to-call.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { build } from "esbuild";
import { createCollab } from "./fake-collab.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** A tiny valid WAV (8 kHz, 16-bit mono, `ms` of silence) for voicemail playback. */
function wav(ms = 600) {
  const n = Math.round(8 * ms) * 2;
  const b = Buffer.alloc(44 + n);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n, 40);
  return b;
}

export async function startApi({ tenant, users, wssUrl, voicemail = {}, collab: withCollab = false, collabProxy = null }) {
  // Presence and team chat (services/collab behind /svc/collab); off = "not installed" like an older console.
  const collab = withCollab ? createCollab({ tenant, users }) : null;
  const peerJs = (await build({ entryPoints: [join(here, "peer.ts")], bundle: true, write: false, format: "iife", target: "chrome116", logLevel: "warning" })).outputFiles[0].text;
  const tokens = new Map(); // token -> email
  // ACD agents: users with a call-center role and an extension.
  const agents = new Map(users.filter((u) => u.extension && u.roles.some((r) => ["agent", "supervisor", "tenant_admin"].includes(r))).map((u) => [u.extension, { state: "logged_out", reason: null, pending_state: null, since: new Date().toISOString(), enabled: true, extension: u.extension, answered_today: 0 }]));
  const queues = new Map(users.filter((u) => u.queues).map((u) => [u.extension, u.queues]));
  const boxes = new Map(Object.entries(voicemail).map(([ext, list]) => [ext, list.map((m) => ({ ...m }))]));
  const faults = {}; // route -> { status, code, detail }
  const delays = {}; // route -> ms
  const requests = [];

  const userView = (u) => ({ id: u.id, tenant_id: tenant.id, email: u.email, display_name: u.display_name, roles: u.roles, sip_subscriber_id: u.extension ? `sub-${u.extension}` : null, extension: u.extension ?? null });
  const problem = (res, status, code, title, detail) => send(res, status, { type: "about:blank", status, code, title, detail }, "application/problem+json");
  function send(res, status, body, type = "application/json") {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const body = (req.headers["content-type"] ?? "").includes("json") || !raw.length ? raw.toString("utf8") : "";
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
    if (path.startsWith("/svc/") && !path.startsWith("/svc/collab/")) return problem(res, 404, "not_found", "Service not found");

    if (req.method === "POST" && path === "/auth/token") {
      if (!["chrome-extension", "android", "desktop"].includes(json.client)) return problem(res, 422, "validation", "Invalid request", "client");
      if (json.email && json.extension) return problem(res, 422, "validation", "Invalid request", "Use an e-mail address or an extension, not both");
      if (json.extension && !json.tenant) return problem(res, 422, "validation", "Invalid request", "tenant");
      const byExt = !!json.extension;
      const t = String(json.tenant ?? "").toLowerCase();
      const u = byExt
        ? (t === tenant.slug || t === tenant.domain.toLowerCase() ? users.find((x) => x.extension === String(json.extension)) : undefined)
        : users.find((x) => x.email === String(json.email ?? "").toLowerCase());
      if (!u || u.password !== json.password || u.disabled) return problem(res, 401, "invalid_credentials", "Sign-in failed", byExt ? "The company, extension or password is not correct" : "The e-mail or password is not correct");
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
    const sc = /^\/svc\/collab\/tenants\/([^/]+)\/(.+)$/.exec(path);
    if (sc) {
      // An older console (or one without collab configured) does not know the service.
      if (sc[1] !== tenant.id) return problem(res, 404, "not_found", "Tenant not found");
      // The real collab service (collab-real.mjs): forwarded like web-admin's proxy, with a service token.
      if (collabProxy) return proxyCollab(req, res, u, sc[2], url, raw);
      if (!collab) return problem(res, 404, "not_found", "Service not found");
      if (faults[`collab:${sc[2]}`]) { const f = faults[`collab:${sc[2]}`]; return problem(res, f.status, f.code, f.title ?? "Error", f.detail ?? f.code); }
      if (collab.handle(req, res, u, sc[2], url, raw)) return;
      return problem(res, 404, "not_found", "Not found");
    }
    const m = /^\/tenants\/([^/]+)\/(.+)$/.exec(path);
    if (!m || m[1] !== tenant.id) return problem(res, 404, "not_found", "Tenant not found");
    const [, , rest] = m;
    const route = rest.replace(/\/[0-9a-f-]{36}(\/audio)?$/, "/:id$1");
    if (delays[route]) await new Promise((r) => setTimeout(r, delays[route]));
    if (faults[route]) { const f = faults[route]; return problem(res, f.status, f.code, f.title ?? "Error", f.detail ?? f.code); }
    const member = u.roles.some((r) => ["tenant_admin", "supervisor", "agent", "developer"].includes(r));

    if (req.method === "GET" && rest === "directory") {
      if (!member) return problem(res, 403, "forbidden", "Forbidden", "You do not have access to this tenant");
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const items = users.filter((x) => x.extension && !x.disabled)
        .map((x) => ({ extension: x.extension, name: x.display_name, label: x.label ?? null, is_me: x.id === u.id, user_id: x.directoryOnly ? null : x.id }))
        .filter((x) => !q || x.extension.startsWith(q) || x.name.toLowerCase().includes(q))
        .sort((a, b) => a.extension.localeCompare(b.extension));
      return send(res, 200, { items, truncated: false });
    }
    if (rest.startsWith("me/voicemail")) {
      if (!u.extension) return problem(res, 409, "no_extension", "No extension", "Your account has no extension, so it has no voicemail.");
      const box = boxes.get(u.extension) ?? [];
      const view = (x) => ({ id: x.id, folder: "inbox", created_at: x.created_at, read_at: x.read_at ?? null, caller_name: x.caller_name ?? null, caller_number: x.caller_number ?? null, duration_seconds: x.duration_seconds ?? 5, audio: x.audio !== false });
      if (req.method === "GET" && rest === "me/voicemail") return send(res, 200, { extension: u.extension, new: box.filter((x) => !x.read_at).length, total: box.length, items: box.map(view) });
      const vm = /^me\/voicemail\/([^/]+)(\/audio)?$/.exec(rest);
      const msg = vm && box.find((x) => x.id === vm[1]);
      if (!msg) return problem(res, 404, "not_found", "Not found", "That message is not in your mailbox");
      if (req.method === "GET" && vm[2]) {
        if (msg.audio === false) return problem(res, 404, "audio_missing", "Not found", "The recording for this message is missing");
        res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store" });
        res.end(wav());
        return;
      }
      if (req.method === "POST" && !vm[2]) {
        if (!["read", "unread"].includes(json.action)) return problem(res, 422, "validation", "Invalid request", "action");
        msg.read_at = json.action === "read" ? new Date().toISOString() : null;
        return send(res, 200, { ok: true });
      }
      if (req.method === "DELETE" && !vm[2]) {
        boxes.set(u.extension, box.filter((x) => x !== msg));
        res.writeHead(204).end();
        return;
      }
    }
    if (req.method === "GET" && rest === "agent/profile") {
      if (!u.extension || !u.roles.some((r) => ["agent", "supervisor", "tenant_admin"].includes(r))) return send(res, 200, { eligible: false, reason: "not_an_agent" });
      const a = agents.get(u.extension);
      if (!a) return send(res, 200, { eligible: false, reason: "not_an_agent" });
      return send(res, 200, { eligible: true, agent: a, queues: queues.get(u.extension) ?? [], queues_unavailable: false });
    }
    if (req.method === "PUT" && rest === "agent/state") {
      const a = u.extension ? agents.get(u.extension) : null;
      if (!a) return problem(res, 403, "not_an_agent", "Forbidden", "You are not a call-center agent");
      if (!["available", "away", "logged_out"].includes(json.state)) return problem(res, 422, "validation", "Invalid request", "state");
      Object.assign(a, { state: json.state, reason: json.state === "away" ? json.reason ?? "other" : null, since: new Date().toISOString() });
      return send(res, 200, { ok: true, pending: false, state: a.state });
    }    if (req.method === "GET" && rest === "agent/sip") {
      if (!u.extension) return problem(res, 422, "bad_request", "Bad request", "Your account has no extension. Ask an admin to link one in Users.");
      return send(res, 200, { extension: u.extension, sip_domain: tenant.domain, ha1: u.ha1, display_name: u.display_name, wss_url: wssUrl });
    }
    return problem(res, 404, "not_found", "Not found");
  });
  async function proxyCollab(req, res, u, rest, url, raw) {
    const headers = { authorization: `Bearer ${collabProxy.mint(u)}`, accept: req.headers.accept ?? "application/json" };
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    const ac = new AbortController();
    req.on("close", () => ac.abort());
    res.on("close", () => ac.abort());
    let r;
    try {
      r = await fetch(`${collabProxy.url}/api/v1/tenants/${tenant.id}/${rest}${url.search}`, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : raw, signal: ac.signal });
    } catch {
      return problem(res, 503, "service_unavailable", "Service unavailable", "The collab service did not answer.");
    }
    const out = { "cache-control": "no-store" };
    for (const h of ["content-type", "content-disposition"]) if (r.headers.get(h)) out[h] = r.headers.get(h);
    res.writeHead(r.status, out);
    if (!r.body) return res.end();
    try {
      for await (const chunk of r.body) res.write(chunk);
    } catch {
      /* either side went away */
    }
    res.end();
  }

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    agents,
    boxes,
    faults,
    delays,
    tokens,
    collab,
    /** Ends every session (as when an admin disables the user or the token expires). */
    revokeAll() { tokens.clear(); },
    stop() { server.close(); },
  };
}
