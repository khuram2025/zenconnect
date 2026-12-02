import { describe, expect, it } from "vitest";
import { subjectMatches } from "../src/events/bus.js";
import { makeEvent, parseEnvelope } from "../src/events/envelope.js";
import { uuidv7 } from "../src/lib/uuid.js";
import { TenantLive } from "../src/live/projection.js";
import { generatePassword, passwordProblem } from "../src/auth/password.js";
import { TokenIssuer } from "../src/auth/jwt.js";
import { createLocalJWKSet, jwtVerify } from "jose";

const T = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f";

describe("subjects and envelopes (ADR 0003)", () => {
  it("matches NATS wildcards", () => {
    expect(subjectMatches("zc.*.call.>", `zc.${T}.call.answered`)).toBe(true);
    expect(subjectMatches("zc.*.call.>", `zc.${T}.call`)).toBe(false);
    expect(subjectMatches(`zc.${T}.>`, `zc.other.call.answered`)).toBe(false);
    expect(subjectMatches("zc.*.agent.state_changed", `zc.${T}.agent.state_changed`)).toBe(true);
  });

  it("builds CloudEvents with the tenant in subject and body", () => {
    const { subject, envelope } = makeEvent({ tenantId: T, domain: "pbx", event: "extension.created", data: { extension: "1001" } });
    expect(subject).toBe(`zc.${T}.pbx.extension.created`);
    expect(envelope).toMatchObject({ specversion: "1.0", type: "zc.pbx.extension.created", tenantid: T, dataschema: "zc.pbx.extension.created/v1" });
    expect(envelope.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(() => makeEvent({ tenantId: T, domain: "Bad", event: "x", data: {} })).toThrow();
  });

  it("rejects envelopes whose tenant differs from the subject", () => {
    const { envelope } = makeEvent({ tenantId: T, domain: "call", event: "started", data: {} });
    expect(parseEnvelope(`zc.${T}.call.started`, JSON.stringify(envelope))).not.toBeNull();
    expect(parseEnvelope(`zc.someone-else.call.started`, JSON.stringify(envelope))).toBeNull();
    expect(parseEnvelope(`zc.${T}.call.started`, "not json")).toBeNull();
  });

  it("uuidv7 sorts by time", () => {
    expect(uuidv7(1000) < uuidv7(2000)).toBe(true);
  });
});

describe("passwords", () => {
  it("enforces length and variety", () => {
    expect(passwordProblem("short1")).toMatch(/12/);
    expect(passwordProblem("alllowercaseletters")).toMatch(/Mix/);
    expect(passwordProblem("Correct-horse-9")).toBeNull();
    expect(passwordProblem(generatePassword())).toBeNull();
  });
});

describe("JWT issuer", () => {
  it("mints short-lived EdDSA tokens verifiable with the JWKS", async () => {
    const { issuer } = await TokenIssuer.create(null);
    const token = await issuer.mint({ sub: "u1", aud: "ai-gateway", tid: T, roles: ["agent"], ttlSeconds: 9999 });
    const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet(issuer.jwks() as any), { issuer: "zenconnect", audience: "ai-gateway" });
    expect(protectedHeader.alg).toBe("EdDSA");
    expect(payload).toMatchObject({ sub: "u1", tid: T, roles: ["agent"] });
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(300);
    expect(payload.ext).toBeUndefined();
    await expect(issuer.mint({ sub: "u1", aud: "nope" as any, roles: [] })).rejects.toThrow();
  });

  it("adds the agent's own extension as the optional ext claim", async () => {
    const { issuer } = await TokenIssuer.create(null);
    const token = await issuer.mint({ sub: "u1", aud: "dialer", tid: T, roles: ["agent"], ext: "1001" });
    const { payload } = await jwtVerify(token, createLocalJWKSet(issuer.jwks() as any), { audience: "dialer" });
    expect(payload.ext).toBe("1001");
  });
});

describe("live projection", () => {
  const ev = (type: string, data: Record<string, unknown>, at: number) => {
    const [, domain, ...rest] = type.split(".");
    const e = makeEvent({ tenantId: T, domain: domain!, event: rest.join("."), data, time: at }).envelope;
    return e;
  };

  it("tracks queue, SLA, abandon and agent state from events", () => {
    const t = new TenantLive();
    const t0 = Date.now() - 60_000;
    t.apply(ev("zc.agent.state_changed", { extension: "1001", name: "Alice", state: "available" }, t0));
    t.apply(ev("zc.call.started", { call_uuid: "c1", caller_id_number: "+1", queue: "Sales" }, t0));
    t.apply(ev("zc.call.queued", { call_uuid: "c1", queue: "Sales" }, t0));
    expect(t.queues.get("Sales")).toMatchObject({ waiting: 1, offered: 1 });
    t.apply(ev("zc.call.offered", { call_uuid: "c1", agent_extension: "1001" }, t0 + 1000));
    expect(t.agents.get("1001")!.state).toBe("ringing");
    t.apply(ev("zc.call.answered", { call_uuid: "c1", agent_extension: "1001" }, t0 + 5000));
    expect(t.queues.get("Sales")).toMatchObject({ waiting: 0, answered: 1, answered_in_sla: 1 });
    t.apply(ev("zc.call.ended", { call_uuid: "c1" }, t0 + 35_000));
    expect(t.queues.get("Sales")!.handle_seconds).toBe(30);
    expect(t.agents.get("1001")).toMatchObject({ handled: 1, talk_seconds: 30 });

    t.apply(ev("zc.call.started", { call_uuid: "c2", queue: "Sales" }, t0));
    t.apply(ev("zc.call.queued", { call_uuid: "c2", queue: "Sales" }, t0));
    t.apply(ev("zc.call.ended", { call_uuid: "c2" }, t0 + 40_000));
    expect(t.queues.get("Sales")).toMatchObject({ offered: 2, abandoned: 1 });
  });

  it("round-trips through a snapshot", () => {
    const t = new TenantLive();
    t.apply(ev("zc.agent.state_changed", { extension: "1002", state: "away" }, Date.now()));
    const copy = TenantLive.fromSnapshot(JSON.parse(JSON.stringify(t.snapshot())));
    expect(copy.agents.get("1002")!.state).toBe("away");
  });
});
