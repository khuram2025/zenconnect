import { createHash, randomBytes } from "node:crypto";
import { Redis } from "ioredis";

export interface SessionData {
  user_id: string;
  created_at: number;
  /** Native clients (Chrome extension, Android, desktop) that sign in with a bearer token. */
  client?: string;
  device_name?: string;
  /** Idle lifetime in seconds for this session; the store's default when absent. */
  ttl?: number;
}

export interface SessionStore {
  create(data: SessionData): Promise<string>;
  get(token: string): Promise<SessionData | null>;
  destroy(token: string): Promise<void>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

// Only a hash of the cookie value is stored, so a leaked store cannot be replayed as cookies.
const keyOf = (token: string) => `zc:sess:${createHash("sha256").update(token).digest("hex")}`;
const newToken = () => randomBytes(32).toString("base64url");

/** Valkey-backed sessions with sliding expiry. */
export class ValkeySessions implements SessionStore {
  private r: Redis;
  constructor(url: string, private ttl: number) {
    this.r = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 2 });
  }
  async create(data: SessionData) {
    const t = newToken();
    await this.r.set(keyOf(t), JSON.stringify(data), "EX", data.ttl ?? this.ttl);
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
  async ready() {
    return true;
  }
  async close() {}
}
