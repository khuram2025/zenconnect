import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Db, Tx } from "../lib/db.js";
import { audit } from "../lib/audit.js";
import { notFound } from "../lib/problem.js";
import { ClientDocs } from "./client-docs.js";
import { AI_SCOPE, newKey, sha256, type ApiKeyAuth, type Verdict } from "./keys.js";

/**
 * Sign-in with OAuth for outside AI tools that take no key, such as ChatGPT (ADR 0175, migration 175). ZenConnect is
 * its own authorization server for one resource, /api/public/mcp:
 *   GET  /.well-known/oauth-protected-resource[/api/public/mcp]   which server signs people in (RFC 9728)
 *   GET  /.well-known/oauth-authorization-server                  its addresses and what it supports (RFC 8414)
 *   GET  /connect-ai-tool                                         the console page where an administrator approves
 *   POST /api/public/oauth/token                                  a code or refresh token for new tokens
 *   POST /api/public/oauth/revoke                                 the tool disconnects itself (RFC 7009)
 * Authorization code with PKCE (S256) only, public clients only, no registration. All of it answers 404 until a
 * company switches it on.
 */

export const SCOPE = "ai_tools";
export const CONNECT_PATH = "/connect-ai-tool";
export const MCP_PATH = "/api/public/mcp";
const CODE_SECONDS = 120;
const ACCESS_SECONDS = 3600;
const REFRESH_DAYS = 30;
/** A tool that lost the answer may repeat a refresh this soon; later, a used token counts as stolen. */
const REPEAT_SECONDS = 30;
/** Requests a minute of one connection: enough for a person's questions, too little to copy the call list in one go. */
export const RATE = 60;

const TOKEN_RE = /^zc([or])_[A-Za-z0-9_-]{43}$/;
export const isAccessToken = (s: string) => TOKEN_RE.exec(s)?.[1] === "o";
const secret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export interface Approval {
  client_id: string; redirect_uri: string; code_challenge: string; name: string; allowed: string[]; expires_in_days: number | null; person_id: string;
}

export class OAuthError extends Error {
  constructor(public error: string, message: string, public status = 400) { super(message); }
}
const badGrant = () => new OAuthError("invalid_grant", "This code or token is not valid any more. Connect again");

interface TokenRow {
  tenant_id: string; connection_id: string; kind: "access" | "refresh"; token_expires_at: Date; resource: string; ok: boolean;
  key_id: string; scopes: string[]; rate_per_minute: number; key_expires_at: Date | null; revoked_at: Date | null;
}

export class AiToolSignIn {
  /** https://host[:port] that people and AI tools use, or null: without it nothing here can be switched on. */
  readonly issuer: string | null;
  private used: { at: number; on: boolean } | null = null;

  constructor(publicUrl: string | null, private db: Db, private keys: ApiKeyAuth, readonly clients = new ClientDocs()) {
    const u = publicUrl && URL.canParse(publicUrl) ? new URL(publicUrl) : null;
    this.issuer = u?.protocol === "https:" ? u.origin : null;
  }

  get resource() { return `${this.issuer}${MCP_PATH}`; }

  /** The address of this server's MCP endpoint, however its host is written; no address means the only one there is. */
  isOurs(resource: string | undefined): boolean {
    if (resource === undefined) return true;
    return URL.canParse(resource) && new URL(resource).href.replace(/\/$/, "") === this.resource;
  }

  /** Whether any company uses this; looked up at most every few seconds. */
  async on(): Promise<boolean> {
    if (!this.issuer) return false;
    if (!this.used || Date.now() - this.used.at > 5_000) {
      const r = await this.db.platform((c) => c.query<{ on: boolean }>("SELECT ai_tool_sign_in_used() AS on"));
      this.used = { at: Date.now(), on: r.rows[0]!.on };
    }
    return this.used.on;
  }
  forget() { this.used = null; }

  /** What a refused request is told, so that the AI tool can find where to sign in. */
  async challenge(sentToken: boolean): Promise<string> {
    const plain = 'Bearer realm="zenconnect"';
    if (!(await this.on())) return plain;
    return `${plain}, resource_metadata="${this.issuer}/.well-known/oauth-protected-resource${MCP_PATH}", scope="${SCOPE}"${sentToken ? ', error="invalid_token"' : ""}`;
  }

  /** Writes down an approval inside the administrator's own transaction and returns the code for the tool. */
  async issueCode(c: Tx, tid: string, a: Approval): Promise<{ code: string; connection_id: string }> {
    const code = secret("zcc");
    await c.query("DELETE FROM ai_tool_codes WHERE expires_at < now() - interval '1 day'");
    const r = await c.query<{ connection_id: string }>(
      `INSERT INTO ai_tool_codes (tenant_id, code_sha256, client_id, redirect_uri, code_challenge, resource, name, allowed, expires_in_days, person_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(secs => $11)) RETURNING connection_id`,
      [tid, sha256(code), a.client_id, a.redirect_uri, a.code_challenge, this.resource, a.name, a.allowed, a.expires_in_days, a.person_id, CODE_SECONDS]);
    return { code, connection_id: r.rows[0]!.connection_id };
  }

