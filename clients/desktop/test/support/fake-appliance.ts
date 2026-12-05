/**
 * A faithful stand-in for a ZenConnect appliance, for the desktop app's end-to-end tests:
 *  - HTTPS on 127.0.0.1 with a certificate from the install's own CA (like deploy/compose/certs.sh),
 *    publishing that CA at /ca.crt
 *  - the real console (services/web-admin's built web app) with the API calls the sign-in and
 *    browser phone make: /auth/login, /auth/me, /auth/logout, /tenants/{tid}/agent/sip
 *  - a SIP registrar and proxy on wss://…/sip/ws (RFC 7118) that challenges REGISTER (401) and
 *    INVITE (407) with MD5 digest against each extension's HA1, then relays requests and
 *    responses between the registered browsers, so the two WebRTC phones set up real media.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:https";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { testCa, type TestPki } from "./certs";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");
export const SIP_DOMAIN = "acme.local";
export const ha1 = (ext: string, password: string) => md5(`${ext}:${SIP_DOMAIN}:${password}`);

export interface FakeAppliance {
  origin: string;
  port: number;
  pki: TestPki;
  /** SIP messages seen, for assertions ("REGISTER 1001", "INVITE 1002->1001", …). */
  sipLog: string[];
  registered(ext: string): boolean;
  close(): Promise<void>;
}

export interface FakeOptions {
  webDist: string;
  /** Extra static files served under /__peer/ (the remote test phone). */
  peerDir?: string;
  publishCa?: boolean;
  users?: Record<string, { password: string; email?: string; name: string }>;
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".map": "application/json" };

interface Sip {
  first: string;
  method: string | null;
  status: number | null;
  ruriUser: string | null;
  headers: Array<[string, string]>;
  body: string;
}

const COMPACT: Record<string, string> = { v: "via", f: "from", t: "to", i: "call-id", m: "contact", l: "content-length", c: "content-type", k: "supported" };

function parseSip(raw: string): Sip {
  const sep = raw.indexOf("\r\n\r\n");
  const head = sep >= 0 ? raw.slice(0, sep) : raw;
  const body = sep >= 0 ? raw.slice(sep + 4) : "";
  const [first, ...lines] = head.split("\r\n");
  const headers: Array<[string, string]> = [];
  for (const l of lines) {
    const i = l.indexOf(":");
    if (i < 0) continue;
    const n = l.slice(0, i).trim().toLowerCase();
    headers.push([COMPACT[n] ?? n, l.slice(i + 1).trim()]);
  }
  const resp = /^SIP\/2\.0 (\d{3})/.exec(first!);
  const req = /^([A-Z]+) (\S+) SIP\/2\.0/.exec(first!);
  const ruriUser = req ? (/^sips?:([^@;]+)@/.exec(req[2]!)?.[1] ?? null) : null;
  return { first: first!, method: req?.[1] ?? null, status: resp ? Number(resp[1]) : null, ruriUser, headers, body };
}

const hdr = (m: Sip, n: string) => m.headers.find(([k]) => k === n)?.[1];
const hdrs = (m: Sip, n: string) => m.headers.filter(([k]) => k === n).map(([, v]) => v);

