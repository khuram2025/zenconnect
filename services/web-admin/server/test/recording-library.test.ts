import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { readFormat } from "../src/lib/wav-peaks.js";

const suite = ADMIN_URL ? describe : describe.skip;
const PW = "Library-Passw0rd!";

/** A 16-bit PCM WAV at 8 kHz: `seconds` long, `channels` channels, each channel's level given (0..1). */
function wav(seconds: number, levels: number[]): Buffer {
  const rate = 8000;
  const ch = levels.length;
  const frames = seconds * rate;
  const data = Buffer.alloc(frames * ch * 2);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      // A square wave so the peak of every slice is the level itself.
      data.writeInt16LE(Math.round((i % 2 ? 1 : -1) * levels[c]! * 32767), (i * ch + c) * 2);
    }
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * ch * 2, 28); h.writeUInt16LE(ch * 2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

// Calls > Recordings: the library list, its totals and the waveform (routes/recording-library.ts, recordings.ts).
suite("recordings library", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let dir = "";
  const ids: Record<string, string> = {};
  const calls: Record<string, { uuid: string; cdr: string }> = {};
  let queue = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    const ext = async (tid: string, n: string, name: string) => (await root.post(`/tenants/${tid}/extensions`, { extension: n, display_name: name })).body.id;
    const people: Array<[string, string, string[], string | null]> = [
      [acme, "admin@acme.test", ["tenant_admin"], null],
      [acme, "qa@acme.test", ["quality"], null],
      [acme, "sup@acme.test", ["supervisor"], null],
      [acme, "alice@acme.test", ["agent"], await ext(acme, "1001", "Alice Agent")],
      [acme, "bob@acme.test", ["agent"], await ext(acme, "1002", "Bob Agent")],
      [globex, "admin@globex.test", ["tenant_admin"], null],
    ];
    for (const [tid, email, roles, sip] of people) {
      const r = await root.post(`/tenants/${tid}/users`, { email, display_name: email.split("@")[0], roles, password: PW, ...(sip ? { sip_subscriber_id: sip } : {}) });
      expect(r.status).toBe(201);
      ids[email] = r.body.id;
    }
    await dbi.admin.query("UPDATE web_users SET recording_playback_allowed = (email <> 'sup@acme.test')");
    queue = (await dbi.admin.query<{ id: string }>(
      "INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'support', 'Customer support', '8001') RETURNING id", [acme])).rows[0]!.id;

    dir = mkdtempSync(join(tmpdir(), "zc-library-"));
    mkdirSync(join(dir, "acme.test", "20261217"), { recursive: true });
    writeFileSync(join(dir, "acme.test", "20261217", "refund.wav"), wav(12, [0.9, 0.2]));
    h.cfg.recordingsDir = dir;
    const fsDir = h.cfg.fsRecordingsDir;
    const sc = (await dbi.admin.query(`INSERT INTO insight_scorecards (tenant_id, name, is_default) VALUES ($1, 'Support', true) RETURNING id`, [acme])).rows[0].id;
    await dbi.admin.query(`INSERT INTO insight_scorecard_versions (tenant_id, scorecard_id, version, definition) VALUES ($1, $2, 1, $3)`,
      [acme, sc, JSON.stringify({ name: "Support", sections: [{ id: "s", name: "S", criteria: [{ id: "c", label: "C", method: "ai" }] }] })]);

    /** A recorded inbound call minutes ago, answered by `ext`, with whatever conv-intel knows. */
    const call = async (key: string, tid: string, o: {
      ago: number; from: string; name?: string; ext: string; secs: number; path?: string | null; queue?: string;
      sentiment?: number; score?: number; review?: boolean; summary?: string; reason?: string; lines?: Array<[string, string]>;
      rec?: { status?: string; legal_hold?: boolean };
    }) => {
      const uuid = randomUUID();
      const start = new Date(Date.now() - o.ago * 60_000);
      const end = new Date(start.getTime() + o.secs * 1000);
      const path = o.path === undefined ? `${fsDir}/acme.test/20261217/${key}.wav` : o.path;
      const cdr = (await dbi.admin.query<{ id: string }>(
        `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, start_stamp, answer_stamp, end_stamp, duration, billsec, recording_path)
         VALUES ($1, $2, $3, '+97145550100', $4, $4, $5, $6, $6, $7) RETURNING id::text`, [tid, uuid, o.from, start, end, o.secs, path])).rows[0]!.id;
      await dbi.admin.query(
        `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, caller_id_name, destination_number, extensions, answered_by_extension, queue_id, started_at, answered_at, ended_at, billsec)
         VALUES ($1, $2, 'inbound', $3, $4, '+97145550100', ARRAY[$5], $5, $6, $7, $7, $8, $9)`,
        [tid, uuid, o.from, o.name ?? null, o.ext, o.queue ?? null, start, end, o.secs]);
      if (o.rec) {
        await dbi.admin.query(
          `INSERT INTO rec_recordings (tenant_id, call_id, path, status, direction, channel_roles, channels, duration_sec, agent_extension, legal_hold, legal_hold_reason, started_at, deleted_at, deleted_reason)
           VALUES ($1, $2, $3, $4, 'inbound', ARRAY['customer','agent'], 2, $5, $6, $7, $8, $9, $10, $11)`,
          [tid, uuid, `acme.test/20261217/${key}.wav`, o.rec.status ?? "ready", o.secs, o.ext, !!o.rec.legal_hold, o.rec.legal_hold ? "Case 42" : null, start,
            o.rec.status === "deleted" ? new Date() : null, o.rec.status === "deleted" ? "manual" : null]);
      }
      if (o.sentiment !== undefined) {
        const conv = (await dbi.admin.query(
          `INSERT INTO insight_conversations (tenant_id, call_id, status, agent_extension, direction, language, started_at, ended_at, customer_sentiment, post_call_status)
           VALUES ($1, $2, 'ended', $3, 'inbound', 'en', $4, $5, $6, 'done') RETURNING id`, [tid, uuid, o.ext, start, end, o.sentiment])).rows[0].id;
        if (o.summary) {
          await dbi.admin.query(`INSERT INTO insight_summaries (conversation_id, tenant_id, summary, disposition, method, reason) VALUES ($1, $2, $3, 'resolved', 'model', $4)`,
            [conv, tid, o.summary, o.reason ?? null]);
          await dbi.admin.query(
            `INSERT INTO insight_call_insights (tenant_id, conversation_id, customer_talk_ms, agent_talk_ms, agent_talk_ratio, reason, topics, action_items, method)
             VALUES ($1, $2, 4000, 6000, 0.6, $3, $4, '[{"owner":"agent","text":"Call back tomorrow"}]', 'rules')`, [tid, conv, o.reason ?? null, [String(o.reason ?? "").toLowerCase()]]);
        }
        for (const [i, [speaker, text]] of (o.lines ?? []).entries()) {
          await dbi.admin.query(`INSERT INTO insight_segments (tenant_id, conversation_id, seq, speaker, text, start_ms, end_ms) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [tid, conv, i + 1, speaker, text, i * 3000, i * 3000 + 2500]);
        }
        if (o.score !== undefined && tid === acme) {
          await dbi.admin.query(
            `INSERT INTO insight_evaluations (tenant_id, conversation_id, scorecard_id, scorecard_version, agent_extension, score_pct, passed, auto_fail, needs_review, answers, sections)
             VALUES ($1, $2, $3, 1, $4, $5, $6, false, $7, '[]', '[]')`, [tid, conv, sc, o.ext, o.score, o.score >= 80, !!o.review]);
        }
      }
      calls[key] = { uuid, cdr };
    };
    // Oldest first.
    await call("refund", acme, { ago: 300, from: "+971501111111", name: "Sara Khan", ext: "1001", secs: 12, queue, sentiment: -0.6, score: 55, review: true,
      summary: "Customer asked where her refund is. Agent promised a call back tomorrow.", reason: "Refund status",
      lines: [["customer", "Hello, I am still waiting for my refund for the blender"], ["agent", "Let me check the refund for you"], ["customer", "Thank you"]],
      rec: { legal_hold: true } });
    await call("setup", acme, { ago: 120, from: "+971502222222", name: "Omar Ali", ext: "1002", secs: 240, sentiment: 0.7, score: 92,
      summary: "Customer needed help setting up a TV.", reason: "Product setup", lines: [["customer", "My new television shows no picture"], ["agent", "Let us try another input"]] });
    await call("gone", acme, { ago: 60, from: "+971503333333", ext: "1001", secs: 30, rec: { status: "deleted" } });
    await call("plain", acme, { ago: 30, from: "+971504444444", ext: "1002", secs: 45 });
    await call("notRecorded", acme, { ago: 20, from: "+971505555555", ext: "1001", secs: 50, path: null });
    await call("other", globex, { ago: 10, from: "+971506666666", ext: "1001", secs: 70, sentiment: 0, summary: "Globex call", lines: [["customer", "refund please"]] });
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const signedIn = new Map<string, ReturnType<typeof client>>();
  const as = async (email: string) => {
    if (!signedIn.has(email)) {
      const c = client(h.app);
      expect((await c.login(email, PW)).status).toBe(200);
      signedIn.set(email, c);
    }
    return signedIn.get(email)!;
  };
  const lib = (tid: string, qs = "") => `/tenants/${tid}/recordings/library${qs ? `?${qs}` : ""}`;

  it("lists the company's recorded calls, newest first, with what is known about each", async () => {
    const admin = await as("admin@acme.test");
    const r = await admin.get(lib(acme));
    expect(r.status).toBe(200);
    expect(r.body.can_play).toBe(true);
    expect(r.body.items.map((i: any) => i.call_id)).toEqual([calls.plain!.uuid, calls.setup!.uuid, calls.refund!.uuid]);
    const refund = r.body.items[2];
    expect(refund).toMatchObject({
      cdr_id: calls.refund!.cdr, direction: "inbound", seconds: 12, customer: { number: "+971501111111", name: "Sara Khan" },
      agent: { extension: "1001", name: "alice" }, queue: { id: queue, name: "Customer support" }, mood: "negative", score_pct: 55,
      needs_review: true, reason: "Refund status", topics: ["refund status"], follow_ups: 1, transcript: "ready",
      summary: "Customer asked where her refund is. Agent promised a call back tomorrow.",
      recording: { playable: true, status: "ready", stereo: true, legal_hold: true },
    });
    expect(r.body.items[0]).toMatchObject({ transcript: "none", mood: null, score_pct: null, summary: null, recording: { id: null, playable: true } });
  });

  it("keeps other companies' calls out and refuses agents and other companies' admins", async () => {
    expect((await (await as("alice@acme.test")).get(lib(acme))).status).toBe(403);
    expect((await (await as("admin@globex.test")).get(lib(acme))).status).toBe(404);
    const g = await (await as("admin@globex.test")).get(lib(globex));
    expect(g.body.items.map((i: any) => i.call_id)).toEqual([calls.other!.uuid]);
  });

  it("shows deleted recordings only when asked", async () => {
    const admin = await as("admin@acme.test");
    expect((await admin.get(lib(acme, "status=deleted"))).body.items.map((i: any) => i.call_id)).toEqual([calls.gone!.uuid]);
    const all = (await admin.get(lib(acme, "status=all"))).body.items;
    expect(all).toHaveLength(4);
    expect(all.find((i: any) => i.call_id === calls.gone!.uuid).recording).toMatchObject({ playable: false, status: "deleted", deleted_reason: "manual" });
  });

  it("filters on the server", async () => {
    const qa = await as("qa@acme.test");
    const ids = async (qs: string) => (await qa.get(lib(acme, qs))).body.items.map((i: any) => i.call_id);
    expect(await ids("sentiment=negative")).toEqual([calls.refund!.uuid]);
    expect(await ids("sentiment=positive")).toEqual([calls.setup!.uuid]);
    expect(await ids("score=low")).toEqual([calls.refund!.uuid]);
    expect(await ids("score=high")).toEqual([calls.setup!.uuid]);
    expect(await ids("score=none")).toEqual([calls.plain!.uuid]);
    expect(await ids("flag=legal_hold")).toEqual([calls.refund!.uuid]);
    expect(await ids("flag=needs_review")).toEqual([calls.refund!.uuid]);
    expect(await ids("flag=no_transcript")).toEqual([calls.plain!.uuid]);
    expect(await ids("flag=follow_up")).toEqual([calls.setup!.uuid, calls.refund!.uuid]);
    expect(await ids("agent=1002")).toEqual([calls.plain!.uuid, calls.setup!.uuid]);
    expect(await ids(`queue=${queue}`)).toEqual([calls.refund!.uuid]);
    expect(await ids("q=omar")).toEqual([calls.setup!.uuid]);
    expect(await ids("q=4444")).toEqual([calls.plain!.uuid]);
    expect(await ids("topic=Product%20setup")).toEqual([calls.setup!.uuid]);
    expect(await ids("sort=longest")).toEqual([calls.setup!.uuid, calls.plain!.uuid, calls.refund!.uuid]);
    expect(await ids("sort=score_low")).toEqual([calls.refund!.uuid, calls.setup!.uuid, calls.plain!.uuid]);
    expect(await ids(`from=${encodeURIComponent(new Date(Date.now() - 150 * 60_000).toISOString())}`)).toEqual([calls.plain!.uuid, calls.setup!.uuid]);
    expect(await ids(`cdr=${calls.gone!.cdr}`)).toEqual([calls.gone!.uuid]);
    expect((await qa.get(lib(acme, "direction=sideways"))).status).toBe(422);
    expect((await qa.get(lib(acme, "queue=not-a-queue"))).status).toBe(422);
  });

  it("finds words said on the call and shows the line", async () => {
    const admin = await as("admin@acme.test");
    const r = await admin.get(lib(acme, "text=refund"));
    expect(r.body.items.map((i: any) => i.call_id)).toEqual([calls.refund!.uuid]);
    expect(r.body.items[0].match).toMatchObject({ seq: 1, speaker: "customer", start_ms: 0 });
    expect(r.body.items[0].match.text).toContain("«refund»");
    expect((await admin.get(lib(acme, "text=television"))).body.items.map((i: any) => i.call_id)).toEqual([calls.setup!.uuid]);
  });

  it("pages through the list", async () => {
    const admin = await as("admin@acme.test");
    const a = await admin.get(lib(acme, "limit=2"));
    expect(a.body.items).toHaveLength(2);
    expect(a.body.next_cursor).toBeTruthy();
    const b = await admin.get(lib(acme, `limit=2&cursor=${a.body.next_cursor}`));
    expect(b.body.items.map((i: any) => i.call_id)).toEqual([calls.refund!.uuid]);
    expect(b.body.next_cursor).toBeNull();
  });

  it("leaves out words from the call for people who may not play recordings", async () => {
    const sup = await as("sup@acme.test");
    const r = await sup.get(lib(acme, "text=refund"));
    expect(r.status).toBe(200);
    expect(r.body.can_play).toBe(false);
    expect(r.body.items[0]).toMatchObject({ call_id: calls.refund!.uuid, summary: null, match: null, reason: "Refund status" });
  });

  it("totals the filtered set with its agents, queues and topics", async () => {
    const admin = await as("admin@acme.test");
    const s = (await admin.get(`/tenants/${acme}/recordings/library/summary`)).body;
    expect(s).toMatchObject({ recordings: 3, seconds: 297, transcribed: 2, scored: 2, avg_score_pct: 73.5, with_mood: 2, positive: 1, negative: 1, needs_review: 1, legal_hold: 1, follow_up: 2 });
    expect(s.agents).toEqual([{ extension: "1002", name: "bob", calls: 2 }, { extension: "1001", name: "alice", calls: 1 }]);
    expect(s.queues).toEqual([{ id: queue, name: "Customer support", calls: 1 }]);
    expect(s.topics.map((t: any) => t.label).sort()).toEqual(["Product setup", "Refund status"]);
    const neg = (await admin.get(`/tenants/${acme}/recordings/library/summary?sentiment=negative`)).body;
    expect(neg).toMatchObject({ recordings: 1, agents: [{ extension: "1001", calls: 1 }] });
  });

  it("draws the waveform of a stereo recording per channel, for people who may hear it", async () => {
    const admin = await as("admin@acme.test");
    // The refund call's file is refund.wav: put its CDR on that file.
    await dbi.admin.query("UPDATE cdrs SET recording_path = $1 WHERE id = $2", [`${h.cfg.fsRecordingsDir}/acme.test/20261217/refund.wav`, calls.refund!.cdr]);
    const r = await admin.get(`/tenants/${acme}/cdrs/${calls.refund!.cdr}/recording/peaks?n=120`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ channels: 2, sample_rate: 8000, duration_sec: 12, buckets: 120, channel_roles: ["customer", "agent"] });
    expect(r.body.peaks).toHaveLength(2);
    expect(Math.max(...r.body.peaks[0])).toBe(90);
    expect(Math.max(...r.body.peaks[1])).toBe(20);
    // Not written to the audit log as a playback.
    const played = await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'recording.played' AND target = $1", [`cdr:${calls.refund!.cdr}`]);
    expect(played.rows[0].n).toBe(0);
    // Alice answered the call: she may; Bob may not; a supervisor without playback may not.
    expect((await (await as("alice@acme.test")).get(`/tenants/${acme}/cdrs/${calls.refund!.cdr}/recording/peaks`)).status).toBe(200);
    expect((await (await as("bob@acme.test")).get(`/tenants/${acme}/cdrs/${calls.refund!.cdr}/recording/peaks`)).status).toBe(403);
    expect((await (await as("sup@acme.test")).get(`/tenants/${acme}/cdrs/${calls.refund!.cdr}/recording/peaks`)).status).toBe(403);
    // A call whose file is not there: 404 as for playback.
    expect((await admin.get(`/tenants/${acme}/cdrs/${calls.setup!.cdr}/recording/peaks`)).status).toBe(404);
  });

  it("reads the WAV header of a file with extra chunks", async () => {
    const plain = wav(1, [0.5]);
    const list = Buffer.alloc(8 + 10);
    list.write("LIST", 0);
    list.writeUInt32LE(10, 4);
    const withList = Buffer.concat([plain.subarray(0, 36), list, plain.subarray(36)]);
    withList.writeUInt32LE(withList.length - 8, 4);
    const fh = { read: async (b: Buffer, o: number, l: number, p: number) => ({ bytesRead: withList.copy(b, o, p, p + l) }) };
    expect(await readFormat(fh, withList.length)).toMatchObject({ format: 1, channels: 1, rate: 8000, bits: 16, dataStart: 44 + 18, dataLen: 16000 });
  });
});
