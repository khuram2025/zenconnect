import { createHash, randomBytes } from "node:crypto";
import { Redis } from "ioredis";
import { Problem } from "../lib/problem.js";

export interface SessionData {
  user_id: string;
  created_at: number;
  /** Native clients (Chrome extension, Android, desktop) that sign in with a bearer token. */
  client?: string;
  device_name?: string;
  /** Idle lifetime in seconds for this session; the store's default when absent. */
  ttl?: number;
  /**
   * Password checked, second step still to do (ADR 0035): "verify" a code, or "setup" one first. Such a
   * session signs nobody in; only the /auth/login/mfa routes read it.
   */
  mfa_pending?: "verify" | "setup";
  /** Wrong codes so far in this sign-in (the token is replaced after each one). */
  mfa_fails?: number;
  /** What the second step will create: a browser session (cookie) or a native client's token. */
  mfa_client?: string;
  /** A single sign-on on its way to the identity provider (ADR 0035 s6): signs nobody in. user_id is "". */
  sso?: { provider: string; nonce: string; verifier: string; redirect_uri: string; next: string; saml_request?: string };
  /**
   * A SAML answer already checked at the assertion consumer service (ADR 0035 s14), waiting for the browser that
   * started the sign-in: only GET /auth/sso/saml/finish with the matching zc_sso cookie (bind) uses it.
   */
  sso_result?: { bind: string; provider: string; subject: string; email: string | null; name: string; groups: string[]; next: string };
  /** The person's session number when this began (migration 113): a higher one in the database signs it out. */
  epoch?: number;
  /** How the session was signed in, when not by password. */
  via?: "sso";
  /** The phone app's own record (mobile_devices, migration 125), for phone app sessions. */
  device_id?: string;
  // No regular user_id on these records. Only the phone allowlist can resolve them.
  phone?: { kind: "pair" | "device"; uid: string; tid: string; subscriber: string; expires: number; issuedBy?: string; extension?: string };
}

export interface SessionStore {
  create(data: SessionData): Promise<string>;
  get(token: string): Promise<SessionData | null>;
  destroy(token: string): Promise<void>;
  /** Ends the session whose token has this sessionHash() (one phone signed out from the console). */
  destroyHash(hash: string): Promise<void>;
  /** Reads and removes in one step: of two concurrent uses of a one-time token only one gets it. */
  take(token: string): Promise<SessionData | null>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

// Only a hash of the cookie value is stored, so a leaked store cannot be replayed as cookies.
/** SHA-256 (hex) of a session token: what the store keys on, and what mobile_devices keeps. */
export const sessionHash = (token: string) => createHash("sha256").update(token).digest("hex");
const keyOf = (token: string) => `zc:sess:${sessionHash(token)}`;
const newToken = () => randomBytes(32).toString("base64url");

/** The store refuses new sessions when its memory is full (maxmemory with noeviction); the ones it holds still work. */
export const SESSIONS_FULL = "sessions_full";
export function sessionsFull(e: unknown): unknown {
  return e instanceof Error && /^OOM\b/.test(e.message)
    ? new Problem(503, SESSIONS_FULL, "Sign-in is not possible right now",
      "Sign-in is not possible right now because the server is out of session memory. Tell your administrator.")
    : e;
}

/** Valkey-backed sessions with sliding expiry. */
export class ValkeySessions implements SessionStore {
  private r: Redis;
  constructor(url: string, private ttl: number) {
    this.r = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 2 });
  }
  async create(data: SessionData) {
    const t = newToken();
    try {
      await this.r.set(keyOf(t), JSON.stringify(data), "EX", data.ttl ?? this.ttl);
    } catch (e) {
      throw sessionsFull(e);
    }
    return t;
  }
  async get(token: string) {
    const k = keyOf(token);
    const v = await this.r.get(k);
    if (!v) return null;
    const d = JSON.parse(v) as SessionData;
    await this.r.expire(k, d.ttl ?? this.ttl);
    return d;
  }
  async destroy(token: string) {
    await this.r.del(keyOf(token));
  }
  async destroyHash(hash: string) {
    if (/^[0-9a-f]{64}$/.test(hash)) await this.r.del(`zc:sess:${hash}`);
  }
  async take(token: string) {
    const v = await this.r.getdel(keyOf(token));
    return v ? (JSON.parse(v) as SessionData) : null;
  }
  async ready() {
    try {
      return (await this.r.ping()) === "PONG";
    } catch {
      return false;
    }
  }
  async close() {
    this.r.disconnect();
  }
}

/** In-process sessions for local development and tests only. */
export class MemorySessions implements SessionStore {
  private m = new Map<string, { d: SessionData; exp: number }>();
  constructor(private ttl: number) {}
  async create(data: SessionData) {
    const t = newToken();
    this.m.set(keyOf(t), { d: data, exp: Date.now() + (data.ttl ?? this.ttl) * 1000 });
    return t;
  }
  async get(token: string) {
    const k = keyOf(token);
    const v = this.m.get(k);
    if (!v || v.exp < Date.now()) {
      this.m.delete(k);
      return null;
    }
    v.exp = Date.now() + (v.d.ttl ?? this.ttl) * 1000;
    return v.d;
  }
  async destroy(token: string) {
    this.m.delete(keyOf(token));
  }
  async destroyHash(hash: string) {
    this.m.delete(`zc:sess:${hash}`);
  }
  async take(token: string) {
    const k = keyOf(token);
    const v = this.m.get(k);
    this.m.delete(k);
    return v && v.exp >= Date.now() ? v.d : null;
  }
  async ready() {
    return true;
  }
  async close() {}
}