function digestParams(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  for (const m of h.replace(/^Digest\s+/i, "").matchAll(/(\w+)=("([^"]*)"|[^,\s]+)/g)) out[m[1]!.toLowerCase()] = m[3] ?? m[2]!;
  return out;
}

function reply(req: Sip, status: number, reason: string, extra: string[] = []): string {
  const lines = [`SIP/2.0 ${status} ${reason}`];
  for (const v of hdrs(req, "via")) lines.push(`Via: ${v}`);
  lines.push(`From: ${hdr(req, "from")}`);
  let to = hdr(req, "to") ?? "";
  if (status >= 200 && !/;tag=/.test(to)) to += `;tag=${randomBytes(4).toString("hex")}`;
  lines.push(`To: ${to}`, `Call-ID: ${hdr(req, "call-id")}`, `CSeq: ${hdr(req, "cseq")}`, ...extra, "Server: ZenConnect-FakeAppliance", "Content-Length: 0", "", "");
  return lines.join("\r\n");
}

export async function startFakeAppliance(opts: FakeOptions): Promise<FakeAppliance> {
  const pki = testCa({ fresh: true });
  const users = opts.users ?? { "1001": { password: "desk-secret", email: "dana@acme.local", name: "Dana Agent" }, "1002": { password: "peer-secret", name: "Omar Caller" } };
  const sessions = new Set<string>();
  const sipLog: string[] = [];
  const regs = new Map<string, WebSocket>();
  const calls = new Map<string, [WebSocket, WebSocket]>();
  const nonces = new Set<string>();
  const me = {
    user: { id: "u-1001", tenant_id: "t1", email: users["1001"]!.email, display_name: users["1001"]!.name, roles: ["agent"], sip_subscriber_id: "s-1001", extension: "1001" },
    tenants: [{ id: "t1", slug: "acme", name: "Acme", sip_domain: SIP_DOMAIN }],
  };

  const json = (res: import("node:http").ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const cookie = (req: import("node:http").IncomingMessage) => /(?:^|;\s*)zc_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];

  const server: Server = createServer({ key: readFileSync(join(pki.dir, "server.key")), cert: pki.leafPem }, (req, res) => {
    const url = new URL(req.url ?? "/", "https://x");
    const p = url.pathname;
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (p === "/healthz") return void res.end("ok");
      if (p === "/ca.crt") {
        if (opts.publishCa === false) return json(res, 404, { code: "not_found" });
        res.writeHead(200, { "content-type": "application/x-x509-ca-cert" });
        return void res.end(pki.caPem);
      }
      if (p.startsWith("/api/v1/")) {
        const authed = !!cookie(req) && sessions.has(cookie(req)!);
        if (p === "/api/v1/auth/login" && req.method === "POST") {
          // The console sends this header on every call (CSRF guard in web-admin).
          if (req.headers["x-requested-with"] !== "zenconnect") return json(res, 403, { code: "csrf" });
          const b = JSON.parse(body || "{}");
          if (b.email !== users["1001"]!.email || b.password !== users["1001"]!.password) return json(res, 401, { code: "invalid_credentials", title: "Wrong email or password" });
          const sid = randomBytes(16).toString("hex");
          sessions.add(sid);
          return json(res, 200, me, { "set-cookie": `zc_session=${sid}; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict` });
        }
        if (p === "/api/v1/auth/logout") {
          const c = cookie(req);
          if (c) sessions.delete(c);
          res.writeHead(204, { "set-cookie": "zc_session=; Path=/; Max-Age=0" });
          return void res.end();
        }
        if (!authed) return json(res, 401, { code: "unauthorized", title: "Sign in" });
        if (p === "/api/v1/auth/me") return json(res, 200, me);
        if (p === "/api/v1/tenants/t1/agent/sip") {
          return json(res, 200, { extension: "1001", sip_domain: SIP_DOMAIN, ha1: ha1("1001", users["1001"]!.password), display_name: users["1001"]!.name, wss_url: null });
        }
        return json(res, 404, { code: "not_found", title: "Not found in the fake appliance" });
      }
      if (p.startsWith("/__peer/") && opts.peerDir) return serveFile(res, opts.peerDir, p.slice("/__peer/".length), false);
      return serveFile(res, opts.webDist, p, true);
    });
  });

  function serveFile(res: import("node:http").ServerResponse, root: string, rel: string, spa: boolean) {
    let f = normalize(join(root, decodeURIComponent(rel)));
    if (!f.startsWith(normalize(root))) return json(res, 403, { code: "forbidden" });
    if (!existsSync(f) || statSync(f).isDirectory()) {
      if (!spa) return json(res, 404, { code: "not_found" });
      f = join(root, "index.html");
    }
    res.writeHead(200, { "content-type": TYPES[extname(f)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(f));
  }

  const wss = new WebSocketServer({ server, path: "/sip/ws", handleProtocols: (protos) => (protos.has("sip") ? "sip" : false) });
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const raw = data.toString();
      if (!raw.trim()) return; // keep-alive CRLF
      const m = parseSip(raw);
      const callId = hdr(m, "call-id") ?? "";
      const send = (s: string) => ws.send(s);

      // Responses and in-dialog / follow-up requests go to the other leg of the call.
      const legs = calls.get(callId);
      if (m.status !== null) {
        const other = legs ? (legs[0] === ws ? legs[1] : legs[0]) : null;
        if (other) other.send(raw);
        if (m.status >= 200 && /INVITE/.test(hdr(m, "cseq") ?? "")) sipLog.push(`${m.status} INVITE`);
        return;
      }
      const method = m.method!;
      if (method === "REGISTER") {
        const auth = digestParams(hdr(m, "authorization"));
        const user = auth.username ?? m.ruriUser ?? "";
        const u = users[user];
        if (!auth.response || !u || !nonces.has(auth.nonce ?? "")) return challenge(m, 401, send);
        const ha2 = md5(`REGISTER:${auth.uri}`);
        const expect = auth.qop ? md5(`${ha1(user, u.password)}:${auth.nonce}:${auth.nc}:${auth.cnonce}:${auth.qop}:${ha2}`) : md5(`${ha1(user, u.password)}:${auth.nonce}:${ha2}`);
        if (expect !== auth.response) return send(reply(m, 403, "Forbidden"));
        const contact = hdr(m, "contact") ?? "";
        const expires = Number(/expires=(\d+)/.exec(contact)?.[1] ?? hdr(m, "expires") ?? 300);
        if (expires === 0) regs.delete(user);
        else regs.set(user, ws);
        sipLog.push(`REGISTER ${user}${expires === 0 ? " (off)" : ""}`);
        return send(reply(m, 200, "OK", expires ? [`Contact: ${contact.replace(/;expires=\d+/, "")};expires=${expires}`] : []));
      }
      if (legs) {
        const other = legs[0] === ws ? legs[1] : legs[0];
        if (method === "BYE" || method === "CANCEL") sipLog.push(method);
        return other.send(raw);
      }
      if (method === "ACK") return; // ACK for our own 401/407
      if (method === "INVITE") {
        const auth = digestParams(hdr(m, "proxy-authorization"));
        const caller = /sips?:([^@;>]+)@/.exec(hdr(m, "from") ?? "")?.[1] ?? "";
        const u = users[caller];
        if (!auth.response || !u || !nonces.has(auth.nonce ?? "")) return challenge(m, 407, send);
        const ha2 = md5(`INVITE:${auth.uri}`);
        const expect = auth.qop ? md5(`${ha1(caller, u.password)}:${auth.nonce}:${auth.nc}:${auth.cnonce}:${auth.qop}:${ha2}`) : md5(`${ha1(caller, u.password)}:${auth.nonce}:${ha2}`);
        if (expect !== auth.response) return send(reply(m, 403, "Forbidden"));
        const target = regs.get(m.ruriUser ?? "");
        sipLog.push(`INVITE ${caller}->${m.ruriUser}`);
        if (!target || target.readyState !== target.OPEN) return send(reply(m, 480, "Temporarily Unavailable"));
        calls.set(callId, [ws, target]);
        send(reply(m, 100, "Trying"));
        // The phone system names the caller to the callee (P-Asserted-Identity, as FreeSWITCH does).
        const withPai = raw.replace("\r\n\r\n", `\r\nP-Asserted-Identity: "${u.name}" <sip:${caller}@${SIP_DOMAIN}>\r\n\r\n`);
        return target.send(withPai);
      }
      if (method === "OPTIONS") return send(reply(m, 200, "OK"));
      return send(reply(m, 405, "Method Not Allowed"));
    });
    ws.on("close", () => {
      for (const [k, v] of regs) if (v === ws) regs.delete(k);
    });
  });

  function challenge(m: Sip, code: 401 | 407, send: (s: string) => void) {
    const nonce = randomBytes(12).toString("hex");
    nonces.add(nonce);
    const h = code === 401 ? "WWW-Authenticate" : "Proxy-Authenticate";
    send(reply(m, code, code === 401 ? "Unauthorized" : "Proxy Authentication Required", [`${h}: Digest realm="${SIP_DOMAIN}", nonce="${nonce}", algorithm=MD5, qop="auth"`]));
  }

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `https://127.0.0.1:${port}`,
    port,
    pki,
    sipLog,
    registered: (ext) => regs.has(ext),
    close: () =>
      new Promise((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
