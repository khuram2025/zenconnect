// Bearer token check per ADR 0003 section 5: EdDSA (Ed25519) JWTs minted by
// web-admin, public keys from its JWKS (cached 10 minutes), claims
// iss=zenconnect, aud=ivr-studio, tid, roles, exp <= iat + 5 min.

import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface Principal {
  sub: string;
  tid: string | null;
  roles: string[];
  /** True only in AUTH_MODE=dev-insecure. */
  dev?: boolean;
}

export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403 = 401,
  ) {
    super(message);
  }
}

export interface JwksSource {
  /** Fetches the key set; `force` skips the cache (unknown kid). */
  keys(force?: boolean): Promise<Map<string, KeyObject>>;
}

interface Jwk {
  kty: string;
  crv?: string;
  x?: string;
  kid?: string;
  use?: string;
  alg?: string;
}

function parseJwks(doc: unknown): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  const list = (doc as { keys?: Jwk[] })?.keys;
  if (!Array.isArray(list)) throw new Error("JWKS has no keys array");
  for (const k of list) {
    if (k.kty !== "OKP" || k.crv !== "Ed25519" || !k.x || !k.kid) continue;
    if (k.use && k.use !== "sig") continue;
    keys.set(k.kid, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x }, format: "jwk" }));
  }
  return keys;
}

/** JWKS from a URL (web-admin) or a file (tests, air-gapped dev), cached for `ttlMs`. */
export class CachedJwks implements JwksSource {
  private cache?: { at: number; keys: Map<string, KeyObject> };
  private lastForced = 0;

  constructor(
    private readonly src: { url?: string; file?: string },
    private readonly ttlMs = 10 * 60_000,
  ) {
    if (!src.url && !src.file) throw new Error("JWKS needs a url or a file");
  }

  async keys(force = false): Promise<Map<string, KeyObject>> {
    const now = Date.now();
    // An unknown kid may refetch at most every 30 s, so bad tokens cannot hammer web-admin.
    const allowForce = force && now - this.lastForced > 30_000;
    if (this.cache && now - this.cache.at < this.ttlMs && !allowForce) return this.cache.keys;
    if (allowForce) this.lastForced = now;
    let doc: unknown;
    if (this.src.file) doc = JSON.parse(await readFile(this.src.file, "utf8"));
    else {
      const res = await fetch(this.src.url!, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
      doc = await res.json();
    }
    this.cache = { at: now, keys: parseJwks(doc) };
    return this.cache.keys;
  }
}

const b64 = (s: string) => Buffer.from(s, "base64url");

export interface VerifyOptions {
  audience: string;
  issuer?: string;
  clockSkewS?: number;
  maxLifetimeS?: number;
  now?: () => number;
}

export async function verifyJwt(token: string, jwks: JwksSource, opts: VerifyOptions): Promise<Principal> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError("Malformed token.");
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string; kid?: string; typ?: string };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(b64(h).toString("utf8"));
    claims = JSON.parse(b64(p).toString("utf8"));
  } catch {
    throw new AuthError("Malformed token.");
  }
  if (header.alg !== "EdDSA") throw new AuthError("Token must be signed with EdDSA.");
  if (!header.kid) throw new AuthError("Token has no key id.");
  let key = (await jwks.keys()).get(header.kid);
  if (!key) key = (await jwks.keys(true)).get(header.kid);
  if (!key) throw new AuthError("Token signed by an unknown key.");
  if (!cryptoVerify(null, Buffer.from(`${h}.${p}`), key, b64(s))) throw new AuthError("Bad token signature.");

  const now = Math.floor((opts.now ?? Date.now)() / 1000);
  const skew = opts.clockSkewS ?? 30;
  const iss = opts.issuer ?? "zenconnect";
  if (claims.iss !== iss) throw new AuthError("Wrong token issuer.");
  const aud = claims.aud;
  if (!(aud === opts.audience || (Array.isArray(aud) && aud.includes(opts.audience)))) throw new AuthError("Token is not for this service.");
  if (typeof claims.exp !== "number" || claims.exp + skew < now) throw new AuthError("Token expired.");
  if (typeof claims.iat !== "number" || claims.iat - skew > now) throw new AuthError("Token issued in the future.");
  if (claims.exp - claims.iat > (opts.maxLifetimeS ?? 300) + skew) throw new AuthError("Token lifetime is too long.");
  if (typeof claims.nbf === "number" && claims.nbf - skew > now) throw new AuthError("Token not yet valid.");
  if (typeof claims.sub !== "string" || !claims.sub) throw new AuthError("Token has no subject.");
  const roles = Array.isArray(claims.roles) ? claims.roles.filter((r): r is string => typeof r === "string") : [];
  const tid = typeof claims.tid === "string" ? claims.tid.toLowerCase() : null;
  return { sub: claims.sub, tid, roles };
}

export const ROLE = {
  read: ["platform_admin", "tenant_admin", "developer", "supervisor"],
  author: ["platform_admin", "tenant_admin", "developer"],
  publish: ["platform_admin", "tenant_admin"],
  /** The business-hours override ("closed now" / emergency switch). */
  override: ["platform_admin", "tenant_admin", "supervisor"],
} as const;

/** Role first, then tenant (ADR 0003). */
export function authorize(p: Principal, tenant: string, need: readonly string[]): void {
  if (!p.roles.some((r) => need.includes(r))) throw new AuthError(`Needs one of these roles: ${need.join(", ")}.`, 403);
  if (p.roles.includes("platform_admin")) return;
  if (p.tid !== tenant.toLowerCase()) throw new AuthError("Token is for a different tenant.", 403);
}
