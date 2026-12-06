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
    await root.post(`/tenants/${globex}/users`, { email: "boss@globex.test", display_name: "Boss", roles: ["tenant_admin"], password: "Globex-Passw0rd!" });
    expect((await boss.login("boss@globex.test", "Globex-Passw0rd!")).status).toBe(200);
    expect((await boss.get(`/tenants/${acme}/extensions/${ext}/settings`)).status).toBe(404);
    expect((await boss.get(`/tenants/${globex}/extensions/${ext}/settings`)).status).toBe(404);
    expect((await boss.put(`/tenants/${globex}/extensions/${ext}/settings`, { ring_seconds: 10 })).status).toBe(404);
    const rows = await h.db.tenant(globex, (c) => c.query("SELECT * FROM extension_settings"));
    expect(rows.rowCount).toBe(0);
  });

  it("agents cannot change call settings", async () => {
    await root.post(`/tenants/${acme}/users/${user}/reset_password`, { password: "Agent-1" });
    const agent = client(h.app);
    expect((await agent.login("sara@acme.test", "Agent-1")).status).toBe(200);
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
    expect((await root.put(`/tenants/${acme}/extensions/${other}/greetings/lunch`, { audio_base64: wav.toString("base64") })).status).toBe(404);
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
