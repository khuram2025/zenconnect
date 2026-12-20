import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

// A person's own call history, favourites and Phone page choices (routes/call-history.ts, migration 025).
suite("my call history, favourites and phone prefs", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let root: ReturnType<typeof client>;
  let alice: ReturnType<typeof client>;
  let bob: ReturnType<typeof client>;
  let noExt: ReturnType<typeof client>;
  const ids: Record<string, string> = {};
  const cdr: Record<string, string> = {};

  /** One CDR (and optionally its rpt_calls row), minutes ago. */
  const call = async (key: string, tid: string, o: {
    from: string; to: string; ago: number; talk?: number; cause?: string; route?: string; recorded?: boolean;
    rpt?: { extensions: string[]; answered_by?: string | null; name?: string; direction?: string; dialled?: string };
  }) => {
    const uuid = randomUUID();
    const start = new Date(Date.now() - o.ago * 60_000);
    const talk = o.talk ?? 0;
    const answer = talk > 0 ? new Date(start.getTime() + 5000) : null;
    const end = new Date(start.getTime() + 5000 + talk * 1000);
    const r = await dbi.admin.query<{ id: string }>(
      `INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp,
                         duration, billsec, hangup_cause, route_tag, recording_path)
       VALUES ($1, $2, $3, $4, 'default', $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id::text`,
      [tid, uuid, o.from, o.to, start, answer, end, 5 + talk, talk, o.cause ?? (talk ? "NORMAL_CLEARING" : "NO_ANSWER"), o.route ?? null,
        o.recorded ? `/var/lib/freeswitch/recordings/acme.test/${uuid}.wav` : null],
    );
    if (o.rpt) {
      await dbi.admin.query(
        `INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, caller_id_name, destination_number, extensions,
                                answered_by_extension, started_at, answered_at, ended_at, billsec)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [tid, uuid, o.rpt.direction ?? "inbound", o.from, o.rpt.name ?? null, o.rpt.dialled ?? o.to, o.rpt.extensions, o.rpt.answered_by ?? null, start, answer, end, talk],
      );
    }
    cdr[key] = r.rows[0]!.id;
  };

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    await root.login(creds.email, creds.password);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [t, e, n] of [[acme, "1001", "Alice desk"], [acme, "1002", "Bob"], [acme, "1003", "Lobby phone"], [globex, "1001", "Hank"]] as const) {
      ids[`${t === acme ? "acme" : "globex"}${e}`] = (await root.post(`/tenants/${t}/extensions`, { extension: e, display_name: n })).body.id;
    }
    const user = (t: string, email: string, name: string, roles: string[], sid?: string) =>
      root.post(`/tenants/${t}/users`, { email, display_name: name, roles, password: "Phone-Passw0rd!", ...(sid ? { sip_subscriber_id: sid } : {}) });
    await user(acme, "alice@acme.test", "Alice Agent", ["agent"], ids.acme1001);
    await user(acme, "bob@acme.test", "Bob Builder", ["agent"], ids.acme1002);
    await user(acme, "dev@acme.test", "Dev Only", ["developer"]);
    await user(globex, "hank@globex.test", "Hank", ["agent"], ids.globex1001);
    alice = client(h.app);
    await alice.login("alice@acme.test", "Phone-Passw0rd!");
    bob = client(h.app);
    await bob.login("bob@acme.test", "Phone-Passw0rd!");
    noExt = client(h.app);
    await noExt.login("dev@acme.test", "Phone-Passw0rd!");

    await dbi.admin.query(
      "INSERT INTO did_numbers (tenant_id, e164, target_type, target_value) VALUES ($1, '+97145550001', 'extension', '1001')",
      [acme],
    );
    // Oldest first.
    await call("internalOut", acme, { from: "1001", to: "1002", ago: 300, talk: 65, recorded: true });
    await call("externalOut", acme, { from: "1001", to: "+971501234567", ago: 200 });
    await call("didMissed", acme, { from: "+971509999999", to: "+97145550001", ago: 120, route: "did" });
    await call("queueElsewhere", acme, {
      from: "+971508888888", to: "8001", ago: 60, talk: 30, route: "queue_8001", recorded: true,
      rpt: { extensions: ["1001", "1002"], answered_by: "1002", name: "Fatima Customer" },
    });
    await call("lobbyToAlice", acme, { from: "1003", to: "1001", ago: 10, talk: 12 });
    await call("bobOnly", acme, { from: "1002", to: "1003", ago: 5, talk: 3 });
    await call("globex", globex, { from: "1001", to: "1002", ago: 4, talk: 3 });
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("lists my calls from my side: direction, party, status, via", async () => {
    const r = await alice.get(`/tenants/${acme}/me/calls`);
    expect(r.status).toBe(200);
    expect(r.body.extension).toBe("1001");
    const byId = new Map<string, any>(r.body.items.map((i: any) => [i.id, i]));
    expect(r.body.items.map((i: any) => i.id)).toEqual([cdr.lobbyToAlice, cdr.queueElsewhere, cdr.didMissed, cdr.externalOut, cdr.internalOut]);
    expect(byId.get(cdr.internalOut)).toMatchObject({
      direction: "outgoing", scope: "internal", status: "answered", talk_seconds: 65, recorded: true,
      party: { number: "1002", extension: "1002", name: "Bob Builder" },
    });
    expect(byId.get(cdr.internalOut).party.user_id).toBeTruthy();
    expect(byId.get(cdr.externalOut)).toMatchObject({ direction: "outgoing", scope: "external", status: "no_answer", party: { number: "+971501234567", name: null } });
    expect(byId.get(cdr.didMissed)).toMatchObject({ direction: "incoming", status: "missed", via: "+97145550001" });
    expect(byId.get(cdr.queueElsewhere)).toMatchObject({
      direction: "incoming", status: "answered_elsewhere", answered_by: "1002", via: "8001", party: { name: "Fatima Customer" },
    });
    // A phone-only extension has its line name.
    expect(byId.get(cdr.lobbyToAlice)).toMatchObject({ direction: "incoming", scope: "internal", status: "answered", party: { name: "Lobby phone", user_id: null } });

    // Bob sees the queue call as answered by him, and his own call; never Globex's.
    const b = await bob.get(`/tenants/${acme}/me/calls`);
    expect(b.body.items.map((i: any) => i.id)).toEqual([cdr.bobOnly, cdr.queueElsewhere, cdr.internalOut]);
    expect(b.body.items[1]).toMatchObject({ status: "answered" });
    expect(b.body.items[2]).toMatchObject({ direction: "incoming", party: { name: "Alice Agent" } });
  });

  it("shows the connected user after an IVR or queue without counting the greeting as talk", async () => {
    const keys = ["afterIvr", "viaQueue", "abandonedQueue", "overflow"];
    for (const key of keys) {
      await call(key, acme, { from: "1001", to: key === "overflow" ? "1002" : key === "afterIvr" ? "zc_ivr" : "zc_ivr_queued",
        ago: 18, talk: 25, rpt: { direction: "internal", extensions: key === "abandonedQueue" ? ["1001"] : ["1001", "1002"],
          dialled: key === "overflow" ? "8003" : "8013" } });
      if (key === "afterIvr") {
        await dbi.admin.query(`UPDATE rpt_calls r SET bridge_at = c.end_stamp - interval '7 seconds', bridge_extension='1002'
          FROM cdrs c WHERE r.call_id = c.call_uuid::text AND c.id=$1`, [cdr[key]]);
      } else {
        await dbi.admin.query(`INSERT INTO rpt_queue_legs (tenant_id,contact_id,call_id,queue_id,leg_started_at,contact_enqueued_at,
            answered_at,extension,ended_at,outcome,overflow_target)
          SELECT tenant_id,gen_random_uuid(),call_uuid::text,gen_random_uuid(),answer_stamp,answer_stamp,
            CASE WHEN $2='viaQueue' THEN end_stamp - interval '9 seconds' END,CASE WHEN $2='viaQueue' THEN '1002' END,
            end_stamp,CASE WHEN $2='viaQueue' THEN 'completed' WHEN $2='overflow' THEN 'overflowed' ELSE 'abandoned' END,
            CASE WHEN $2='overflow' THEN '{"type":"extension","value":"1002"}'::jsonb END FROM cdrs WHERE id=$1`, [cdr[key],key]);
      }
    }
    try {
      const idx = async (c: typeof bob, path: string) => {
        const res = await c.get(`/tenants/${acme}/${path}`);
        expect(res.status).toBe(200);
        return new Map<string, any>(res.body.items.map((v: any) => [v.id, v]));
      };
      const own = await idx(bob, "me/calls");
      const admin = await idx(root, "analytics/calls");
      for (const [key, seconds] of [["afterIvr",7],["viaQueue",9],["overflow",0]] as const) {
        expect(own.get(cdr[key]!)).toMatchObject({ status: "answered", answered_by: "1002", talk_seconds: seconds });
        expect(admin.get(cdr[key]!)).toMatchObject({ status: "answered", answered_by: {extension: "1002"},
          to: {number: key === "overflow" ? "8003" : "8013"}, talk_seconds: seconds });
      }
      expect(own.has(cdr.abandonedQueue!)).toBe(false);
      expect((await idx(alice, "me/calls")).get(cdr.abandonedQueue!)).toMatchObject({status:"no_answer",talk_seconds:0});
    } finally {
      for (const key of keys) {
        await alice.del(`/tenants/${acme}/me/calls/${cdr[key]}`);
        if (key !== "abandonedQueue") await bob.del(`/tenants/${acme}/me/calls/${cdr[key]}`);
      }
    }
  });

  it("keeps the dialled IVR and voicemail recipient in history after PBX transfers", async () => {
    await call("ivrPath", acme, { from: "1001", to: "zc_ivr_queued", ago: 6, talk: 4,
      rpt: { direction: "internal", extensions: ["1001"], dialled: "8013" } });
    await call("vmPath", acme, { from: "1001", to: "zxd_42", route: "voicemail", ago: 4, talk: 2,
      rpt: { direction: "internal", extensions: ["1001"], dialled: "1002" } });
    try {
      const admin = await root.get(`/tenants/${acme}/cdrs?q=8013`);
      expect(admin.body.items[0]).toMatchObject({ id: cdr.ivrPath, destination_number: "8013", raw_destination: "zc_ivr_queued" });
      const overview = await root.get(`/tenants/${acme}/overview`);
      expect(overview.body.recent_calls[0]).toMatchObject({ id: cdr.vmPath, destination_number: "1002" });
      const a = await alice.get(`/tenants/${acme}/me/calls?limit=2`);
      expect(a.body.items[0]).toMatchObject({ id: cdr.vmPath, party: { number: "1002" } });
      expect(a.body.items[1]).toMatchObject({ id: cdr.ivrPath, scope: "internal", party: { number: "8013" } });
      const b = await bob.get(`/tenants/${acme}/me/calls?limit=1`);
      expect(b.body.items[0]).toMatchObject({ id: cdr.vmPath, direction: "incoming", status: "missed", party: { number: "1001" } });
    } finally {
      await alice.del(`/tenants/${acme}/me/calls/${cdr.ivrPath}`);
      await alice.del(`/tenants/${acme}/me/calls/${cdr.vmPath}`);
      await bob.del(`/tenants/${acme}/me/calls/${cdr.vmPath}`);
    }
  });

  it("shows the DID a caller dialled (from rpt_calls; the CDR has the extension after the transfer)", async () => {
    await call("didAnswered", acme, { from: "+971507777777", to: "1001", ago: 8, talk: 20, rpt: { extensions: ["1001"], answered_by: "1001", dialled: "+97145550001" } });
    const r = await alice.get(`/tenants/${acme}/me/calls?limit=1`);
    expect(r.body.items[0]).toMatchObject({ id: cdr.didAnswered, direction: "incoming", status: "answered", via: "+97145550001", party: { number: "+971507777777" } });
    expect((await alice.get(`/tenants/${acme}/me/calls?q=5550001`)).body.items.map((i: any) => i.id)).toContain(cdr.didAnswered);
    expect((await alice.del(`/tenants/${acme}/me/calls/${cdr.didAnswered}`)).status).toBe(204);
  });

  it("filters by type, scope, person, text, duration, recording and date, and pages", async () => {
    const ids = async (qs: string) => (await alice.get(`/tenants/${acme}/me/calls?${qs}`)).body.items.map((i: any) => i.id);
    expect(await ids("type=missed")).toEqual([cdr.didMissed]);
    expect(await ids("type=outgoing")).toEqual([cdr.externalOut, cdr.internalOut]);
    expect(await ids("type=incoming")).toEqual([cdr.lobbyToAlice, cdr.queueElsewhere, cdr.didMissed]);
    expect(await ids("scope=internal")).toEqual([cdr.lobbyToAlice, cdr.internalOut]);
    expect(await ids("scope=external&type=incoming")).toEqual([cdr.queueElsewhere, cdr.didMissed]);
    expect(await ids("with=1002")).toEqual([cdr.internalOut]);
    expect(await ids("q=fatima")).toEqual([cdr.queueElsewhere]);
    expect(await ids("q=bob")).toEqual([cdr.internalOut]);
    expect(await ids("min_seconds=20")).toEqual([cdr.queueElsewhere, cdr.internalOut]);
    expect(await ids("recorded=1")).toEqual([cdr.queueElsewhere, cdr.internalOut]);
    expect(await ids(`from=${encodeURIComponent(new Date(Date.now() - 90 * 60_000).toISOString())}`)).toEqual([cdr.lobbyToAlice, cdr.queueElsewhere]);
    const p1 = await alice.get(`/tenants/${acme}/me/calls?limit=2`);
    expect(p1.body.items).toHaveLength(2);
    const p2 = await alice.get(`/tenants/${acme}/me/calls?limit=2&cursor=${p1.body.next_cursor}`);
    expect(p2.body.items.map((i: any) => i.id)).toEqual([cdr.didMissed, cdr.externalOut]);
    // Order is by start time, not by when the PBX wrote the row (a long call ends after shorter later ones).
    await call("lateWritten", acme, { from: "1001", to: "1003", ago: 250, talk: 4000 });
    const all = (await alice.get(`/tenants/${acme}/me/calls`)).body.items.map((i: any) => i.id);
    expect(all.indexOf(cdr.lateWritten)).toBe(all.indexOf(cdr.internalOut) - 1);
    const pages: string[] = [];
    let cur: string | null = "";
    while (cur !== null) {
      const pg = await alice.get(`/tenants/${acme}/me/calls?limit=2${cur ? `&cursor=${cur}` : ""}`);
      pages.push(...pg.body.items.map((i: any) => i.id));
      cur = pg.body.next_cursor;
    }
    expect(pages).toEqual(all);
    await alice.del(`/tenants/${acme}/me/calls/${cdr.lateWritten}`);
    expect((await alice.get(`/tenants/${acme}/me/calls?type=nope`)).status).toBe(422);
    expect((await alice.get(`/tenants/${acme}/me/calls?from=yesterday`)).status).toBe(422);
    expect((await noExt.get(`/tenants/${acme}/me/calls`)).body.code).toBe("no_extension");
    expect((await alice.get(`/tenants/${globex}/me/calls`)).status).toBe(404);
  });

  it("counts new missed calls until I mark them seen", async () => {
    const dayStart = encodeURIComponent(new Date(Date.now() - 6 * 3600_000).toISOString());
    const s = await alice.get(`/tenants/${acme}/me/calls/summary?since=${dayStart}`);
    expect(s.body).toMatchObject({ missed_new: 1, today: { total: 5, missed: 1, outgoing: 2, incoming: 3, talk_seconds: 107 } });
    expect((await alice.get(`/tenants/${acme}/me/calls/summary?since=bad`)).status).toBe(422);
    expect((await alice.post(`/tenants/${acme}/me/calls/seen`)).status).toBe(200);
    expect((await alice.get(`/tenants/${acme}/me/calls/summary`)).body.missed_new).toBe(0);
    await call("laterMissed", acme, { from: "1003", to: "1001", ago: 0 });
    const s2 = await alice.get(`/tenants/${acme}/me/calls/summary`);
    expect(s2.body.missed_new).toBe(1);
  });

  it("lets my own recordings play, even for queue calls, and nobody else's", async () => {
    // No recordings volume in tests: 503 means the permission check passed.
    expect((await bob.get(`/tenants/${acme}/cdrs/${cdr.queueElsewhere}/recording`)).status).toBe(503);
    expect((await alice.get(`/tenants/${acme}/cdrs/${cdr.queueElsewhere}/recording`)).status).toBe(503);
    await call("notMine", acme, { from: "1003", to: "1002", ago: 1, talk: 9, recorded: true });
    expect((await alice.get(`/tenants/${acme}/cdrs/${cdr.notMine}/recording`)).status).toBe(403);
  });

  it("hides one call or clears the whole history for me only", async () => {
    const originalIds = async () => (await dbi.admin.query("SELECT id FROM cdrs WHERE tenant_id = $1 ORDER BY id", [acme])).rows;
    const before = await originalIds();
    expect(before.length).toBeGreaterThan(0);
    expect((await alice.del(`/tenants/${acme}/me/calls/${cdr.externalOut}`)).status).toBe(204);
    expect((await alice.del(`/tenants/${acme}/me/calls/${cdr.bobOnly}`)).status).toBe(404);
    const after = (await alice.get(`/tenants/${acme}/me/calls`)).body.items.map((i: any) => i.id);
    expect(after).not.toContain(cdr.externalOut);
    // Bob still sees the shared call; the CDR is untouched.
    expect((await bob.get(`/tenants/${acme}/me/calls`)).body.items.map((i: any) => i.id)).toContain(cdr.internalOut);
    expect((await alice.del(`/tenants/${acme}/me/calls`)).status).toBe(204);
    expect((await alice.get(`/tenants/${acme}/me/calls`)).body.items).toEqual([]);
    expect((await bob.get(`/tenants/${acme}/me/calls`)).body.items.length).toBeGreaterThan(0);
    expect(await originalIds()).toEqual(before);
  });

  it("keeps view choices per section and favourites for lines and numbers", async () => {
    expect((await alice.get(`/tenants/${acme}/me/phone-prefs`)).body.prefs).toEqual({});
    await alice.put(`/tenants/${acme}/me/phone-prefs`, { people: { view: "list", sort: "status" } });
    const p = await alice.put(`/tenants/${acme}/me/phone-prefs`, { calls: { default_type: "missed" } });
    expect(p.body.prefs).toEqual({ people: { view: "list", sort: "status" }, calls: { default_type: "missed" } });
    expect((await alice.put(`/tenants/${acme}/me/phone-prefs`, { people: { view: "huge" } })).status).toBe(422);
    expect((await alice.put(`/tenants/${acme}/me/phone-prefs`, { other: 1 })).status).toBe(422);
    // Developer without an extension can still keep choices and favourites.
    expect((await noExt.put(`/tenants/${acme}/me/phone-prefs`, { people: { view: "grid" } })).status).toBe(200);

    expect((await alice.put(`/tenants/${acme}/me/favorites/extension/1003`, {})).status).toBe(200);
    expect((await alice.put(`/tenants/${acme}/me/favorites/number/+971501234567`, { label: "Supplier" })).status).toBe(200);
    expect((await alice.put(`/tenants/${acme}/me/favorites/extension/7777`, {})).status).toBe(404);
    expect((await alice.put(`/tenants/${acme}/me/favorites/number/abc`, {})).status).toBe(404);
    const f = await alice.get(`/tenants/${acme}/me/favorites`);
    expect(f.body.items).toMatchObject([
      { kind: "extension", value: "1003", name: "Lobby phone", user_id: null },
      { kind: "number", value: "+971501234567", label: "Supplier" },
    ]);
    expect((await bob.get(`/tenants/${acme}/me/favorites`)).body.items).toEqual([]);
    expect((await alice.del(`/tenants/${acme}/me/favorites/extension/1003`)).status).toBe(204);
    expect((await alice.get(`/tenants/${acme}/me/favorites`)).body.items).toHaveLength(1);
  });
});
