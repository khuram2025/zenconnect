import { uuidv7 } from "../lib/uuid.js";

export type { Envelope } from "./types.js";
import type { Envelope } from "./types.js";

export const PLATFORM = "_platform";

/** zc.<tenant_id>.<domain>.<event> */
export function subjectFor(tenantId: string, domain: string, event: string): string {
  if (!/^[a-z]+$/.test(domain)) throw new Error(`bad domain ${domain}`);
  if (!/^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(event)) throw new Error(`bad event ${event}`);
  return `zc.${tenantId}.${domain}.${event}`;
}

export function makeEvent<T extends Record<string, unknown>>(opts: {
  tenantId: string;
  domain: string;
  event: string;
  data: T;
  subject?: string;
  correlationId?: string;
  version?: number;
  source?: string;
  time?: number;
}): { subject: string; envelope: Envelope<T> } {
  const type = `zc.${opts.domain}.${opts.event}`;
  return {
    subject: subjectFor(opts.tenantId, opts.domain, opts.event),
    envelope: {
      specversion: "1.0",
      id: uuidv7(),
      type,
      source: opts.source ?? "service/web-admin",
      time: new Date(opts.time ?? Date.now()).toISOString(),
      tenantid: opts.tenantId,
      ...(opts.correlationId ? { correlationid: opts.correlationId } : {}),
      ...(opts.subject ? { subject: opts.subject } : {}),
      datacontenttype: "application/json",
      dataschema: `${type}/v${opts.version ?? 1}`,
      data: opts.data,
    },
  };
}

/** Rejects envelopes whose tenant does not match the subject (ADR 0003 §3). */
export function parseEnvelope(subject: string, raw: string): Envelope | null {
  try {
    const env = JSON.parse(raw) as Envelope;
    const tid = subject.split(".")[1];
    if (env?.specversion !== "1.0" || typeof env.type !== "string" || env.tenantid !== tid) return null;
    return env;
  } catch {
    return null;
  }
}
