import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { cutWav } from "../src/routes/coaching.js";
import { RecordingFile } from "../src/lib/at-rest.js";

const suite = ADMIN_URL ? describe : describe.skip;

/** A 16-bit mono PCM WAV of `secs` seconds at 8 kHz whose every sample is its second number. */
function wavOf(secs: number): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(secs * rate * 2);
  for (let i = 0; i < secs * rate; i++) data.writeInt16LE(Math.floor(i / rate), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii"); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii"); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii"); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/**
 * Coaching (build plan P2-17, migration 096): moments flagged from scored calls, clips cut from the recording,
 * shares, plans; a clip plays only for coaches, the agent of the call and people it was shared with, and only
 * the clip's part of the recording; agents see their own clips and plans; companies are isolated.
 */
suite("Coaching (P2-17)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";
  let dir = "";
  const PW = "Coaching-Passw0rd!";
  const ids: Record<string, string> = {};
  const CALL = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b12";
  const CALL2 = "0193a1f2-7c1e-7b2a-9f00-5c3a2d1e4b13";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    const ext = async (tid: string, n: string) => (await root.post(`/tenants/${tid}/extensions`, { extension: n, display_name: `Ext ${n}` })).body.id;
    const people: Array<[string, string, string[], string | null]> = [
      [acme, "sup@acme.test", ["supervisor"], null],
      [acme, "lead@acme.test", ["supervisor"], null],
      [acme, "alice@acme.test", ["agent"], await ext(acme, "1001")],
      [acme, "bob@acme.test", ["agent"], await ext(acme, "1002")],
      [globex, "sup@globex.test", ["supervisor"], null],
    ];
    for (const [tid, email, roles, sip] of people) {
      const r = await root.post(`/tenants/${tid}/users`, { email, display_name: email.split("@")[0], roles, password: PW, ...(sip ? { sip_subscriber_id: sip } : {}) });
      expect(r.status).toBe(201);
      ids[email] = r.body.id;
    }
    // A recorded call answered by alice (1001), scored by conv-intel with one missed criterion; another scored call.
    dir = mkdtempSync(join(tmpdir(), "zc-coach-"));
    mkdirSync(join(dir, "acme.test", "20261216"), { recursive: true });
    writeFileSync(join(dir, "acme.test", "20261216", "call.wav"), wavOf(60));
    h.cfg.recordingsDir = dir;
    const fsDir = h.cfg.fsRecordingsDir;
    await dbi.admin.query(
      `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, end_stamp, duration, billsec, recording_path)
       VALUES ($1, $2, '+97150000', '1001', now(), now(), 62, 60, $3), ($1, $4, '+97150001', '1002', now(), now(), 30, 25, NULL)`,
      [acme, CALL, `${fsDir}/acme.test/20261216/call.wav`, CALL2]);
    const sc = (await dbi.admin.query(`INSERT INTO insight_scorecards (tenant_id, name, is_default) VALUES ($1, 'Support', true) RETURNING id`, [acme])).rows[0].id;
    await dbi.admin.query(`INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition) VALUES ($1, $2, 1, $3)`, [acme, sc, JSON.stringify({
      name: "Support", pass_pct: 80, sections: [{ id: "open", name: "Opening", weight: 1, criteria: [{ id: "verify", label: "Verified the caller's identity", method: "ai", weight: 1 }] }],
    })]);
    for (const [call, ext, answers, autoFail, pct] of [
      [CALL, "1001", [{ criterion_id: "verify", value: "no", score: 0, source: "ai", reason: "The agent read the account out before checking who was calling", evidence: [{ at_ms: 21000, quote: "your balance is" }] }], false, 55],
      [CALL2, "1002", [], true, 40],
    ] as const) {
      const conv = (await dbi.admin.query(`INSERT INTO insight_conversations (tenant_id, call_id, status, agent_extension, started_at) VALUES ($1, $2, 'ended', $3, now() - interval '1 hour') RETURNING id`, [acme, call, ext])).rows[0].id;
      await dbi.admin.query(
        `INSERT INTO insight_evaluations (tenant_id, conversation_id, scorecard_id, scorecard_version, agent_extension, score_pct, passed, auto_fail, needs_review, answers, sections)
         VALUES ($1, $2, $3, 1, $4, $5, false, $6, false, $7, $8)`,
        [acme, conv, sc, ext, pct, autoFail, JSON.stringify(answers), JSON.stringify([{ id: "open", name: "Opening", score_pct: pct }])]);
    }
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // Logins are rate limited: sign each person in once.
  const signedIn = new Map<string, ReturnType<typeof client>>();
  const as = async (email: string) => {
    if (!signedIn.has(email)) {
      const c = client(h.app);
      expect((await c.login(email, PW)).status).toBe(200);
      signedIn.set(email, c);
    }
    return signedIn.get(email)!;
  };

  it("cuts only the clip's part out of a WAV", async () => {
    const f = join(dir, "acme.test", "20261216", "call.wav");
    const rec = await RecordingFile.open(f, "x", { current: null, keys: new Map() });
    const cut = await cutWav(rec, 20_000, 25_000);
    await rec.close();
    expect(cut.toString("ascii", 0, 4)).toBe("RIFF");
    expect(cut.readUInt32LE(40)).toBe(5 * 8000 * 2);
    expect(cut.length).toBe(44 + 5 * 8000 * 2);
    expect(cut.readInt16LE(44)).toBe(20);
    expect(cut.readInt16LE(cut.length - 2)).toBe(24);
  });

  it("flags coaching moments from scored calls, for supervisors only", async () => {
    const sup = await as("sup@acme.test");
    const r = await sup.get(`/tenants/${acme}/coaching/moments`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items).toHaveLength(2);
    const [fail, missed] = r.body.items;
    expect(fail).toMatchObject({ call_id: CALL2, kind: "auto_fail", title: "Auto-fail on the scorecard", detail: "Weakest part: Opening 40%", recorded: false });
    expect(missed).toMatchObject({ call_id: CALL, kind: "missed", criterion_id: "verify", title: "Verified the caller's identity", at_ms: 21000,
      agent_user_id: ids["alice@acme.test"], agent_name: "alice", recorded: true, status: "open" });
    expect(missed.detail).toContain("before checking who was calling");
    ids.moment = missed.id;
    ids.failMoment = fail.id;
    // Flagging again adds nothing.
    expect((await sup.get(`/tenants/${acme}/coaching/moments?days=31`)).body.items).toHaveLength(2);
    expect((await (await as("alice@acme.test")).get(`/tenants/${acme}/coaching/moments`)).status).toBe(403);
    expect((await (await as("sup@globex.test")).get(`/tenants/${globex}/coaching/moments`)).body.items).toHaveLength(0);
  });

  it("cuts a clip from a moment; it plays for the coach and the agent of the call only, cut to its part", async () => {
    const sup = await as("sup@acme.test");
    const bad = await sup.post(`/tenants/${acme}/coaching/clips`, { call_id: CALL, start_ms: 30_000, end_ms: 20_000, title: "x" });
    expect(bad.status).toBe(422);
    expect((await sup.post(`/tenants/${acme}/coaching/clips`, { call_id: CALL2, start_ms: 0, end_ms: 5000, title: "No recording" })).body.errors[0].field).toBe("call_id");
    expect((await sup.post(`/tenants/${acme}/coaching/clips`, { call_id: CALL, start_ms: 0, end_ms: 400_000, title: "Long" })).status).toBe(422);
    expect((await sup.post(`/tenants/${acme}/coaching/clips`, { call_id: CALL, start_ms: 0, end_ms: 5000, title: "x", moment_id: ids.failMoment })).status).toBe(422);
    const r = await sup.post(`/tenants/${acme}/coaching/clips`, { call_id: CALL, start_ms: 18_000, end_ms: 28_000, title: "Identity check", note: "Ask first", moment_id: ids.moment });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ agent_user_id: ids["alice@acme.test"], agent_name: "alice", agent_extension: "1001", shared_with: [] });
    ids.clip = r.body.id;
    expect((await sup.get(`/tenants/${acme}/coaching/moments?status=clipped`)).body.items[0]).toMatchObject({ id: ids.moment, clip_id: ids.clip });

    const audio = `/tenants/${acme}/coaching/clips/${ids.clip}/audio`;
    const heard = await sup.get(audio);
    expect(heard.status).toBe(200);
    expect(heard.headers["content-type"]).toBe("audio/wav");
    expect(heard.headers["cache-control"]).toBe("private, no-store");
    expect(heard.body.length).toBe(44 + 10 * 8000 * 2);
    expect(heard.body.readInt16LE(44)).toBe(18);
    const part = await sup.get(audio, { range: "bytes=0-99" });
    expect(part.status).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 0-99/${44 + 10 * 8000 * 2}`);

    const alice = await as("alice@acme.test");
    expect((await alice.get(audio)).status).toBe(200);
    const bob = await as("bob@acme.test");
    expect((await bob.get(audio)).status).toBe(403);
    expect((await bob.get(`/tenants/${acme}/coaching/clips`)).body.items).toHaveLength(0);
    expect((await (await as("sup@globex.test")).get(`/tenants/${acme}/coaching/clips/${ids.clip}/audio`)).status).toBe(404);
    expect((await client(h.app).get(audio)).status).toBe(401);
    // Recording playback switched off for a person also stops their clips.
    await dbi.admin.query("UPDATE web_users SET recording_playback_allowed = false WHERE id = $1", [ids["alice@acme.test"]]);
    expect((await alice.get(audio)).status).toBe(403);
    await dbi.admin.query("UPDATE web_users SET recording_playback_allowed = true WHERE id = $1", [ids["alice@acme.test"]]);
    // Agents cannot cut or share clips.
    expect((await alice.post(`/tenants/${acme}/coaching/clips`, { call_id: CALL, start_ms: 0, end_ms: 5000, title: "Mine" })).status).toBe(403);
    expect((await alice.post(`/tenants/${acme}/coaching/clips/${ids.clip}/shares`, { user_ids: [ids["bob@acme.test"]] })).status).toBe(403);
  });

  it("shares a clip with a team lead, who can then play it", async () => {
    const sup = await as("sup@acme.test");
    expect((await sup.post(`/tenants/${acme}/coaching/clips/${ids.clip}/shares`, { user_ids: [ids["sup@globex.test"]] })).status).toBe(422);
    const r = await sup.post(`/tenants/${acme}/coaching/clips/${ids.clip}/shares`, { user_ids: [ids["bob@acme.test"]], note: "A good example to learn from" });
    expect(r.status).toBe(200);
    expect(r.body.shared_with.map((s: { name: string }) => s.name)).toEqual(["bob"]);
    const bob = await as("bob@acme.test");
    expect((await bob.get(`/tenants/${acme}/coaching/clips/${ids.clip}/audio`)).status).toBe(200);
    const list = (await bob.get(`/tenants/${acme}/coaching/clips`)).body.items;
    expect(list).toHaveLength(1);
    expect(list[0].about_me).toBe(false);
  });

  it("assigns a plan; the agent sees only their own and ticks steps off; the coach completes it", async () => {
    const sup = await as("sup@acme.test");
    expect((await sup.post(`/tenants/${acme}/coaching/plans`, { agent_user_id: ids["alice@acme.test"], title: "Identity", items: [] })).status).toBe(422);
    expect((await sup.post(`/tenants/${acme}/coaching/plans`, { agent_user_id: ids["alice@acme.test"], title: "Identity",
      items: [{ kind: "clip", text: "Listen" }] })).status).toBe(422);
    const r = await sup.post(`/tenants/${acme}/coaching/plans`, {
      agent_user_id: ids["alice@acme.test"], title: "Check identity first", goal: "Verify every caller before account details", due_on: "2027-01-15",
      items: [{ kind: "clip", clip_id: ids.clip, text: "Listen to the clip" }, { kind: "task", text: "Practise the identity script twice" }],
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "active", agent_name: "alice", due_on: "2027-01-15", items: [{ kind: "clip", clip_id: ids.clip, done_at: null }, { kind: "task" }] });
    ids.plan = r.body.id;
    const [step1, step2] = r.body.items;

    const alice = await as("alice@acme.test");
    const mine = (await alice.get(`/tenants/${acme}/coaching/plans`)).body.items;
    expect(mine.map((p: { id: string }) => p.id)).toEqual([ids.plan]);
    const bob = await as("bob@acme.test");
    expect((await bob.get(`/tenants/${acme}/coaching/plans`)).body.items).toHaveLength(0);
    expect((await bob.post(`/tenants/${acme}/coaching/plans/${ids.plan}/items/${step1.id}`, { done: true })).status).toBe(404);
    const done = await alice.post(`/tenants/${acme}/coaching/plans/${ids.plan}/items/${step1.id}`, { done: true });
    expect(done.status).toBe(200);
    expect(done.body.items[0].done_by).toBe(ids["alice@acme.test"]);
    expect((await alice.patch(`/tenants/${acme}/coaching/plans/${ids.plan}`, { status: "completed" })).status).toBe(403);

    await alice.post(`/tenants/${acme}/coaching/plans/${ids.plan}/items/${step2.id}`, { done: true });
    const closed = await sup.patch(`/tenants/${acme}/coaching/plans/${ids.plan}`, { status: "completed" });
    expect(closed.body.status).toBe("completed");
    expect(closed.body.completed_at).not.toBeNull();
    expect((await alice.post(`/tenants/${acme}/coaching/plans/${ids.plan}/items/${step2.id}`, { done: false })).status).toBe(409);
    expect((await (await as("sup@globex.test")).get(`/tenants/${globex}/coaching/plans`)).body.items).toHaveLength(0);
  });

  it("audits every change and playback, and a deleted clip no longer plays", async () => {
    const log = await dbi.admin.query("SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'coaching.%' ORDER BY id", [acme]);
    const acts = log.rows.map((r: { action: string }) => r.action);
    for (const a of ["coaching.clip.created", "coaching.clip.played", "coaching.clip.shared", "coaching.plan.created", "coaching.step.done", "coaching.plan.updated"]) {
      expect(acts).toContain(a);
    }
    const sup = await as("sup@acme.test");
    expect((await sup.post(`/tenants/${acme}/coaching/moments/${ids.failMoment}/dismiss`)).body.status).toBe("dismissed");
    expect((await sup.del(`/tenants/${acme}/coaching/clips/${ids.clip}`)).status).toBe(204);
    expect((await sup.get(`/tenants/${acme}/coaching/clips/${ids.clip}/audio`)).status).toBe(404);
    const plan = (await sup.get(`/tenants/${acme}/coaching/plans`)).body.items[0];
    expect(plan.items[0].clip_id).toBeNull();
  });

  it("lists the AI's moments; a person sends the feedback, and the agent answers (ADR 0060)", async () => {
    const C = `/tenants/${acme}/coaching`;
    const sup = await as("sup@acme.test");
    const alice = await as("alice@acme.test");
    // Off until an administrator switches it on.
    expect((await sup.get(`${C}/settings`)).body).toEqual({ ai_moments: false, can_change: false });
    expect((await sup.put(`${C}/settings`, { ai_moments: true })).status).toBe(403);
    expect((await alice.get(`${C}/settings`)).status).toBe(403);
    expect((await root.put(`${C}/settings`, { ai_moments: true })).body).toEqual({ ai_moments: true, can_change: true });
    expect((await sup.get(`${C}/settings`)).body.ai_moments).toBe(true);

    const conv = (await dbi.admin.query("SELECT id FROM insight_conversations WHERE call_id = $1", [CALL])).rows[0].id;
    await dbi.admin.query("INSERT INTO insight_coaching (tenant_id, conversation_id, moments, model) VALUES ($1, $2, $3, 'claude/x')", [acme, conv, JSON.stringify([
      { kind: "improve", title: "Sent the customer elsewhere", detail: "The customer was told to write.", suggestion: "Next time, open the case yourself.", quote: "you have to write an e-mail", seq: 3, at_ms: 6000 },
      { kind: "praise", title: "Clear next step", detail: "You named a time.", suggestion: "Keep giving an exact time.", quote: "tomorrow at ten", seq: 5, at_ms: 9000 },
    ])]);
    // days=32: flagging runs at most once a minute for the same number of days.
    const items = (await sup.get(`${C}/moments?days=32`)).body.items.filter((m: { source: string }) => m.source === "ai");
    expect(items.map((m: { kind: string }) => m.kind).sort()).toEqual(["improve", "praise"]);
    const improve = items.find((m: { kind: string }) => m.kind === "improve");
    expect(improve).toMatchObject({ title: "Sent the customer elsewhere", quote: "you have to write an e-mail", suggestion: "Next time, open the case yourself.", at_ms: 6000, agent_user_id: ids["alice@acme.test"], status: "open" });
    expect((await sup.get(`${C}/moments?days=33`)).body.items.filter((m: { source: string }) => m.source === "ai")).toHaveLength(2);

    const send = (who: typeof sup, b: Record<string, unknown>) => who.post(`${C}/feedback`, { agent_user_id: ids["alice@acme.test"], body: "Hi Alice, next time open the case yourself.", moment_ids: [improve.id], ai_drafted: true, ...b });
    expect((await send(alice, {})).status).toBe(403);
    expect((await send(sup, { body: "  " })).status).toBe(422);
    expect((await send(sup, { agent_user_id: ids["bob@acme.test"] })).body.errors[0].field).toBe("moment_ids"); // another agent's call
    expect((await send(sup, { agent_user_id: ids["sup@globex.test"], moment_ids: [] })).body.errors[0].field).toBe("agent_user_id");
    const sent = await send(sup, {});
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body).toMatchObject({ agent_name: "alice", created_by_name: "sup", read_at: null, reply: null, ai_drafted: true, moments: [{ id: improve.id, quote: "you have to write an e-mail" }] });
    expect((await sup.get(`${C}/moments?status=sent`)).body.items.map((m: { id: string }) => m.id)).toEqual([improve.id]);

    expect((await alice.get(`${C}/feedback`)).body.items).toMatchObject([{ id: sent.body.id, about_me: true }]);
    const bob = await as("bob@acme.test");
    expect((await bob.get(`${C}/feedback`)).body.items).toHaveLength(0);
    expect((await bob.post(`${C}/feedback/${sent.body.id}/read`, {})).status).toBe(404);
    expect((await sup.post(`${C}/feedback/${sent.body.id}/read`, {})).status).toBe(404); // only the agent reads it for themselves
    expect((await alice.post(`${C}/feedback/${sent.body.id}/read`, {})).body.read_at).not.toBeNull();
    expect((await alice.post(`${C}/feedback/${sent.body.id}/read`, { reply: "Will do." })).body.reply).toBe("Will do.");
    expect((await alice.post(`${C}/feedback/${sent.body.id}/read`, { reply: "Again" })).status).toBe(409);
    expect((await sup.get(`${C}/feedback`)).body.items[0]).toMatchObject({ reply: "Will do.", about_me: false });
    expect((await (await as("sup@globex.test")).get(`/tenants/${globex}/coaching/feedback`)).body.items).toHaveLength(0);
    const acts = (await dbi.admin.query("SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'coaching.%'", [acme])).rows.map((r: { action: string }) => r.action);
    for (const a of ["coaching.settings.changed", "coaching.feedback.sent", "coaching.feedback.read", "coaching.feedback.answered"]) expect(acts).toContain(a);

    // Erasing the conversation takes the customer's words along; the supervisor's own words stay.
    await dbi.admin.query("DELETE FROM insight_conversations WHERE id = $1", [conv]);
    expect((await sup.get(`${C}/feedback`)).body.items[0]).toMatchObject({ body: "Hi Alice, next time open the case yourself.", moments: [] });
    expect((await dbi.admin.query("SELECT 1 FROM coach_moments WHERE call_id = $1", [CALL])).rowCount).toBe(0);
  });
});
