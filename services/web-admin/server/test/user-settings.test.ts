import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

suite("user profile and extension call settings (migration 023)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";
  let ext = "";
  let other = "";
  let user = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    ext = (await root.post(`/tenants/${acme}/extensions`, { extension: "1001", display_name: "Desk" })).body.id;
    other = (await root.post(`/tenants/${acme}/extensions`, { extension: "1002", display_name: "Reception" })).body.id;
    user = (await root.post(`/tenants/${acme}/users`, {
      email: "sara@acme.test", display_name: "Sara Ali", roles: ["agent"], sip_subscriber_id: ext,
      first_name: "Sara", last_name: "Ali", language: "ar", time_zone: "Asia/Riyadh",
    })).body.id;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("stores profile fields on create and edit, and null clears one", async () => {
    const got = await root.get(`/tenants/${acme}/users/${user}`);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ first_name: "Sara", last_name: "Ali", language: "ar", time_zone: "Asia/Riyadh", mobile: null, extension: "1001" });

    const bad = await root.patch(`/tenants/${acme}/users/${user}`, { mobile: "0501234567", time_zone: "Mars/Base", language: "Arabic" });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.map((e: any) => e.field).sort()).toEqual(["language", "mobile", "time_zone"]);

    const ok = await root.patch(`/tenants/${acme}/users/${user}`, { mobile: "+966501234567", language: null });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ mobile: "+966501234567", language: null, first_name: "Sara", time_zone: "Asia/Riyadh" });
  });

  it("returns defaults for an extension nobody has configured", async () => {
    const r = await root.get(`/tenants/${acme}/extensions/${other}/settings`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ extension: "1002", user_id: null, has_mobile: false, ring_seconds: 30, call_waiting: true, manual_status: "auto", voicemail_enabled: true, voicemail_email: "off", version: 0 });
    expect(r.body.forwarding.available).toMatchObject({ ring: true, no_answer: { type: "voicemail" }, ring_groups: true });
    expect(r.body.forwarding.dnd).toMatchObject({ ring: false, log_out_queues: true });
  });

  it("saves call handling, bumps the version and tells the phone system", async () => {
    h.events.length = 0;
    const r = await root.put(`/tenants/${acme}/extensions/${ext}/settings`, {
      ring_seconds: 20,
      call_waiting: false,
      forwarding: {
        available: { no_answer: { type: "mobile", internal: { type: "extension", value: "1002" } }, busy: { type: "external", value: "+97142000000" } },
        out_of_office: { ring: false, no_answer: { type: "voicemail" } },
      },
      voicemail_email: "attach",
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ring_seconds: 20, call_waiting: false, voicemail_email: "attach", version: 1 });
    expect(r.body.forwarding.available.no_answer).toEqual({ type: "mobile", internal: { type: "extension", value: "1002" } });
    expect(r.body.forwarding.available.offline).toEqual({ type: "voicemail" }); // default kept
    const ev = h.events.find((e) => e.type.endsWith("pbx.extension.updated"));
    expect(ev?.data).toMatchObject({ extension: "1001", domain: "acme.test", settings_version: 1 });

    // Statuses not sent stay as they were.
    const again = await root.put(`/tenants/${acme}/extensions/${ext}/settings`, { forwarding: { away: { ring: false } } });
    expect(again.body.version).toBe(2);
    expect(again.body.forwarding.available.busy).toEqual({ type: "external", value: "+97142000000" });
    expect(again.body.forwarding.away.ring).toBe(false);
  });

  it("rejects destinations that cannot work", async () => {
    const r = await root.put(`/tenants/${acme}/extensions/${other}/settings`, {
      forwarding: {
        available: { no_answer: { type: "mobile" }, busy: { type: "extension" }, offline: { type: "external", value: "call me" } },
        away: { no_answer: { type: "extension", value: "4999" } },
      },
      ring_seconds: 500,
    });
    expect(r.status).toBe(422);
    const fields = r.body.errors.map((e: any) => e.field);
    expect(fields).toContain("ring_seconds");
    const r2 = await root.put(`/tenants/${acme}/extensions/${other}/settings`, {
      forwarding: {
        available: { no_answer: { type: "mobile" }, busy: { type: "extension" }, offline: { type: "external", value: "call me" } },
        away: { no_answer: { type: "extension", value: "4999" } },
      },
    });
    expect(r2.status).toBe(422);
    expect(r2.body.errors).toEqual(expect.arrayContaining([
      { field: "forwarding.available.no_answer", message: "Add a mobile number to the user first" },
      { field: "forwarding.available.busy.value", message: "Required" },
      { field: "forwarding.available.offline.value", message: "A phone number, e.g. +966501234567" },
      { field: "forwarding", message: "Extension 4999 does not exist" },
    ]));
  });

  it("keeps settings inside their company", async () => {
    const boss = client(h.app);
    await root.post(`/tenants/${globex}/users`, { email: "boss@globex.test", display_name: "Boss", roles: ["tenant_admin"], password: "Harbour-Passw0rd!" });
    expect((await boss.login("boss@globex.test", "Harbour-Passw0rd!")).status).toBe(200);
    expect((await boss.get(`/tenants/${acme}/extensions/${ext}/settings`)).status).toBe(404);
    expect((await boss.get(`/tenants/${globex}/extensions/${ext}/settings`)).status).toBe(404);
    expect((await boss.put(`/tenants/${globex}/extensions/${ext}/settings`, { ring_seconds: 10 })).status).toBe(404);
    const rows = await h.db.tenant(globex, (c) => c.query("SELECT * FROM extension_settings"));
    expect(rows.rowCount).toBe(0);
  });

  it("agents cannot change call settings", async () => {
    await root.post(`/tenants/${acme}/users/${user}/reset_password`, { password: "Red-Brick-17" });
    const agent = client(h.app);
    expect((await agent.login("sara@acme.test", "Red-Brick-17")).status).toBe(200);
    expect((await agent.put(`/tenants/${acme}/extensions/${ext}/settings`, { ring_seconds: 10 })).status).toBe(403);
  });

  it("stores a voicemail PIN without ever returning it", async () => {
    expect((await root.put(`/tenants/${acme}/extensions/${other}/settings`, { vm_pin: "12" })).status).toBe(422);
    const r = await root.put(`/tenants/${acme}/extensions/${other}/settings`, { vm_pin: "4821" });
    expect(r.status).toBe(200);
    expect(r.body.has_vm_pin).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain("4821");
    expect(JSON.stringify((await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body)).not.toContain("4821");
    const audit = await dbi.admin.query("SELECT detail::text FROM audit_log WHERE action = 'pbx.extension_settings_updated'");
    expect(audit.rows.map((x) => x.detail).join()).not.toContain("4821");
    expect((await dbi.admin.query("SELECT vm_pin FROM extension_settings WHERE subscriber_id = $1", [other])).rows[0].vm_pin).toBe("4821");
    // Other settings saves leave the PIN alone; null removes it.
    await root.put(`/tenants/${acme}/extensions/${other}/settings`, { ring_seconds: 40 });
    expect((await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body.has_vm_pin).toBe(true);
    expect((await root.put(`/tenants/${acme}/extensions/${other}/settings`, { vm_pin: null })).body.has_vm_pin).toBe(false);
  });

  it("uploads, plays and deletes voicemail greetings", async () => {
    const wav = makeWav(16000, 8000); // half a second
    h.events.length = 0;
    const bad = await root.put(`/tenants/${acme}/extensions/${other}/greetings/away`, { audio_base64: Buffer.from("not a wav file at all, definitely not one, nope nope nope nope").toString("base64") });
    expect(bad.status).toBe(422);
    expect((await root.put(`/tenants/${acme}/extensions/${other}/greetings/party`, { audio_base64: wav.toString("base64") })).status).toBe(404);
    const ok = await root.put(`/tenants/${acme}/extensions/${other}/greetings/away`, { audio_base64: wav.toString("base64") });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ kind: "away", duration_ms: 500, sample_rate: 16000 });
    const ev = h.events.find((e) => e.type.endsWith("pbx.extension.updated"));
    expect(ev?.data).toMatchObject({ extension: "1002", greetings_version: 1 });
    expect((await root.get(`/tenants/${acme}/extensions/${other}/greetings`)).body.items.map((g: any) => g.kind)).toEqual(["away"]);
    const audio = await root.get(`/tenants/${acme}/extensions/${other}/greetings/away`);
    expect(audio.status).toBe(200);
    expect(String(audio.headers["content-type"])).toContain("audio/wav");
    expect(Buffer.from(audio.body).equals(wav)).toBe(true);
    expect((await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body.greetings_version).toBe(1);
    expect((await root.del(`/tenants/${acme}/extensions/${other}/greetings/away`)).status).toBe(204);
    expect((await root.get(`/tenants/${acme}/extensions/${other}/greetings`)).body.items).toEqual([]);
    expect((await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body.greetings_version).toBe(2);
    expect((await root.del(`/tenants/${acme}/extensions/${other}/greetings/away`)).status).toBe(404);
  });

  it("follows office hours and explains where a call goes", async () => {
    // Own hours: Sunday to Thursday 08:00-17:00 Riyadh time. 2026-12-07 is a Monday.
    const bad = await root.put(`/tenants/${acme}/extensions/${other}/settings`, { hours_mode: "own", own_hours: [] });
    expect(bad.status).toBe(422);
    expect((await root.put(`/tenants/${acme}/extensions/${other}/settings`, { own_hours: [{ days: ["mon"], open: "17:00", close: "08:00" }] })).status).toBe(422);
    const saved = await root.put(`/tenants/${acme}/extensions/${other}/settings`, {
      hours_mode: "own", own_timezone: "Asia/Riyadh", after_hours_status: "away",
      own_hours: [{ days: ["sun", "mon", "tue", "wed", "thu"], open: "08:00", close: "17:00" }],
      forwarding: {
        available: { ring: true, no_answer: { type: "voicemail" } },
        away: { ring: false, no_answer: { type: "external", value: "+97142000000", internal: { type: "voicemail" } } },
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ hours_mode: "own", after_hours_status: "away" });

    const at = (iso: string, extra: Record<string, unknown> = {}) =>
      root.post(`/tenants/${acme}/extensions/${other}/settings/preview`, { at: iso, ...extra });
    const inHours = await at("2026-12-07T07:00:00Z"); // 10:00 in Riyadh
    expect(inHours.status).toBe(200);
    expect(inHours.body).toMatchObject({ status: "available", rings: true, office_hours: "open", destination: { type: "voicemail" } });
    const night = await at("2026-12-07T18:00:00Z"); // 21:00
    expect(night.body).toMatchObject({ status: "away", rings: false, office_hours: "closed", destination: { type: "external", value: "+97142000000" } });
    expect((await at("2026-12-07T18:00:00Z", { caller: "internal" })).body.destination).toEqual({ type: "voicemail" });
    // A manual status beats office hours; unsaved settings can be tried without saving.
    const manual = await at("2026-12-07T07:00:00Z", { settings: { manual_status: "dnd" } });
    expect(manual.body).toMatchObject({ status: "dnd", reason: "Set on the extension", rings: false });
    expect((await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body.manual_status).toBe("auto");
    // Voicemail off turns a voicemail destination into a busy tone.
    expect((await at("2026-12-07T07:00:00Z", { settings: { voicemail_enabled: false } })).body.destination).toEqual({ type: "busy" });
  });

  it("lunch and business trip follow available and out of office until given rules of their own (063)", async () => {
    // fresh extension: both statuses show the inherited rules and nothing of theirs is stored
    const third = (await root.post(`/tenants/${acme}/extensions`, { extension: "1003", display_name: "Lunch test" })).body.id;
    const d = (await root.get(`/tenants/${acme}/extensions/${third}/settings`)).body;
    expect(d.forwarding.lunch).toEqual(d.forwarding.available);
    expect(d.forwarding.business_trip).toEqual(d.forwarding.out_of_office);
    expect(d.forwarding_own).toEqual({ lunch: false, business_trip: false });

    // the console sends {} for "same as"; a copy of the inherited rule is not kept either
    const avail = { ring: true, no_answer: { type: "extension", value: "1002" } };
    let r = await root.put(`/tenants/${acme}/extensions/${third}/settings`, {
      forwarding: { available: avail, lunch: {}, business_trip: { ...d.forwarding.out_of_office } },
    });
    expect(r.status).toBe(200);
    const stored = async () => (await dbi.admin.query("SELECT forwarding, manual_status FROM extension_settings WHERE subscriber_id = $1", [third])).rows[0];
    expect(Object.keys((await stored()).forwarding).sort()).toEqual(["available"]);
    expect(r.body.forwarding.lunch).toMatchObject({ ring: true, no_answer: { type: "extension", value: "1002" }, ring_groups: true });
    expect(r.body.forwarding_own).toEqual({ lunch: false, business_trip: false });

    // Explicit independent copies survive identical values and later base edits.
    const url = `/tenants/${acme}/extensions/${third}/settings`;
    r = await root.put(url, { forwarding: { lunch: { independent: true }, business_trip: { independent: true } } });
    expect(r.body.forwarding_own).toEqual({ lunch: true, business_trip: true });
    r = await root.put(url, { forwarding: { available: { ring: false }, out_of_office: { ring: true } } });
    expect(r.body.forwarding.lunch).toMatchObject({ ring: true, no_answer: { type: "extension", value: "1002" } });
    expect(r.body.forwarding.business_trip.ring).toBe(false);
    r = await root.put(url, { forwarding: { available: avail, out_of_office: {}, lunch: {}, business_trip: {} } });
    expect(r.body.forwarding_own).toEqual({ lunch: false, business_trip: false });

    // a rule of its own is kept and stays when available changes
    r = await root.put(`/tenants/${acme}/extensions/${third}/settings`, {
      manual_status: "lunch", status_until: "2026-12-07T09:00:00Z",
      forwarding: { lunch: { ring: false, no_answer: { type: "voicemail" }, ring_groups: false } },
    });
    expect(r.status).toBe(200);
    r = await root.put(`/tenants/${acme}/extensions/${third}/settings`, { forwarding: { available: { ring: true, no_answer: { type: "voicemail" } } } });
    expect(r.body.forwarding.lunch).toMatchObject({ ring: false, ring_groups: false });
    expect(r.body.forwarding_own).toEqual({ lunch: true, business_trip: false });
    expect((await stored()).manual_status).toBe("lunch");
    expect(r.body).toMatchObject({ manual_status: "lunch", status_until: "2026-12-07T09:00:00.000Z" });

    // preview: lunch until 12:00 company time with its own rule; business trip like out of office; expiry -> automatic
    const at = (iso: string, extra: Record<string, unknown> = {}) =>
      root.post(`/tenants/${acme}/extensions/${third}/settings/preview`, { at: iso, ...extra });
    expect((await at("2026-12-07T08:00:00Z")).body).toMatchObject({ status: "lunch", rings: false, destination: { type: "voicemail" } });
    expect((await at("2026-12-07T10:00:00Z")).body).toMatchObject({ status: "available", rings: true });
    expect((await at("2026-12-07T08:00:00Z", { settings: { manual_status: "business_trip" } })).body).toMatchObject({ status: "business_trip", rings: false });

    // greetings of their own, and bad values refused
    expect((await root.put(`/tenants/${acme}/extensions/${third}/greetings/business_trip`, { audio_base64: makeWav(8000, 4000).toString("base64") })).status).toBe(200);
    expect((await root.put(`/tenants/${acme}/extensions/${third}/settings`, { manual_status: "holiday" })).status).toBe(422);
    expect((await root.put(`/tenants/${acme}/extensions/${third}/settings`, { after_hours_status: "lunch" })).status).toBe(422);
  });

  it("follows a company business-hours schedule, holidays included", async () => {
    const sid = (await dbi.admin.query(
      `INSERT INTO ivr_schedules (tenant_id, name, timezone, weekly, holidays, created_by, updated_by)
       VALUES ($1, 'Head office', 'Asia/Riyadh', '[{"days":["mon"],"open":"08:00","close":"17:00"}]',
               '[{"name":"National Day","date":"2026-12-14"}]', 'test', 'test') RETURNING id`, [acme],
    )).rows[0].id;
    expect((await root.put(`/tenants/${acme}/extensions/${other}/settings`, { hours_mode: "company", schedule_id: null })).status).toBe(422);
    expect((await root.put(`/tenants/${acme}/extensions/${other}/settings`, { hours_mode: "company", schedule_id: "00000000-0000-4000-8000-000000000000" })).status).toBe(422);
    expect((await root.put(`/tenants/${acme}/extensions/${other}/settings`, { hours_mode: "company", schedule_id: sid, after_hours_status: "out_of_office" })).status).toBe(200);
    const p = (iso: string) => root.post(`/tenants/${acme}/extensions/${other}/settings/preview`, { at: iso });
    expect((await p("2026-12-07T07:00:00Z")).body).toMatchObject({ status: "available", office_hours: "open" });
    const holiday = await p("2026-12-14T07:00:00Z");
    expect(holiday.body).toMatchObject({ status: "out_of_office", office_hours: "holiday" });
    expect(holiday.body.reason).toContain("Head office");
    // Deleting the schedule leaves the extension without one, not broken.
    await dbi.admin.query("DELETE FROM ivr_schedules WHERE id = $1", [sid]);
    expect((await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body).toMatchObject({ hours_mode: "company", schedule_id: null });
    await root.put(`/tenants/${acme}/extensions/${other}/settings`, { hours_mode: "none" });
  });

  it("imports users from CSV with a dry run first, all or nothing", async () => {
    const csv = [
      "Email,Display name,first_name,last_name,mobile,roles,extension,ring_seconds,voicemail_email",
      "new1@acme.test,Noor Hassan,Noor,Hassan,+966511111111,agent;supervisor,2001,25,attach",
      "\"new2@acme.test\",\"Omar, Jr\",,,,,1002,,",
      "sara@acme.test,,,,,admin,,40,",
    ].join("\r\n");
    const dry = await root.post(`/tenants/${acme}/users/import`, { csv });
    expect(dry.status).toBe(200);
    expect(dry.body.applied).toBe(false);
    expect(dry.body.results.map((r: any) => [r.email, r.action, r.extension_action ?? null])).toEqual([
      ["new1@acme.test", "create", "create"], ["new2@acme.test", "create", "link"], ["sara@acme.test", "update", null],
    ]);
    expect((await dbi.admin.query("SELECT 1 FROM web_users WHERE email = 'new1@acme.test'")).rowCount).toBe(0);

    // One bad row stops the whole import.
    const bad = await root.post(`/tenants/${acme}/users/import`, { csv: csv + "\r\nbroken,X,,,,,,,", dry_run: false });
    expect(bad.status).toBe(422);
    expect(bad.body.results.at(-1)).toMatchObject({ row: 5, action: "error" });
    expect((await dbi.admin.query("SELECT 1 FROM web_users WHERE email = 'new1@acme.test'")).rowCount).toBe(0);

    h.events.length = 0;
    const ok = await root.post(`/tenants/${acme}/users/import`, { csv, dry_run: false });
    expect(ok.status).toBe(200);
    expect(ok.body.applied).toBe(true);
    expect(ok.body.results[0].initial_password).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(ok.body.results[2].initial_password).toBeUndefined();
    const u1 = (await dbi.admin.query("SELECT u.display_name, u.roles, u.mobile, s.username FROM web_users u JOIN sip_subscribers s ON s.id = u.sip_subscriber_id WHERE email = 'new1@acme.test'")).rows[0];
    expect(u1).toEqual({ display_name: "Noor Hassan", roles: ["agent", "supervisor"], mobile: "+966511111111", username: "2001" });
    expect((await dbi.admin.query("SELECT display_name FROM web_users WHERE email = 'new2@acme.test'")).rows[0].display_name).toBe("Omar, Jr");
    const sara = (await dbi.admin.query("SELECT roles FROM web_users WHERE email = 'sara@acme.test'")).rows[0];
    expect(sara.roles).toEqual(["tenant_admin"]);
    const set = await dbi.admin.query("SELECT e.ring_seconds, e.voicemail_email FROM extension_settings e JOIN sip_subscribers s ON s.id = e.subscriber_id WHERE s.username = '2001'");
    expect(set.rows[0]).toEqual({ ring_seconds: 25, voicemail_email: "attach" });
    expect(h.events.some((e) => e.type.endsWith("pbx.extension.created") && e.data.extension === "2001")).toBe(true);

    // Re-importing the same file changes nothing new and creates nobody twice.
    const again = await root.post(`/tenants/${acme}/users/import`, { csv, dry_run: true });
    expect(again.body.results.map((r: any) => r.action)).toEqual(["update", "update", "update"]);
  });

  it("rejects files it cannot read and exports a CSV that imports back", async () => {
    expect((await root.post(`/tenants/${acme}/users/import`, { csv: "name\nx" })).status).toBe(422);
    expect((await root.post(`/tenants/${acme}/users/import`, { csv: "email,salary\na@acme.test,1" })).status).toBe(422);
    const out = await root.get(`/tenants/${acme}/users/export.csv`);
    expect(out.status).toBe(200);
    expect(String(out.headers["content-type"])).toContain("text/csv");
    const text = Buffer.from(out.body).toString("utf8");
    expect(text).toContain("email,display_name,first_name");
    expect(text).toContain("new1@acme.test,Noor Hassan,Noor,Hassan,'+966511111111,,,agent;supervisor,2001,25,attach,no");
    expect(text).toContain('"Omar, Jr"');
    expect(text).not.toMatch(/argon2|password/i);
    const back = await root.post(`/tenants/${acme}/users/import`, { csv: text, dry_run: true });
    expect(back.status).toBe(200);
    expect(back.body.results.every((r: any) => r.action === "update" || r.action === "unchanged")).toBe(true);
  });

  it("copies chosen sections to other extensions, never status or PIN", async () => {
    await root.patch(`/tenants/${acme}/users/${user}`, { mobile: "+966501234567" });
    expect((await root.put(`/tenants/${acme}/extensions/${ext}/settings`, {
      ring_seconds: 45, voicemail_email: "notify", manual_status: "dnd", vm_pin: "4321",
      forwarding: { available: { ring: true, no_answer: { type: "mobile" } } },
    })).status).toBe(200);
    // 1002 has no user, so it has no mobile to forward to: nothing is saved.
    const bad = await root.post(`/tenants/${acme}/extensions/${ext}/settings/copy`, { to: [other], sections: ["call_handling"] });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain("1002");
    expect((await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body.ring_seconds).not.toBe(45);

    await root.put(`/tenants/${acme}/extensions/${ext}/settings`, { forwarding: { available: { ring: true, no_answer: { type: "voicemail" } } } });
    h.events.length = 0;
    const ok = await root.post(`/tenants/${acme}/extensions/${ext}/settings/copy`, { to: [other, ext], sections: ["call_handling", "voicemail"] });
    expect(ok.status).toBe(200);
    expect(ok.body.copied).toEqual([{ extension_id: other, extension: "1002" }]);
    const got = (await root.get(`/tenants/${acme}/extensions/${other}/settings`)).body;
    expect(got).toMatchObject({ ring_seconds: 45, voicemail_email: "notify", manual_status: "auto", has_vm_pin: false });
    expect(h.events.some((e: any) => e.type.endsWith("pbx.extension.updated") && e.data?.extension === "1002")).toBe(true);

    expect((await root.post(`/tenants/${acme}/extensions/${ext}/settings/copy`, { to: [ext], sections: ["voicemail"] })).status).toBe(422);
    expect((await root.post(`/tenants/${acme}/extensions/${ext}/settings/copy`, { to: [other], sections: ["status"] })).status).toBe(422);
  });

  it("deleting the extension deletes its settings", async () => {
    await root.patch(`/tenants/${acme}/users/${user}`, { sip_subscriber_id: null });
    expect((await root.del(`/tenants/${acme}/extensions/${ext}`)).status).toBe(204);
    const rows = await h.db.tenant(acme, (c) => c.query("SELECT * FROM extension_settings WHERE subscriber_id = $1", [ext]));
    expect(rows.rowCount).toBe(0);
  });
});

/** A silent 16-bit PCM mono WAV. */
function makeWav(rate: number, samples: number): Buffer {
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(samples * 2, 40);
  return b;
}
