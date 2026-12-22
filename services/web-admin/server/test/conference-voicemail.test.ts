import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pinMatches, weakPin } from "../src/lib/pin-hash.js";
import { PURGE_CONFIRMATION } from "../src/routes/voicemail-policy.js";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

// Conference access (056, routes/conference-rooms.ts) and voicemail policy (057, routes/voicemail-policy.ts).
// Synthetic companies and PINs only.
suite("conference rooms and voicemail policy (migrations 056/057)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";
  let globex = "";
  const rooms = () => `/tenants/${acme}/conference-rooms`;
  const vm = () => `/tenants/${acme}/voicemail-policy`;
  const q = (sql: string, args: unknown[] = []) => dbi.admin.query(sql, args);

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const n of ["1000", "1003"]) {
      expect((await root.post(`/tenants/${acme}/extensions`, { extension: n, display_name: `Ext ${n}` })).status).toBe(201);
    }
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  describe("conference access number", () => {
    it("is off on the ZenConnect codes and 7000 on the 3CX codes", async () => {
      let r = await root.get(rooms());
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ access_code: null, items: [] });
      expect((await root.put(`/tenants/${acme}/feature-codes`, { profile: "3cx", operator_extension: "1003" })).status).toBe(200);
      r = await root.get(rooms());
      expect(r.body.access_code).toBe("7000");
      const fc = await root.get(`/tenants/${acme}/feature-codes`);
      expect(fc.body.features.find((f: any) => f.key === "conference_access")).toMatchObject({
        code: "7000", defaults: { zenconnect: null, "3cx": "7000" },
      });
    });

    it("never collides with the park orbits or a number of the company", async () => {
      // the ZenConnect park (*70) keeps 7001-7099: 7000 cannot be the access number with it
      let r = await root.post(`/tenants/${acme}/feature-codes/check`, { profile: "3cx", codes: { park_auto: "*70" } });
      expect(r.body.problems).toEqual([expect.objectContaining({ key: "conference_access", problem: "system_number" })]);
      r = await root.post(`/tenants/${acme}/feature-codes/check`, { profile: "3cx", codes: { conference_access: "1234567" } });
      expect(r.body.errors[0].message).toContain("digits (up to 6)");
      // the 3CX slot codes never overlap it
      r = await root.post(`/tenants/${acme}/feature-codes/check`, { profile: "3cx" });
      expect(r.body.ok).toBe(true);
      // an extension 7000 is refused while 7000 is the access number
      r = await root.post(`/tenants/${acme}/extensions`, { extension: "7000", display_name: "Seven" });
      expect(r.status).toBe(409);
    });

    it("requires a strong organizer PIN", async () => {
      const bad = [
        [{ room: "100", name: "Board", organizer_pin: "4821" }, "organizer_pin"],                                 // too short
        [{ room: "100", name: "Board", organizer_pin: "111111" }, "organizer_pin"],                               // one digit
        [{ room: "100", name: "Board", organizer_pin: "123456" }, "organizer_pin"],                               // a run
        [{ room: "100", name: "Board", organizer_pin: "910024" }, "organizer_pin"],                               // contains the room
        [{ room: "100", name: "Board", organizer_pin: "582913", participant_pin: "582913" }, "participant_pin"],  // same
        [{ room: "100", name: "Board" }, "organizer_pin"],                                                        // missing
        [{ room: "12", name: "Board", organizer_pin: "582913" }, "room"],
      ] as const;
      for (const [body, field] of bad) {
        const r = await root.post(rooms(), body);
        expect(r.status, JSON.stringify(body)).toBe(422);
        expect(r.body.errors.map((e: any) => e.field)).toContain(field);
      }
    });

    it("stores PINs as hashes and never returns them", async () => {
      const r = await root.post(rooms(), { room: "100", name: "Board", organizer_pin: "582913", participant_pin: "7351" });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ room: "100", name: "Board", has_participant_pin: true, max_members: 25, dial_out: false, enabled: true });
      expect(JSON.stringify(r.body)).not.toMatch(/582913|7351|scrypt/);
      const row = (await q("SELECT organizer_pin_hash, participant_pin_hash, allow_dial_out FROM pbx_conference_rooms WHERE tenant_id = $1", [acme])).rows[0];
      expect(row.organizer_pin_hash).toMatch(/^scrypt\$16384\$8\$1\$/);
      expect(await pinMatches(row.organizer_pin_hash, "582913")).toBe(true);
      expect(await pinMatches(row.participant_pin_hash, "7351")).toBe(true);
      expect(await pinMatches(row.organizer_pin_hash, "7351")).toBe(false);
      expect(row.allow_dial_out).toBe(false);
      const a = await q("SELECT detail::text FROM audit_log WHERE tenant_id = $1 AND action = 'conference_room.created'", [acme]);
      expect(a.rows[0].detail).not.toMatch(/582913|7351|scrypt/);
      expect((await root.post(rooms(), { room: "100", name: "Again", organizer_pin: "640271" })).status).toBe(409);
    });

    it("edits a room", async () => {
      const id = (await root.get(rooms())).body.items[0].id;
      let r = await root.patch(`${rooms()}/${id}`, { participant_pin: "582913" });   // = organizer PIN
      expect(r.status).toBe(422);
      r = await root.patch(`${rooms()}/${id}`, { participant_pin: null, end_with_organizer: true, max_members: 5, version: 1 });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ has_participant_pin: false, end_with_organizer: true, max_members: 5, version: 2 });
      expect((await root.patch(`${rooms()}/${id}`, { name: "x", version: 1 })).status).toBe(409);
      r = await root.patch(`${rooms()}/${id}`, { organizer_pin: "640271" });
      expect(r.status).toBe(200);
      const row = (await q("SELECT organizer_pin_hash FROM pbx_conference_rooms WHERE id = $1", [id])).rows[0];
      expect(await pinMatches(row.organizer_pin_hash, "640271")).toBe(true);
      // the database refuses dial-out whatever writes it
      await expect(q("UPDATE pbx_conference_rooms SET allow_dial_out = true WHERE id = $1", [id])).rejects.toThrow(/allow_dial_out/);
    });

    it("keeps companies apart", async () => {
      expect((await root.get(`/tenants/${globex}/conference-rooms`)).body.items).toEqual([]);
      const id = (await root.get(rooms())).body.items[0].id;
      expect((await root.patch(`/tenants/${globex}/conference-rooms/${id}`, { name: "x" })).status).toBe(404);
      expect((await root.del(`/tenants/${globex}/conference-rooms/${id}`)).status).toBe(404);
      expect((await root.del(`${rooms()}/${id}`)).status).toBe(204);
    });

    it("weak PIN rules", () => {
      expect(weakPin("000000")).not.toBeNull();
      expect(weakPin("987654")).not.toBeNull();
      expect(weakPin("482913")).toBeNull();
      expect(weakPin("4100", "100")).not.toBeNull();
    });
  });

  describe("voicemail policy", () => {
    it("a company without a policy keeps today's behaviour", async () => {
      const r = await root.get(`/tenants/${globex}/voicemail-policy`);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({
        configured: false, version: 0, operator_transfer: true, mailbox_limit_mb: 5120, retention_days: 30,
        purge_enabled: false, min_message_seconds: 2, operator_active: false, recent_runs: [],
      });
    });

    it("saves the 3CX defaults; the operator comes from the feature codes", async () => {
      h.events.length = 0;
      const r = await root.put(vm(), {});
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ configured: true, version: 1, mailbox_limit_mb: 5120, retention_days: 30, purge_enabled: false,
        operator_extension: "1003", operator_active: true });
      expect(h.events.find((e) => e.type === "zc.pbx.routing.updated")?.data).toMatchObject({ tenant_id: acme, what: "voicemail_policy" });
    });

    it("turns voicemail into text only when switched on, and other saves keep the switch", async () => {
      expect((await root.get(vm())).body.transcribe).toBe(false);
      let r = await root.put(vm(), { transcribe: true });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.transcribe).toBe(true);
      expect((await root.put(vm(), { retention_days: 30 })).body.transcribe).toBe(true);
      expect((await root.put(vm(), { transcribe: "yes" })).status).toBe(422);
      r = await root.put(vm(), { transcribe: false });
      expect(r.body.transcribe).toBe(false);
      expect((await q("SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'voicemail_policy.updated' ORDER BY id DESC LIMIT 1", [acme])).rows[0].detail)
        .toMatchObject({ transcribe: false });
    });

    it("lets the phone system delete a text but never read one", async () => {
      const id = "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0077";
      await q("INSERT INTO voicemail_transcripts (tenant_id, message_id, extension, status, text) VALUES ($1, $2, '1001', 'done', 'secret')", [acme, id]);
      await q("SET ROLE zen_pbx_provisioner");
      try {
        await expect(q("SELECT text FROM voicemail_transcripts")).rejects.toThrow(/permission denied/);
        await expect(q("INSERT INTO voicemail_transcripts (tenant_id, message_id, extension) VALUES ($1, $1, '1001')", [acme])).rejects.toThrow(/permission denied/);
        expect((await q("SELECT tenant_id::text, extension, message_id::text FROM voicemail_transcripts WHERE created_at < now() + interval '1 hour'")).rows)
          .toEqual([{ tenant_id: acme, extension: "1001", message_id: id }]);
        expect((await q("DELETE FROM voicemail_transcripts WHERE tenant_id = $1 AND message_id = ANY($2::uuid[])", [acme, [id]])).rowCount).toBe(1);
      } finally {
        await q("RESET ROLE");
      }
    });

    it("does not delete anything until deletion is turned on with confirmation", async () => {
      let r = await root.put(vm(), { purge_enabled: true });
      expect(r.status).toBe(422);
      expect(r.body.errors[0].field).toBe("confirm_purge");
      r = await root.put(vm(), { purge_enabled: true, confirm_purge: "yes" });
      expect(r.status).toBe(422);
      expect((await root.get(vm())).body.purge_enabled).toBe(false);
      r = await root.put(vm(), { purge_enabled: true, confirm_purge: PURGE_CONFIRMATION, retention_days: 30 });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.purge_enabled).toBe(true);
      expect(r.body.purge_enabled_at).toBeTruthy();
      expect(r.body.purge_enabled_by).toMatch(/^[0-9a-f-]{36}$/);
      const at = r.body.purge_enabled_at;
      // later saves keep who turned it on and when, without asking again
      r = await root.put(vm(), { purge_enabled: true, retention_days: 45 });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toMatchObject({ purge_enabled: true, retention_days: 45, purge_enabled_at: at });
      const a = await q("SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'voicemail_policy.purge%' ORDER BY id", [acme]);
      expect(a.rows.map((x) => x.action)).toEqual(["voicemail_policy.purge_enabled"]);
      r = await root.put(vm(), { purge_enabled: false });
      expect(r.body).toMatchObject({ purge_enabled: false, purge_enabled_at: null, purge_enabled_by: null });
    });

    it("validates limits and versions", async () => {
      for (const body of [{ mailbox_limit_mb: 5 }, { mailbox_limit_mb: 200000 }, { retention_days: 0 }, { retention_days: 5000 }]) {
        expect((await root.put(vm(), body)).status, JSON.stringify(body)).toBe(422);
      }
      expect((await root.put(vm(), { version: 1 })).status).toBe(409);
    });

    it("the database also refuses deletion without a named person", async () => {
      await expect(q("UPDATE pbx_voicemail_policy SET purge_enabled = true WHERE tenant_id = $1", [acme])).rejects.toThrow(/needs the person/);
      // and a report-only run can never have deleted anything
      await expect(q("INSERT INTO pbx_voicemail_retention_runs (tenant_id, mode, retention_days, deleted) VALUES ($1, 'report', 30, 2)", [acme]))
        .rejects.toThrow(/check constraint/);
    });

    it("run now needs the phone system", async () => {
      expect((await root.post(`${vm()}/run`, {})).status).toBe(503);
    });

    it("reset removes the policy", async () => {
      expect((await root.del(vm())).status).toBe(204);
      expect((await root.get(vm())).body.configured).toBe(false);
    });
  });
});