  private async lookup(token: string): Promise<TokenRow | null> {
    if (!TOKEN_RE.test(token)) return null;
    return (await this.db.platform((c) => c.query<TokenRow>("SELECT * FROM ai_tool_token_lookup($1)", [sha256(token)]))).rows[0] ?? null;
  }

  /** An access token at the MCP address. Read from the database each time, so whatever ends it counts at once. */
  async verify(token: string): Promise<Verdict> {
    const t = isAccessToken(token) ? await this.lookup(token) : null;
    if (!t || t.kind !== "access" || !t.ok || t.resource !== this.resource) return { ok: false, reason: "unknown" };
    if (t.revoked_at) return { ok: false, reason: "revoked" };
    const now = Date.now();
    if (t.token_expires_at.getTime() <= now || (t.key_expires_at && t.key_expires_at.getTime() <= now)) return { ok: false, reason: "expired" };
    this.keys.touch(t.key_id);
    return { ok: true, key: { key_id: t.key_id, tenant_id: t.tenant_id, scopes: t.scopes, rate_per_minute: t.rate_per_minute } };
  }

  private async tokens(c: Tx, tid: string, connection: string) {
    // Neither token outlives the end the administrator chose.
    const out = { access: secret("zco"), refresh: secret("zcr") };
    const r = await c.query<{ s: number }>(
      `INSERT INTO ai_tool_tokens (tenant_id, connection_id, kind, token_sha256, expires_at)
       SELECT $1, $2, v.kind, v.sha, least(now() + make_interval(secs => v.secs), k.expires_at)
         FROM ai_tool_connections a JOIN api_keys k ON k.id = a.api_key_id,
              (VALUES ('access', $3::text, $4::int), ('refresh', $5, $6)) v (kind, sha, secs)
        WHERE a.id = $2 RETURNING floor(extract(epoch FROM expires_at - now()))::int AS s`,
      [tid, connection, sha256(out.access), ACCESS_SECONDS, sha256(out.refresh), REFRESH_DAYS * 86_400]);
    return { access_token: out.access, token_type: "Bearer", expires_in: r.rows[0]!.s, refresh_token: out.refresh, scope: SCOPE };
  }

  /** Ends a connection for good; false when it had ended before. */
  private async end(c: Tx, tid: string, connection: string, reason: string): Promise<boolean> {
    const r = await c.query<{ name: string }>(
      "UPDATE api_keys SET revoked_at = now() WHERE id = (SELECT api_key_id FROM ai_tool_connections WHERE id = $1) AND revoked_at IS NULL RETURNING name", [connection]);
    if (r.rowCount) await audit(c, tid, null, "ai_tool.ended", connection, { name: r.rows[0]!.name, reason });
    return !!r.rowCount;
  }

  // The two exchanges return null for a refusal instead of throwing: ending a connection after misuse must stay
  // written although the request fails.

  async redeem(p: { code: string; client_id: string; redirect_uri?: string; verifier: string }) {
    const sha = sha256(p.code);
    const tid = (await this.db.platform((c) => c.query<{ t: string | null }>("SELECT ai_tool_code_tenant($1) AS t", [sha]))).rows[0]!.t;
    if (!tid) return null;
    return this.db.tenant(tid, async (c) => {
      const a = (await c.query(
        `SELECT *, expires_at > now() AS fresh, ai_tool_sign_in_ok(tenant_id, client_id, person_id) AS ok FROM ai_tool_codes WHERE code_sha256 = $1 FOR UPDATE`, [sha])).rows[0];
      if (!a || a.client_id !== p.client_id || a.code_challenge !== challengeOf(p.verifier) || (p.redirect_uri !== undefined && a.redirect_uri !== p.redirect_uri)) return null;
      // Used before: somebody else has the code too, so what it opened is closed.
      if (a.used_at) { await this.end(c, tid, a.connection_id, "code_used_twice"); return null; }
      if (!a.fresh || !a.ok || a.resource !== this.resource) return null;
      await c.query("UPDATE ai_tool_codes SET used_at = now() WHERE id = $1", [a.id]);
      const k = newKey(); // its secret is dropped here: only tokens open this connection
      const key = (await c.query<{ id: string }>(
        `INSERT INTO api_keys (tenant_id, name, prefix, secret_sha256, scopes, rate_per_minute, expires_at, created_by)
         VALUES ($1, $2, $3, $4, ARRAY[$5::text], $6, now() + make_interval(days => $7::int), $8) RETURNING id`,
        [tid, a.name, k.prefix, k.sha256, AI_SCOPE, RATE, a.expires_in_days, a.person_id])).rows[0]!;
      await c.query(
        `INSERT INTO ai_tool_connections (id, tenant_id, api_key_id, allowed, approved_by, client_id, resource, person_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $5)`, [a.connection_id, tid, key.id, a.allowed, a.person_id, a.client_id, a.resource]);
      await audit(c, tid, null, "ai_tool.connected", a.connection_id, { name: a.name });
      return this.tokens(c, tid, a.connection_id);
    });
  }

