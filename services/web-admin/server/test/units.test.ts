import { describe, expect, it } from "vitest";
import { subjectMatches } from "../src/events/bus.js";
import { makeEvent, parseEnvelope } from "../src/events/envelope.js";
import { uuidv7 } from "../src/lib/uuid.js";
import { TenantLive } from "../src/live/projection.js";
import { generatePassword, passwordProblem, sipPasswordProblem } from "../src/auth/password.js";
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
  it("needs at least 5 characters for a sign-in password", () => {
    expect(passwordProblem("abcd")).toMatch(/5/);
    expect(passwordProblem("abcde")).toBeNull();
    expect(passwordProblem("x".repeat(257))).toMatch(/256/);
    expect(passwordProblem(generatePassword())).toBeNull();
  });
  it("needs 5 to 64 printable characters without spaces for a custom SIP password", () => {
    expect(sipPasswordProblem("1234")).toMatch(/5/);
    expect(sipPasswordProblem("12345")).toBeNull();
    expect(sipPasswordProblem("P@ss-word!9")).toBeNull();
    expect(sipPasswordProblem("has space")).toMatch(/spaces/);
    expect(sipPasswordProblem("pässwort")).toMatch(/spaces/);
    expect(sipPasswordProblem("x".repeat(65))).toMatch(/64/);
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

  it("follows a real queue call from pbx-control, the ACD and conv-intel (ADR 0004, 0005, 0010)", () => {
    const t = new TenantLive();
    const t0 = Date.now() - 120_000;
    const C = "7a1f0c2e-5b4d-4c3a-9e8f-1a2b3c4d5e6f";
    const K = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b10";
    const Q = "0193a1f2-0000-7000-8000-00000000000a";
    const stats = (waiting: number, answered: number, at: number) =>
      ev("zc.queue.stats_updated", { queue_id: Q, name: "sales", display_name: "Sales", number: "8000", waiting, longest_wait_seconds: waiting ? 4 : 0, today: { offered: 5, answered, abandoned: 1, short_abandoned: 0, answered_within_sla: answered }, sla_seconds: 20, service_level_pct: 80, avg_talk_seconds: 100, at: new Date(at).toISOString() }, at);

    t.apply(ev("zc.agent.state_changed", { agent_id: "a1", extension: "1001", display_name: "Alice", state: "logged_out", previous_state: null, since: new Date(t0).toISOString(), contact_id: null }, t0));
    expect(t.agents.get("1001")).toMatchObject({ name: "Alice", state: "offline" });
    t.apply(ev("zc.agent.state_changed", { agent_id: "a1", extension: "1001", display_name: "Alice", state: "available", since: new Date(t0).toISOString(), contact_id: null }, t0));
    t.apply(stats(0, 3, t0));

    t.apply(ev("zc.call.started", { call_id: C, direction: "inbound", caller_id_number: "+971501234567", caller_id_name: "Fatima", destination_number: "8000", extensions: [], started_at: new Date(t0).toISOString() }, t0));
    t.apply(ev("zc.call.answered", { call_id: C, answered_by_extension: null, answered_at: new Date(t0 + 200).toISOString() }, t0 + 200));
    expect(t.calls.get(C)).toMatchObject({ caller_name: "Fatima", answered_at: null, agent_extension: null });

    t.apply(ev("zc.queue.contact.enqueued", { contact_id: K, queue_id: Q, queue_name: "Sales", call_id: C, channel: "voice", language: "ar", intent: "billing", position: 1, enqueued_at: new Date(t0 + 300).toISOString() }, t0 + 300));
    t.apply(stats(1, 3, t0 + 400));
    expect(t.calls.get(C)).toMatchObject({ state: "queued", queue: "Sales", language: "ar", contact_id: K });
    expect(t.queues.get(Q)).toMatchObject({ name: "Sales", external: true, waiting: 1, offered: 5, answered: 3, service_level_pct: 80 });
    expect(t.queues.size).toBe(1);

    t.apply(ev("zc.queue.contact.offered", { contact_id: K, queue_id: Q, call_id: C, agent_id: "a1", extension: "1001", attempt: 1, wait_seconds: 2 }, t0 + 2000));
    t.apply(ev("zc.agent.state_changed", { agent_id: "a1", extension: "1001", display_name: "Alice", state: "reserved", contact_id: K, queue_id: Q, since: new Date(t0 + 2000).toISOString() }, t0 + 2000));
    expect(t.agents.get("1001")).toMatchObject({ state: "ringing", call_uuid: C });
    expect(t.calls.get(C)).toMatchObject({ state: "ringing", agent_extension: "1001" });

    t.apply(ev("zc.call.bridged", { call_id: C, contact_id: K, queue_id: Q, extension: "1001", agent_leg_id: "x", ring_seconds: 3 }, t0 + 5000));
    t.apply(ev("zc.queue.contact.answered", { contact_id: K, queue_id: Q, call_id: C, agent_id: "a1", extension: "1001", wait_seconds: 5, within_sla: true }, t0 + 5000));
    t.apply(ev("zc.agent.state_changed", { agent_id: "a1", extension: "1001", display_name: "Alice", state: "on_call", contact_id: K, queue_id: Q, since: new Date(t0 + 5000).toISOString() }, t0 + 5000));
    t.apply(stats(0, 4, t0 + 5100));
    expect(t.agents.get("1001")).toMatchObject({ state: "busy", call_uuid: C });
    expect(t.calls.get(C)).toMatchObject({ state: "talking", agent_extension: "1001", answered_at: t0 + 5000 });
    // The ACD's numbers are not counted twice.
    expect(t.queues.get(Q)).toMatchObject({ waiting: 0, answered: 4 });

    t.apply(ev("zc.insight.segment_transcribed", { call_id: C, agent_extension: "1001", queue_id: Q, segment_id: "s1", seq: 1, speaker: "customer", text: "مرحبا", lang: "ar" }, t0 + 8000));
    t.apply(ev("zc.insight.sentiment_scored", { call_id: C, speaker: "customer", score: -0.6, label: "negative", trend: "falling" }, t0 + 9000));
    t.apply(ev("zc.insight.suggestion_made", { call_id: C, suggestion_id: "g1", kind: "reply", title: "Apologise", text: "..." }, t0 + 9000));
    t.apply(ev("zc.insight.alert_raised", { call_id: C, alert_id: "al1", kind: "negative_sentiment", severity: "warning", message: "Caller is upset", agent_extension: "1001" }, t0 + 9000));
    t.apply(ev("zc.insight.alert_raised", { call_id: C, alert_id: "al1", kind: "negative_sentiment", severity: "critical", message: "Caller is very upset", agent_extension: "1001" }, t0 + 9500));
    const detail = t.callDetail(C)!;
    expect(detail.transcript).toEqual([expect.objectContaining({ speaker: "customer", text: "مرحبا", lang: "ar" })]);
    expect(detail.suggestions[0]).toMatchObject({ id: "g1", title: "Apologise" });
    expect(t.calls.get(C)!.sentiment).toBe(-0.6);
    expect(t.alerts).toHaveLength(1);
    expect(t.alerts[0]).toMatchObject({ id: "al1", severity: "critical", call_uuid: C });
    t.apply(ev("zc.insight.alert_resolved", { call_id: C, alert_id: "al1", kind: "negative_sentiment" }, t0 + 10_000));
    expect(t.alerts).toHaveLength(0);

    t.apply(ev("zc.call.ended", { call_id: C, ended_at: new Date(t0 + 65_000).toISOString(), duration_sec: 65, billsec: 65, hangup_cause: "NORMAL_CLEARING" }, t0 + 65_000));
    t.apply(ev("zc.agent.state_changed", { agent_id: "a1", extension: "1001", display_name: "Alice", state: "wrap_up", contact_id: K, queue_id: Q }, t0 + 65_000));
    expect(t.agents.get("1001")).toMatchObject({ state: "wrap_up", call_uuid: C, handled: 1, talk_seconds: 60 });
    t.apply(ev("zc.agent.state_changed", { agent_id: "a1", extension: "1001", display_name: "Alice", state: "away", reason: "break", contact_id: null }, t0 + 70_000));
    expect(t.agents.get("1001")).toMatchObject({ state: "away", reason: "break", call_uuid: null });

    // The browser's copy keeps the queue and contact links.
    const copy = TenantLive.fromSnapshot(JSON.parse(JSON.stringify(t.snapshot())));
    expect(copy.queueNames.get(Q)).toBe("Sales");
  });

  it("keeps one row per ACD queue, named by its display name", () => {
    const t = new TenantLive();
    const t0 = Date.now() - 10_000;
    const QD = "0193a1f2-0000-7000-8000-0000000000d1";
    // Contact events carry the queue's internal name; pbx-control's dial-plan fields must not name a queue.
    t.apply(ev("zc.call.started", { call_id: "x1", direction: "outbound", caller_id_number: "+99900123", queue: "zc_dial" }, t0));
    expect(t.calls.get("x1")!.queue).toBeNull();
    t.apply(ev("zc.queue.contact.enqueued", { contact_id: "kx", queue_id: QD, queue_name: "dialer_e2e", call_id: "x1", channel: "voice", enqueued_at: new Date(t0).toISOString() }, t0));
    t.apply(ev("zc.queue.stats_updated", { queue_id: QD, name: "dialer_e2e", display_name: "Dialer e2e", waiting: 1, longest_wait_seconds: 1, today: { offered: 1, answered: 0, abandoned: 0, answered_within_sla: 0 }, sla_seconds: 20, at: new Date(t0 + 1000).toISOString() }, t0 + 1000));
    t.apply(ev("zc.call.bridged", { call_id: "x1", contact_id: "kx", queue_id: QD, extension: "1001" }, t0 + 3000));
    t.apply(ev("zc.queue.contact.answered", { contact_id: "kx", queue_id: QD, call_id: "x1", extension: "1001", wait_seconds: 3 }, t0 + 3000));
    expect([...t.queues.values()].map((q) => q.name)).toEqual(["Dialer e2e"]);
    expect(t.calls.get("x1")).toMatchObject({ queue: "Dialer e2e", queue_id: QD, state: "talking" });
  });

  it("shows a direct extension call and frees the agent when it ends", () => {
    const t = new TenantLive();
    const t0 = Date.now() - 30_000;
    t.apply(ev("zc.agent.state_changed", { extension: "1002", display_name: "Bilal", state: "available" }, t0));
    t.apply(ev("zc.call.started", { call_id: "d1", direction: "internal", caller_id_number: "1003", caller_id_name: "Reception" }, t0));
    t.apply(ev("zc.call.answered", { call_id: "d1", answered_by_extension: "1002" }, t0 + 3000));
    expect(t.agents.get("1002")).toMatchObject({ state: "busy", call_uuid: "d1" });
    t.apply(ev("zc.call.ended", { call_id: "d1" }, t0 + 13_000));
    expect(t.agents.get("1002")).toMatchObject({ state: "available", call_uuid: null, handled: 1, talk_seconds: 10 });
  });

  it("puts a logged-out agent back to offline after a direct call, not available", () => {
    const t = new TenantLive();
    const t0 = Date.now() - 30_000;
    t.loadAcdWallboard({ agents: [{ extension: "1001", display_name: "Alice", state: "logged_out" }] });
    expect(t.agents.get("1001")).toMatchObject({ state: "offline" });
    t.apply(ev("zc.call.started", { call_id: "d2", direction: "internal", caller_id_number: "1003" }, t0));
    t.apply(ev("zc.call.answered", { call_id: "d2", answered_by_extension: "1001" }, t0 + 2000));
    expect(t.agents.get("1001")).toMatchObject({ state: "busy" });
    t.apply(ev("zc.call.ended", { call_id: "d2" }, t0 + 9000));
    expect(t.agents.get("1001")).toMatchObject({ state: "offline", call_uuid: null });
    // An unknown extension (never reported by the ACD) is offline, too.
    t.apply(ev("zc.call.started", { call_id: "d3", direction: "internal", caller_id_number: "1003" }, t0 + 10_000));
    t.apply(ev("zc.call.answered", { call_id: "d3", answered_by_extension: "1009" }, t0 + 11_000));
    t.apply(ev("zc.call.ended", { call_id: "d3" }, t0 + 15_000));
    expect(t.agents.get("1009")).toMatchObject({ state: "offline" });
  });

  it("seeds from the ACD wallboard snapshot", () => {
    const t = new TenantLive();
    const now = Date.now();
    t.loadAcdWallboard({
      at: new Date(now).toISOString(),
      queues: [{ queue_id: "q1", name: "support", display_name: "Support", waiting: 1, longest_wait_seconds: 12, today: { offered: 2, answered: 1, abandoned: 0, answered_within_sla: 1 }, sla_seconds: 30, service_level_pct: 100, avg_talk_seconds: 50, at: new Date(now).toISOString() }],
      contacts: [
        { contact_id: "k1", queue_id: "q1", channel: "voice", call_id: "w1", caller_number: "+15550100", caller_name: "Dana", status: "waiting", enqueued_at: new Date(now - 12_000).toISOString() },
        { contact_id: "k2", queue_id: "q1", channel: "voice", call_id: "w2", caller_number: "+15550101", caller_name: "Eli", status: "connected", enqueued_at: new Date(now - 60_000).toISOString() },
        { contact_id: "k3", queue_id: "q1", channel: "chat", call_id: null, conversation_id: "conv1", caller_number: "web", status: "waiting", enqueued_at: new Date(now).toISOString() },
      ],
      agents: [{ agent_id: "a2", extension: "1004", display_name: "Fay", state: "on_call", contact_id: "k2", since: new Date(now - 50_000).toISOString() }],
    });
    expect(t.queues.get("q1")).toMatchObject({ name: "Support", waiting: 1, offered: 2, sla_seconds: 30 });
    expect(t.calls.get("w1")).toMatchObject({ state: "queued", queue: "Support", caller_name: "Dana", caller_id_number: "+15550100" });
    expect(t.calls.get("w2")).toMatchObject({ state: "talking", agent_extension: "1004" });
    expect(t.calls.size).toBe(2);
    expect(t.agents.get("1004")).toMatchObject({ state: "busy", call_uuid: "w2", name: "Fay" });
  });

  it("round-trips through a snapshot", () => {
    const t = new TenantLive();
    t.apply(ev("zc.agent.state_changed", { extension: "1002", state: "away" }, Date.now()));
    const copy = TenantLive.fromSnapshot(JSON.parse(JSON.stringify(t.snapshot())));
    expect(copy.agents.get("1002")!.state).toBe("away");
  });
});

describe("voicemail file paths from pbx-control (routes/phone.ts)", () => {
  it("accepts only a message file in this extension's own box", async () => {
    const { ownVoicemailPath } = await import("../src/routes/phone.js");
    const ok = "default/acme.local/1001/msg_0b0e7d4c-1111-4222-8333-944444444401.wav";
    expect(ownVoicemailPath(ok, "acme.local", "1001")).toBe(ok);
    expect(ownVoicemailPath("default/acme.local/1001/msg_abc.mp3", "acme.local", "1001")).toBe("default/acme.local/1001/msg_abc.mp3");
    for (const bad of [
      "default/acme.local/1002/msg_abc.wav", // someone else's box
      "default/globex.local/1001/msg_abc.wav", // other tenant
      "default/acme.local/1001/../1002/msg_abc.wav",
      "../acme.local/1001/msg_abc.wav",
      "default/acme.local/1001/greeting_1.wav", // not a message
      "default/acme.local/1001/msg_abc.txt",
      "/etc/passwd",
      "acme.local/1001/msg_abc.wav",
      "",
    ]) expect(ownVoicemailPath(bad, "acme.local", "1001"), bad).toBeNull();
    expect(ownVoicemailPath(null, "acme.local", "1001")).toBeNull();
  });
});
