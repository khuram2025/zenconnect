// Domain events on NATS JetStream (ADR 0003 sections 2-3): subject
// zc.<tenant_id>.ivr.<event>, CloudEvents 1.0 envelope, UUIDv7 ids sent as
// Nats-Msg-Id for de-duplication, stream ZC_IVR created at start-up.

import { randomBytes } from "node:crypto";

export interface CloudEvent<T = unknown> {
  specversion: "1.0";
  id: string;
  type: string;
  source: string;
  time: string;
  tenantid: string;
  correlationid: string;
  subject?: string;
  datacontenttype: "application/json";
  dataschema: string;
  data: T;
}

export interface EventPublisher {
  publish(tenant: string, event: string, data: unknown, opts: { correlationId?: string; subject?: string }): Promise<CloudEvent>;
  close(): Promise<void>;
}

/** RFC 9562 UUID version 7: 48-bit Unix ms timestamp, then random bits. */
export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function envelope(tenant: string, event: string, data: unknown, opts: { correlationId?: string; subject?: string }): CloudEvent {
  const id = uuidv7();
  return {
    specversion: "1.0",
    id,
    type: `zc.ivr.${event}`,
    source: "service/ivr-studio",
    time: new Date().toISOString(),
    tenantid: tenant,
    correlationid: opts.correlationId ?? id,
    ...(opts.subject ? { subject: opts.subject } : {}),
    datacontenttype: "application/json",
    dataschema: `zc.ivr.${event}/v1`,
    data,
  };
}

export const subjectFor = (tenant: string, event: string) => `zc.${tenant}.ivr.${event}`;

/** Keeps events in memory; used when NATS_URL is unset and in tests. */
export class MemoryPublisher implements EventPublisher {
  readonly sent: Array<{ subject: string; event: CloudEvent }> = [];
  async publish(tenant: string, event: string, data: unknown, opts: { correlationId?: string; subject?: string }) {
    const ev = envelope(tenant, event, data, opts);
    this.sent.push({ subject: subjectFor(tenant, event), event: ev });
    return ev;
  }
  async close() {}
}

export class NatsPublisher implements EventPublisher {
  private constructor(
    private readonly nc: import("nats").NatsConnection,
    private readonly js: import("nats").JetStreamClient,
  ) {}

  static async connect(cfg: { url: string; user?: string; pass?: string }): Promise<NatsPublisher> {
    const nats = await import("nats");
    const nc = await nats.connect({ servers: cfg.url, user: cfg.user, pass: cfg.pass, name: "ivr-studio" });
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info("ZC_IVR");
    } catch {
      await jsm.streams.add({ name: "ZC_IVR", subjects: ["zc.*.ivr.>"] });
    }
    return new NatsPublisher(nc, nc.jetstream());
  }

  async publish(tenant: string, event: string, data: unknown, opts: { correlationId?: string; subject?: string }) {
    const ev = envelope(tenant, event, data, opts);
    const { headers } = await import("nats");
    const h = headers();
    h.set("Nats-Msg-Id", ev.id);
    await this.js.publish(subjectFor(tenant, event), new TextEncoder().encode(JSON.stringify(ev)), { msgID: ev.id, headers: h });
    return ev;
  }

  async close() {
    await this.nc.drain();
  }
}
