import { connect, headers, type KV, type NatsConnection, type Subscription } from "nats";
import type { Envelope } from "./envelope.js";
import { parseEnvelope } from "./envelope.js";

export type Handler = (subject: string, env: Envelope) => void;

/** NATS-style subject match: `*` = one token, `>` = one or more trailing tokens. */
export function subjectMatches(pattern: string, subject: string): boolean {
  const p = pattern.split(".");
  const s = subject.split(".");
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ">") return s.length > i;
    if (i >= s.length) return false;
    if (p[i] !== "*" && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}

/**
 * Event bus with local fan-out. With NATS configured, publish() goes to NATS and
 * everything received on `zc.>` is dispatched to local subscribers. publishLocal()
 * never leaves the process (used by the dev simulator so fake calls never land in
 * real JetStream streams).
 */
export class Bus {
  private subs = new Set<{ pattern: string; fn: Handler }>();
  private nc: NatsConnection | null = null;
  private natsSub: Subscription | null = null;

  static async create(nats: { url: string; user?: string; pass?: string } | null, log?: { info: (m: string) => void; error: (o: unknown, m: string) => void }) {
    const bus = new Bus();
    if (nats) {
      bus.nc = await connect({ servers: nats.url, user: nats.user, pass: nats.pass, name: "web-admin", maxReconnectAttempts: -1 });
      bus.natsSub = bus.nc.subscribe("zc.>");
      (async () => {
        for await (const m of bus.natsSub!) {
          const env = parseEnvelope(m.subject, m.string());
          if (env) bus.dispatch(m.subject, env);
        }
      })().catch((e) => log?.error(e, "nats subscription ended"));
      log?.info(`event bus connected to NATS ${nats.url}`);
    } else {
      log?.info("event bus running in-process (NATS_URL not set)");
    }
    return bus;
  }

  /**
   * Creates stream ZC_<DOMAIN> for the given event subjects when it is missing, and never
   * changes an existing one (its owner may manage it). Subjects must never cover `cmd`
   * subjects, or JetStream would answer requests with its own publish ack (ADR 0003 §2).
   */
  async ensureStream(domain: string, subjects: string[]): Promise<void> {
    if (!this.nc) return;
    if (subjects.some((s) => s.split(".")[2] === domain && (s.split(".")[3] === ">" || s.split(".")[3] === "cmd"))) {
      throw new Error(`stream subjects for ${domain} would capture commands`);
    }
    const jsm = await this.nc.jetstreamManager();
    const name = `ZC_${domain.toUpperCase()}`;
    try {
      await jsm.streams.info(name);
    } catch {
      await jsm.streams.add({ name, subjects, duplicate_window: 120_000_000_000 });
    }
  }

  /**
   * Key-value buckets (JetStream KV), for state another service watches, such as the published AI
   * agents (ADR 0026). Without NATS the values stay in this process (tests read them from kvLocal).
   */
  readonly kvLocal = new Map<string, Map<string, string>>();
  private kvs = new Map<string, Promise<KV>>();

  private bucket(name: string): Promise<KV> {
    let b = this.kvs.get(name);
    if (!b) {
      b = this.nc!.jetstream().views.kv(name, { history: 5 });
      b.catch(() => this.kvs.delete(name));
      this.kvs.set(name, b);
    }
    return b;
  }

  async kvPut(bucket: string, key: string, value: string): Promise<void> {
    if (!this.nc) {
      if (!this.kvLocal.has(bucket)) this.kvLocal.set(bucket, new Map());
      this.kvLocal.get(bucket)!.set(key, value);
      return;
    }
    await (await this.bucket(bucket)).put(key, value);
  }

  async kvDelete(bucket: string, key: string): Promise<void> {
    if (!this.nc) {
      this.kvLocal.get(bucket)?.delete(key);
      return;
    }
    await (await this.bucket(bucket)).delete(key);
  }

  /** NATS request/reply (ADR 0003 commands). Replies are plain JSON objects. */
  async request(subject: string, env: Envelope, timeoutMs = 3000): Promise<Record<string, unknown>> {
    if (!this.nc) throw new Error("NATS is not configured");
    const h = headers();
    h.set("Nats-Msg-Id", env.id);
    const m = await this.nc.request(subject, JSON.stringify(env), { timeout: timeoutMs, headers: h });
    return JSON.parse(m.string()) as Record<string, unknown>;
  }

  get hasNats(): boolean {
    return this.nc !== null;
  }

  get connected(): boolean {
    return this.nc ? !this.nc.isClosed() : true;
  }

  async publish(subject: string, env: Envelope): Promise<void> {
    if (!this.nc) return this.dispatch(subject, env);
    const h = headers();
    h.set("Nats-Msg-Id", env.id);
    this.nc.publish(subject, JSON.stringify(env), { headers: h });
  }

  publishLocal(subject: string, env: Envelope): void {
    this.dispatch(subject, env);
  }

  subscribe(pattern: string, fn: Handler): () => void {
    const s = { pattern, fn };
    this.subs.add(s);
    return () => this.subs.delete(s);
  }

  private dispatch(subject: string, env: Envelope) {
    for (const s of this.subs) {
      if (subjectMatches(s.pattern, subject)) {
        try {
          s.fn(subject, env);
        } catch {
          /* a bad subscriber must not break the others */
        }
      }
    }
  }

  async close() {
    await this.nc?.drain();
  }
}
