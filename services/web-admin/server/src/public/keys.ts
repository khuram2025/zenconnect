import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../lib/db.js";

/**
 * API keys for the public REST API (build plan P3-13, migration 085, ADR 0028).
 *
 * A key is `zck_<prefix>_<secret>`: a 12-character public prefix (lower-case letters and digits) that
 * finds the key, and 43 characters of base64url secret (32 random bytes). Only the SHA-256 of the
 * secret is stored; the full key is shown once. Lookups are cached for at most CACHE_MS, so a key that
 * is revoked or expires stops working within that time on every instance (at once on the instance
 * that revoked it).
 */
export const KEY_RE = /^zck_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;
export const CACHE_MS = 30_000;
const MISS_MS = 5_000;
const TOUCH_MS = 60_000;

/** What a key may do. `<area>:read` covers GET; `<area>:write` covers changes (and implies read). */
export const SCOPES: Record<string, string> = {
  "callbacks:read": "Read callback requests",
  "callbacks:write": "Create and cancel callback requests",
  "directory:read": "Read people and their extensions",
  "queues:read": "Read queues and their live figures",
  "calls:read": "Read the call list with callers' numbers, and call totals",
  "directory:write": "Directory sync (SCIM 2.0): create, change and disable people and groups",
};

/**
 * The scope of a key made by approving an outside AI tool (ADR 0174). It opens /api/public/mcp and no REST call,
 * and is left out of SCOPES so that nobody can pick it for an ordinary key.
 */
export const AI_SCOPE = "ai_tools:read";

export function hasScope(scopes: readonly string[], need: string): boolean {
  if (scopes.includes(need)) return true;
  const [area, op] = need.split(":");
  return op === "read" && scopes.includes(`${area}:write`);
}

const ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789";

export function newKey(): { key: string; prefix: string; sha256: string } {
  const b = randomBytes(12);
  let prefix = "";
  for (const x of b) prefix += ALPHA[x % ALPHA.length];
  const secret = randomBytes(32).toString("base64url");
  return { key: `zck_${prefix}_${secret}`, prefix, sha256: sha256(secret) };
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface KeyRow {
  id: string;
  tenant_id: string;
  secret_sha256: string;
  scopes: string[];
  rate_per_minute: number;
  expires_at: Date | null;
  revoked_at: Date | null;
}

export interface ApiKeyPrincipal {
  key_id: string;
  tenant_id: string;
  scopes: string[];
  rate_per_minute: number;
}

export type Verdict =
  | { ok: true; key: ApiKeyPrincipal }
  | { ok: false; reason: "malformed" | "unknown" | "revoked" | "expired" };

/** Verifies keys, with a short cache, per-key rate limits and a last-used note at most once a minute. */
export class ApiKeyAuth {
  private cache = new Map<string, { row: KeyRow | null; at: number }>();
  private windows = new Map<string, { start: number; count: number }>();
  private touched = new Map<string, number>();

  constructor(private db: Db, private now: () => number = Date.now) {}

  async verify(raw: string): Promise<Verdict> {
    const m = KEY_RE.exec(raw);
    if (!m) return { ok: false, reason: "malformed" };
    const [, prefix, secret] = m as unknown as [string, string, string];
    const row = await this.lookup(prefix);
    if (!row) return { ok: false, reason: "unknown" };
    const want = Buffer.from(row.secret_sha256, "hex");
    const got = Buffer.from(sha256(secret), "hex");
    if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "unknown" };
    const t = this.now();
    if (row.revoked_at && row.revoked_at.getTime() <= t) return { ok: false, reason: "revoked" };
    if (row.expires_at && row.expires_at.getTime() <= t) return { ok: false, reason: "expired" };
    this.touch(row.id);
    return { ok: true, key: { key_id: row.id, tenant_id: row.tenant_id, scopes: row.scopes, rate_per_minute: row.rate_per_minute } };
  }

  private async lookup(prefix: string): Promise<KeyRow | null> {
    const t = this.now();
    const c = this.cache.get(prefix);
    if (c && t - c.at < (c.row ? CACHE_MS : MISS_MS)) return c.row;
    const r = await this.db.platform((x) => x.query<KeyRow>("SELECT * FROM api_key_lookup($1)", [prefix]));
    const row = r.rows[0] ?? null;
    if (this.cache.size > 10_000) this.cache.clear();
    this.cache.set(prefix, { row, at: t });
    return row;
  }

  /** Drops a cached key (after a revoke on this instance, so it stops at once here). */
  forget(prefix: string): void {
    this.cache.delete(prefix);
  }

  /**
   * Counts one request against the key's per-minute limit (fixed one-minute windows).
   * Returns the remaining allowance, or the seconds to wait when the limit is reached.
   */
  take(key: ApiKeyPrincipal): { ok: true; remaining: number; reset: number } | { ok: false; retryAfter: number } {
    const t = this.now();
    const start = Math.floor(t / 60_000) * 60_000;
    let w = this.windows.get(key.key_id);
    if (!w || w.start !== start) {
      w = { start, count: 0 };
      this.windows.set(key.key_id, w);
      if (this.windows.size > 10_000) for (const [k, v] of this.windows) if (v.start !== start) this.windows.delete(k);
    }
    const reset = Math.max(1, Math.ceil((start + 60_000 - t) / 1000));
    if (w.count >= key.rate_per_minute) return { ok: false, retryAfter: reset };
    w.count++;
    return { ok: true, remaining: key.rate_per_minute - w.count, reset };
  }

  private touch(id: string) {
    const t = this.now();
    const last = this.touched.get(id) ?? 0;
    if (t - last < TOUCH_MS) return;
    this.touched.set(id, t);
    if (this.touched.size > 10_000) this.touched.clear();
    this.db.platform((x) => x.query("SELECT api_key_touch($1)", [id])).catch(() => this.touched.delete(id));
  }
}