  async refresh(token: string, clientId: string) {
    const t = await this.lookup(token);
    if (!t || t.kind !== "refresh" || t.revoked_at || !t.ok || t.resource !== this.resource) return null;
    return this.db.tenant(t.tenant_id, async (c) => {
      const r = (await c.query(
        `SELECT t.id, t.used_at, t.expires_at > now() AS fresh, t.used_at < now() - make_interval(secs => $2) AS late, a.client_id
           FROM ai_tool_tokens t JOIN ai_tool_connections a ON a.id = t.connection_id WHERE t.token_sha256 = $1 FOR UPDATE OF t`, [sha256(token), REPEAT_SECONDS])).rows[0];
      if (!r || r.client_id !== clientId || !r.fresh) return null;
      if (r.late) { await this.end(c, t.tenant_id, t.connection_id, "token_used_twice"); return null; }
      if (!r.used_at) await c.query("UPDATE ai_tool_tokens SET used_at = now() WHERE id = $1", [r.id]);
      await c.query("DELETE FROM ai_tool_tokens WHERE connection_id = $1 AND expires_at < now() - interval '1 day'", [t.connection_id]);
      return this.tokens(c, t.tenant_id, t.connection_id);
    });
  }

  /** The tool disconnects: either of its tokens ends the whole connection. Unknown tokens are not an error. */
  async disconnect(token: string, clientId: string) {
    const t = await this.lookup(token);
    if (!t) return;
    await this.db.tenant(t.tenant_id, async (c) => {
      const own = await c.query("SELECT 1 FROM ai_tool_connections WHERE id = $1 AND client_id = $2", [t.connection_id, clientId]);
      if (own.rowCount) await this.end(c, t.tenant_id, t.connection_id, "disconnected_by_tool");
    });
  }
}

/** The two documents an AI tool reads to find out how to sign in. */
export async function oauthMetadataRoutes(app: FastifyInstance, signIn: AiToolSignIn) {
  const serve = (body: () => object) => async (_req: FastifyRequest, reply: FastifyReply) => {
    if (!(await signIn.on())) throw notFound();
    return reply.header("Cache-Control", "no-store").send(body());
  };
  const resource = serve(() => ({
    resource: signIn.resource, resource_name: "ZenConnect", authorization_servers: [signIn.issuer], scopes_supported: [SCOPE], bearer_methods_supported: ["header"],
  }));
  app.get(`/.well-known/oauth-protected-resource${MCP_PATH}`, resource);
  app.get("/.well-known/oauth-protected-resource", resource);
  app.get("/.well-known/oauth-authorization-server", serve(() => ({
    issuer: signIn.issuer,
    authorization_endpoint: `${signIn.issuer}${CONNECT_PATH}`,
    token_endpoint: `${signIn.issuer}/api/public/oauth/token`,
    revocation_endpoint: `${signIn.issuer}/api/public/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  })));
}

export async function oauthTokenRoutes(app: FastifyInstance, signIn: AiToolSignIn) {
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, body));
  const limit = { config: { rateLimit: { max: 120, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => r.ip } } };

  /** The form fields, each at most once. A client that proves itself some other way is not one of ours. */
  const fields = (req: FastifyRequest): Record<string, string> => {
    if (typeof req.body !== "string") throw new OAuthError("invalid_request", "Send the fields as application/x-www-form-urlencoded");
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(req.body)) {
      if (Object.hasOwn(out, k)) throw new OAuthError("invalid_request", `${k.slice(0, 40)} was sent twice`);
      out[k] = v;
    }
    if (req.headers.authorization !== undefined || out.client_secret !== undefined || out.client_assertion !== undefined) {
      throw new OAuthError("invalid_client", "Only public clients with PKCE are supported", 401);
    }
    return out;
  };
  const need = (f: Record<string, string>, name: string): string => {
    if (!f[name]) throw new OAuthError("invalid_request", `${name} is missing`);
    return f[name];
  };
  const handle = (run: (f: Record<string, string>) => Promise<object>) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (!(await signIn.on())) throw notFound();
    try {
      return await run(fields(req));
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      return reply.status(e.status).send({ error: e.error, error_description: e.message });
    }
  };

  app.post("/token", limit, handle(async (f) => {
    const grant = need(f, "grant_type");
    if (grant !== "authorization_code" && grant !== "refresh_token") throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
    const client_id = need(f, "client_id");
    if (!signIn.isOurs(f.resource)) throw new OAuthError("invalid_target", `Tokens are given for ${signIn.resource} only`);
    let r: object | null;
    if (grant === "refresh_token") r = await signIn.refresh(need(f, "refresh_token"), client_id);
    else {
      const verifier = need(f, "code_verifier");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthError("invalid_request", "code_verifier must be 43 to 128 letters, digits or -._~");
      r = await signIn.redeem({ code: need(f, "code"), client_id, redirect_uri: f.redirect_uri, verifier });
    }
    if (!r) throw badGrant();
    return r;
  }));

  app.post("/revoke", limit, handle(async (f) => {
    await signIn.disconnect(need(f, "token"), need(f, "client_id"));
    return {};
  }));
}
