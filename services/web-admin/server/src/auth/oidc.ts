// OpenID Connect client for single sign-on (build plan P6-05, ADR 0035 section 6): discovery, authorization code
// with PKCE (S256), state and nonce, the token exchange with the client secret, and ID token checks (signature
// from the provider's JWKS, issuer, audience, expiry, nonce). jose does the signature work.
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }

const TIMEOUT_MS = 8000;
const discoveryCache = new Map<string, { at: number; d: Discovery }>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body };
}

/** The provider's endpoints (cached 10 minutes). The document's issuer must be the configured one. */
export async function discover(issuer: string): Promise<Discovery> {
  const hit = discoveryCache.get(issuer);
  if (hit && Date.now() - hit.at < 600_000) return hit.d;
  const r = await getJson(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
  const d = r.body as unknown as Discovery;
  if (r.status !== 200 || typeof d.authorization_endpoint !== "string" || typeof d.token_endpoint !== "string" || typeof d.jwks_uri !== "string") {
    throw new Error(`discovery failed (${r.status})`);
  }
  if (d.issuer !== issuer) throw new Error(`discovery issuer is ${String(d.issuer)}, not ${issuer}`);
  discoveryCache.set(issuer, { at: Date.now(), d });
  return d;
}

export function forgetProvider(issuer: string) {
  const d = discoveryCache.get(issuer)?.d;
  discoveryCache.delete(issuer);
  if (d) jwksCache.delete(d.jwks_uri);
}

export const randomToken = () => randomBytes(32).toString("base64url");
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export function authorizeUrl(d: Discovery, p: { clientId: string; redirectUri: string; scopes: string; state: string; nonce: string; verifier: string; loginHint?: string }): string {
  const u = new URL(d.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", p.clientId);
  u.searchParams.set("redirect_uri", p.redirectUri);
  u.searchParams.set("scope", p.scopes);
  u.searchParams.set("state", p.state);
  u.searchParams.set("nonce", p.nonce);
  u.searchParams.set("code_challenge", pkceChallenge(p.verifier));
  u.searchParams.set("code_challenge_method", "S256");
  if (p.loginHint) u.searchParams.set("login_hint", p.loginHint);
  return u.toString();
}

/** Exchanges the code and checks the ID token; returns its claims. */
export async function finish(d: Discovery, p: { clientId: string; clientSecret: string | null; redirectUri: string; code: string; verifier: string; nonce: string }): Promise<JWTPayload> {
  const form = new URLSearchParams({ grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, client_id: p.clientId, code_verifier: p.verifier });
  if (p.clientSecret) form.set("client_secret", p.clientSecret);
  const r = await getJson(d.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form });
  if (r.status !== 200 || typeof r.body.id_token !== "string") {
    throw new Error(`token exchange failed (${r.status} ${typeof r.body.error === "string" ? r.body.error : ""})`.trim());
  }
  let jwks = jwksCache.get(d.jwks_uri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(d.jwks_uri), { timeoutDuration: TIMEOUT_MS, cooldownDuration: 30_000 });
    jwksCache.set(d.jwks_uri, jwks);
  }
  const { payload } = await jwtVerify(r.body.id_token, jwks, {
    issuer: d.issuer, audience: p.clientId, algorithms: ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384", "EdDSA"], clockTolerance: 60,
  });
  if (payload.nonce !== p.nonce) throw new Error("nonce does not match");
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("no subject");
  return payload;
}

/** The person's e-mail from the usual claims (Entra ID often sends it as preferred_username or upn). */
export function emailOf(c: JWTPayload): string | null {
  for (const k of ["email", "preferred_username", "upn"]) {
    const v = c[k];
    if (typeof v === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return v.toLowerCase();
  }
  return null;
}

/** The groups claim as strings (a missing or odd claim is no groups). */
export function groupsOf(c: JWTPayload, claim: string): string[] {
  const v = claim.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), c);
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string").slice(0, 500);
  if (typeof v === "string") return [v];
  return [];
}

export type TenantRole = "tenant_admin" | "supervisor" | "agent" | "developer" | "quality" | "integration_admin" | "auditor";
const ORDER: TenantRole[] = ["tenant_admin", "supervisor", "agent", "developer", "quality", "integration_admin", "auditor"];

/** The union of the roles of every mapped group the person is in, else the default roles. Group names match without case. */
export function rolesFor(groups: string[], map: Array<{ group: string; roles: TenantRole[] }>, defaults: TenantRole[]): TenantRole[] {
  const mine = new Set(groups.map((g) => g.toLowerCase()));
  const got = new Set<TenantRole>();
  for (const m of map) if (mine.has(m.group.toLowerCase())) for (const r of m.roles) got.add(r);
  const out = got.size ? got : new Set(defaults);
  return ORDER.filter((r) => out.has(r));
}
