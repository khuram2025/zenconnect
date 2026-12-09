import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { meetingIcs } from "../src/meetings/ics.js";
import { nextOccurrence } from "../src/routes/meetings.js";

const suite = ADMIN_URL ? describe : describe.skip;
const SECRET = "test-livekit-secret-0123456789abcdef";

/** A stand-in for LiveKit's room service: checks our admin tokens and records what we asked for. */
function fakeLiveKit() {
  const calls: Array<{ method: string; body: any; grant: any }> = [];
  const participants = new Map<string, any[]>();
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const ch of req) raw += ch;
    const method = (req.url ?? "").split("/").pop()!;
    try {
      const { payload } = await jwtVerify(String(req.headers.authorization).replace("Bearer ", ""), new TextEncoder().encode(SECRET), { issuer: "testkey" });
      const body = JSON.parse(raw || "{}");
      calls.push({ method, body, grant: payload.video });
      res.setHeader("content-type", "application/json");
      if (method === "ListParticipants") return res.end(JSON.stringify({ participants: participants.get(body.room) ?? [] }));
      if (method === "CreateRoom") return res.end(JSON.stringify({ sid: "RM_x", name: body.name }));
      return res.end("{}");
    } catch {
      res.statusCode = 401;
      res.end(JSON.stringify({ code: "unauthenticated" }));
    }
  });
  return { server, calls, participants };
}

suite("meetings: scheduling, joining, lobby, guests, host controls", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let lk: ReturnType<typeof fakeLiveKit>;
  let acme = "";
  let globex = "";
  let alice: ReturnType<typeof client>;
  let bob: ReturnType<typeof client>;
  let carol: ReturnType<typeof client>;
  let hank: ReturnType<typeof client>;
  let guest: ReturnType<typeof client>;
  const uid: Record<string, string> = {};

  beforeAll(async () => {
    lk = fakeLiveKit();
    await new Promise<void>((r) => lk.server.listen(0, "127.0.0.1", r));
    const port = (lk.server.address() as { port: number }).port;
    process.env.LIVEKIT_API_KEY = "testkey";
    process.env.LIVEKIT_API_SECRET = SECRET;
    process.env.LIVEKIT_URL = `http://127.0.0.1:${port}`;
    dbi = await freshDatabase();
    h = await makeApp(dbi, { livekit: true });
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    await root.login(creds.email, creds.password);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    const ext = (await root.post(`/tenants/${acme}/extensions`, { extension: "1001", display_name: "Alice desk" })).body.id;
    const user = async (t: string, email: string, name: string, sid?: string) => {
      const r = await root.post(`/tenants/${t}/users`, { email, display_name: name, roles: ["agent"], password: "Phone-Passw0rd!", ...(sid ? { sip_subscriber_id: sid } : {}) });
      uid[email] = r.body.id;
      const c = client(h.app);
      await c.login(email, "Phone-Passw0rd!");
      return c;
    };
    alice = await user(acme, "alice@acme.test", "Alice Agent", ext);
    bob = await user(acme, "bob@acme.test", "Bob Builder");
    carol = await user(acme, "carol@acme.test", "Carol Chen");
    hank = await user(globex, "hank@globex.test", "Hank");
    guest = client(h.app);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
    lk?.server.close();
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    delete process.env.LIVEKIT_URL;
  });

  it("schedules a meeting with colleagues and an outside guest, and lists it for each of them", async () => {
    const starts = new Date(Date.now() + 3600_000).toISOString();
    const r = await alice.post(`/tenants/${acme}/meetings`, {
      title: "Weekly review", starts_at: starts, duration_minutes: 45, passcode: true,
      invitees: [{ user_id: uid["bob@acme.test"], role: "cohost" }, { user_id: uid["carol@acme.test"] }, { email: "Vendor@Example.com", name: "Vic Vendor" }],
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ title: "Weekly review", kind: "scheduled", my_role: "host", duration_minutes: 45, lobby: "guests", status: "scheduled" });
    expect(r.body.code).toMatch(/^[a-z]{10}$/);
    expect(r.body.code_display).toMatch(/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    expect(r.body.passcode).toMatch(/^\d{6}$/);
    expect(r.body.join_url).toMatch(new RegExp(`/m/${r.body.code}$`));
    // invite links use the configured console address, not the request's Host header
    h.cfg.publicUrl = "https://console.example:9443";
    try {
      const again = await bob.get(`/tenants/${acme}/meetings/${r.body.id}`);
      expect(again.body.join_url).toBe(`https://console.example:9443/m/${r.body.code}`);
    } finally {
      h.cfg.publicUrl = null;
    }
    expect(r.body.invitees.map((i: any) => [i.name, i.role])).toEqual([["Bob Builder", "cohost"], ["Carol Chen", "attendee"], ["Vic Vendor", "attendee"]]);

    const mine = await bob.get(`/tenants/${acme}/meetings`);
    expect(mine.body.items).toHaveLength(1);
    expect(mine.body.items[0]).toMatchObject({ title: "Weekly review", my_role: "cohost", invitee_count: 3 });
    // Attendees see that a passcode exists, never the passcode itself.
    const asCarol = await carol.get(`/tenants/${acme}/meetings/${r.body.id}`);
    expect(asCarol.body).toMatchObject({ my_role: "attendee", passcode: "required" });
    // Other companies can't see or open it.
    expect((await hank.get(`/tenants/${acme}/meetings`)).status).toBe(404);
    expect((await hank.get(`/tenants/${globex}/meetings`)).body.items).toHaveLength(0);
    expect((await hank.get(`/tenants/${globex}/meetings/${r.body.id}`)).status).toBe(404);

    const ics = await bob.get(`/tenants/${acme}/meetings/${r.body.id}/invite.ics`);
    expect(ics.status).toBe(200);
    expect(String(ics.headers["content-type"])).toContain("text/calendar");
    const text = Buffer.from(ics.body).toString().replace(/\r\n /g, "");
    expect(text).toContain("SUMMARY:Weekly review");
    expect(text).toContain("ATTENDEE;CN=Vic Vendor;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:vendor@example.com");
    expect(text.replace(/\r\n /g, "")).toContain(`/m/${r.body.code}`);
  });

  it("lets colleagues join with a LiveKit token scoped to the room, and makes the meeting live", async () => {
    const m = (await alice.post(`/tenants/${acme}/meetings`, { kind: "instant", invitees: [{ user_id: uid["bob@acme.test"] }], ring: true })).body;
    expect(m.title).toBe("Alice Agent's meeting");
    expect(h.events.some((e) => e.type === "zc.meeting.ring" && e.data.user_ids.includes(uid["bob@acme.test"]))).toBe(true);
    const j = await alice.post(`/tenants/${acme}/meetings/${m.id}/join`, {});
    expect(j.status).toBe(200);
    expect(j.body).toMatchObject({ status: "admitted", role: "host" });
    expect(j.body.url).toMatch(/^ws:\/\/.+\/lk$/);
    const { payload } = await jwtVerify(j.body.token, new TextEncoder().encode(SECRET), { issuer: "testkey" });
    expect(payload.sub).toBe(j.body.identity);
    expect(payload.video).toMatchObject({ room: `m-${m.id}`, roomJoin: true, canPublish: true, canPublishData: true });
    expect((payload.video as any).roomAdmin).toBeUndefined();
    expect(JSON.parse(String(payload.metadata))).toMatchObject({ role: "host", user_id: uid["alice@acme.test"], ext: "1001" });
    expect(lk.calls.some((c) => c.method === "CreateRoom" && c.body.name === `m-${m.id}`)).toBe(true);
    expect((await alice.get(`/tenants/${acme}/meetings/${m.id}`)).body.status).toBe("live");

    // Any colleague may join an unlocked meeting; another company may not.
    const c = await carol.post(`/tenants/${acme}/meetings/${m.id}/join`, {});
    expect(c.body.role).toBe("attendee");
    expect((await hank.post(`/tenants/${acme}/meetings/${m.id}/join`, {})).status).toBe(404);

    // Locked: hosts still get in, others get 423.
    expect((await carol.post(`/tenants/${acme}/meetings/${m.id}/lock`, { locked: true })).status).toBe(403);
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/lock`, { locked: true })).body.locked).toBe(true);
    expect((await carol.post(`/tenants/${acme}/meetings/${m.id}/join`, {})).status).toBe(423);
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/join`, {})).status).toBe(200);
  });

  it("puts guests in the lobby until a host admits them, checking the passcode", async () => {
    const m = (await alice.post(`/tenants/${acme}/meetings`, { kind: "instant", title: "Customer demo", passcode: "4321" })).body;
    const info = await guest.get(`/public/meet/${m.code_display}`);
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({ title: "Customer demo", company: "Acme", organizer_name: "Alice Agent", needs_passcode: true, member: null });
    expect(info.body.passcode).toBeUndefined();
    // A signed-in colleague is told to join as themselves.
    expect((await bob.get(`/public/meet/${m.code}`)).body.member).toMatchObject({ tenant_id: acme, meeting_id: m.id });
    expect((await guest.get(`/public/meet/abcdefghij`)).status).toBe(404);

    expect((await guest.post(`/public/meet/${m.code}/join`, { name: "Gail Guest", passcode: "0000" })).status).toBe(422);
    const w = await guest.post(`/public/meet/${m.code}/join`, { name: "Gail Guest", passcode: "4321" });
    expect(w.body).toMatchObject({ status: "waiting" });
    expect(w.body.token).toBeUndefined();
    const ticket = w.body.ticket;

    // Not a host: can't see or decide the lobby.
    expect((await carol.get(`/tenants/${acme}/meetings/${m.id}/lobby`)).status).toBe(403);
    const lobby = await alice.get(`/tenants/${acme}/meetings/${m.id}/lobby`);
    expect(lobby.body.items).toMatchObject([{ name: "Gail Guest", guest: true }]);
    expect(lk.calls.some((c) => c.method === "SendData" && c.body.room === `m-${m.id}`)).toBe(true);

    // The guest waits (long poll); the host admits; the wait returns a guest token.
    const waiting = guest.get(`/public/meet/${m.code}/lobby?ticket=${ticket}&wait=10`);
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/lobby/${lobby.body.items[0].id}/admit`, {})).status).toBe(200);
    const done = await waiting;
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(done.body).toMatchObject({ status: "admitted", role: "guest" });
    const { payload } = await jwtVerify(done.body.token, new TextEncoder().encode(SECRET), { issuer: "testkey" });
    expect(payload.sub).toBe(`g:${lobby.body.items[0].id}`);
    expect(JSON.parse(String(payload.metadata))).toMatchObject({ role: "guest", guest: true, user_id: null });
    // A wrong ticket finds nothing.
    expect((await guest.get(`/public/meet/${m.code}/lobby?ticket=${"x".repeat(32)}&wait=0`)).status).toBe(404);

    // Denied guests are told so.
    const w2 = await guest.post(`/public/meet/${m.code}/join`, { name: "Mallory", passcode: "4321" });
    const l2 = (await alice.get(`/tenants/${acme}/meetings/${m.id}/lobby`)).body.items[0];
    await alice.post(`/tenants/${acme}/meetings/${m.id}/lobby/${l2.id}/deny`, {});
    expect((await guest.get(`/public/meet/${m.code}/lobby?ticket=${w2.body.ticket}&wait=0`)).body.status).toBe("denied");

    // Guests are refused when the organizer turns guests off.
    await alice.patch(`/tenants/${acme}/meetings/${m.id}`, { allow_guests: false });
    expect((await guest.post(`/public/meet/${m.code}/join`, { name: "Late", passcode: "4321" })).status).toBe(403);
  });

  it("lobby 'nobody' lets guests straight in; 'everyone' makes colleagues wait too", async () => {
    const open = (await alice.post(`/tenants/${acme}/meetings`, { kind: "instant", lobby: "nobody" })).body;
    const g = await guest.post(`/public/meet/${open.code}/join`, { name: "Quick Guest" });
    expect(g.body).toMatchObject({ status: "admitted", role: "guest" });

    const strict = (await alice.post(`/tenants/${acme}/meetings`, { kind: "instant", lobby: "everyone", invitees: [{ user_id: uid["bob@acme.test"], role: "cohost" }] })).body;
    const c = await carol.post(`/tenants/${acme}/meetings/${strict.id}/join`, {});
    expect(c.body.status).toBe("waiting");
    // Co-hosts skip the lobby and can admit.
    expect((await bob.post(`/tenants/${acme}/meetings/${strict.id}/join`, {})).body.role).toBe("cohost");
    await bob.post(`/tenants/${acme}/meetings/${strict.id}/lobby/admit-all`, {});
    const admitted = await carol.get(`/public/meet/${strict.code}/lobby?ticket=${c.body.ticket}&wait=0`);
    expect(admitted.body).toMatchObject({ status: "admitted", role: "attendee" });
    expect(admitted.body.identity).toMatch(new RegExp(`^u:${uid["carol@acme.test"]}:`));
  });

  it("host controls go through LiveKit's room API with the caller's role checked", async () => {
    const m = (await alice.post(`/tenants/${acme}/meetings`, { kind: "instant" })).body;
    const room = `m-${m.id}`;
    lk.participants.set(room, [
      { sid: "PA_a", identity: "u:a:1", metadata: JSON.stringify({ role: "host", user_id: uid["alice@acme.test"] }), tracks: [] },
      { sid: "PA_c", identity: `u:${uid["carol@acme.test"]}:1`, metadata: JSON.stringify({ role: "attendee", user_id: uid["carol@acme.test"] }),
        attributes: { hand: "123" },
        tracks: [{ sid: "TR_mic", source: "MICROPHONE", muted: false }, { sid: "TR_cam", source: "CAMERA", muted: false }] },
      { sid: "PA_g", identity: "g:00000000-0000-4000-8000-000000000001", metadata: JSON.stringify({ role: "guest", user_id: null }),
        tracks: [{ sid: "TR_gmic", source: "MICROPHONE", muted: false }] },
    ]);
    const carolId = `u:${uid["carol@acme.test"]}:1`;
    expect((await carol.post(`/tenants/${acme}/meetings/${m.id}/participants/g:x/remove`, {})).status).toBe(403);
    lk.calls.length = 0;
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/participants/${carolId}/mute`, { kind: "audio" })).body.muted).toBe(1);
    expect(lk.calls.find((c) => c.method === "MutePublishedTrack")!.body).toMatchObject({ room, identity: carolId, track_sid: "TR_mic", muted: true });
    expect(lk.calls.find((c) => c.method === "MutePublishedTrack")!.grant).toMatchObject({ room, roomAdmin: true });

    lk.calls.length = 0;
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/mute-all`, {})).body.muted).toBe(2);
    expect(lk.calls.filter((c) => c.method === "MutePublishedTrack").map((c) => c.body.track_sid).sort()).toEqual(["TR_gmic", "TR_mic"]);

    await alice.post(`/tenants/${acme}/meetings/${m.id}/participants/${carolId}/lower-hand`, {});
    expect(lk.calls.find((c) => c.method === "UpdateParticipant")!.body.attributes).toMatchObject({ hand: "" });

    lk.calls.length = 0;
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/participants/${carolId}/role`, { role: "cohost" })).body.role).toBe("cohost");
    const up = lk.calls.find((c) => c.method === "UpdateParticipant")!.body;
    expect(JSON.parse(up.metadata)).toMatchObject({ role: "cohost" });
    // Carol is now a co-host and may use host controls.
    expect((await carol.get(`/tenants/${acme}/meetings/${m.id}/lobby`)).status).toBe(200);
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/participants/g:00000000-0000-4000-8000-000000000001/role`, { role: "cohost" })).status).toBe(422);

    lk.calls.length = 0;
    await carol.post(`/tenants/${acme}/meetings/${m.id}/participants/g:00000000-0000-4000-8000-000000000001/remove`, {});
    expect(lk.calls.some((c) => c.method === "RemoveParticipant" && c.body.identity === "g:00000000-0000-4000-8000-000000000001")).toBe(true);

    // Only the organizer can cancel; ending closes the meeting for everyone.
    expect((await carol.del(`/tenants/${acme}/meetings/${m.id}`)).status).toBe(403);
    await alice.post(`/tenants/${acme}/meetings/${m.id}/join`, {});
    expect((await alice.post(`/tenants/${acme}/meetings/${m.id}/end`, {})).status).toBe(200);
    expect(lk.calls.some((c) => c.method === "DeleteRoom" && c.body.room === room)).toBe(true);
    const after = (await alice.get(`/tenants/${acme}/meetings/${m.id}`)).body;
    expect(after.status).toBe("ended");
    expect(after.attendance.every((a: any) => !a.present)).toBe(true);
    expect((await alice.get(`/tenants/${acme}/meetings?scope=past`)).body.items.map((i: any) => i.id)).toContain(m.id);
  });

  it("closes attendance from signed LiveKit webhooks and rejects unsigned ones", async () => {
    const m = (await alice.post(`/tenants/${acme}/meetings`, { kind: "instant" })).body;
    const j = await bob.post(`/tenants/${acme}/meetings/${m.id}/join`, {});
    const send = async (body: object, secret = SECRET) => {
      const raw = JSON.stringify(body);
      const token = await new SignJWT({ sha256: createHash("sha256").update(raw).digest("base64") })
        .setProtectedHeader({ alg: "HS256" }).setIssuer("testkey").setExpirationTime("1m").sign(new TextEncoder().encode(secret));
      return h.app.inject({ method: "POST", url: "/api/v1/meetings/livekit/webhook", payload: raw, headers: { "content-type": "application/webhook+json", authorization: token } });
    };
    expect((await send({ event: "room_finished", room: { name: `m-${m.id}` } }, "wrong-secret-wrong-secret-wrong-secret")).statusCode).toBe(401);
    expect((await bob.get(`/tenants/${acme}/meetings/${m.id}`)).body.status).toBe("live");
    expect((await send({ event: "participant_left", room: { name: `m-${m.id}` }, participant: { identity: j.body.identity } })).statusCode).toBe(200);
    expect((await bob.get(`/tenants/${acme}/meetings/${m.id}`)).body.attendance[0]).toMatchObject({ name: "Bob Builder", present: false });
    expect((await send({ event: "room_finished", room: { name: `m-${m.id}` } })).statusCode).toBe(200);
    expect((await bob.get(`/tenants/${acme}/meetings/${m.id}`)).body.status).toBe("ended");
  });

  it("respond, ring and the per-person stream", async () => {
    const m = (await alice.post(`/tenants/${acme}/meetings`, { kind: "scheduled", starts_at: new Date(Date.now() + 86400_000).toISOString(), invitees: [{ user_id: uid["carol@acme.test"] }] })).body;
    expect((await carol.post(`/tenants/${acme}/meetings/${m.id}/respond`, { response: "accepted" })).body.response).toBe("accepted");
    expect((await bob.post(`/tenants/${acme}/meetings/${m.id}/respond`, { response: "accepted" })).status).toBe(404);
    expect((await carol.get(`/tenants/${acme}/meetings`)).body.items.find((i: any) => i.id === m.id).response).toBe("accepted");
    const r = await carol.post(`/tenants/${acme}/meetings/${m.id}/ring`, { user_ids: [uid["bob@acme.test"]] });
    expect(r.status).toBe(200);
    expect((await bob.get(`/tenants/${acme}/meetings`)).body.items.map((i: any) => i.id)).toContain(m.id);
    const ev = h.events.filter((e) => e.type === "zc.meeting.ring").at(-1)!;
    expect(ev.subject).toBe(`zc.${acme}.meeting.ring`);
    expect(ev.data).toMatchObject({ meeting_id: m.id, user_ids: [uid["bob@acme.test"]], from_user_id: uid["carol@acme.test"] });
    // Events carry ids only.
    expect(JSON.stringify(ev.data)).not.toContain(m.title);
    const code = await bob.get(`/tenants/${acme}/meetings/by-code/${m.code_display}`);
    expect(code.body).toMatchObject({ id: m.id, join_path: `/m/${m.code}` });
  });
});

describe("meeting helpers", () => {
  it("works out the next start of repeating meetings", () => {
    const base = { duration_minutes: 30, recurrence_until: null };
    const mon = new Date("2026-12-07T09:00:00Z"); // a Monday
    expect(nextOccurrence({ ...base, starts_at: mon, recurrence: null }, new Date("2026-12-10T00:00:00Z"))?.toISOString()).toBe(mon.toISOString());
    expect(nextOccurrence({ ...base, starts_at: mon, recurrence: "weekly" }, new Date("2026-12-10T00:00:00Z"))?.toISOString()).toBe("2026-12-14T09:00:00.000Z");
    expect(nextOccurrence({ ...base, starts_at: mon, recurrence: "daily" }, new Date("2026-12-10T09:10:00Z"))?.toISOString()).toBe("2026-12-10T09:00:00.000Z");
    // Saturday -> the next weekday is Monday.
    expect(nextOccurrence({ ...base, starts_at: mon, recurrence: "weekdays" }, new Date("2026-12-12T10:00:00Z"))?.toISOString()).toBe("2026-12-14T09:00:00.000Z");
    expect(nextOccurrence({ ...base, starts_at: mon, recurrence: "weekly", recurrence_until: "2026-12-10" }, new Date("2026-12-11T00:00:00Z"))).toBeNull();
  });

  it("writes a valid calendar invitation", () => {
    const ics = meetingIcs({
      uid: "x@zenconnect", title: "Plan, review; and more", description: "Line 1\nLine 2", url: "https://pbx.example/m/abcdefghij",
      code: "abc-defg-hij", passcode: "1234", start: new Date("2026-12-07T09:00:00Z"), minutes: 30, recurrence: "weekdays", until: "2027-01-31",
      organizer: "Alice", attendees: [{ name: "Vic", email: "v@example.com" }, { name: "Bob", email: null }], cancelled: false, sequence: 0,
    });
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics).toContain("DTSTART:20261207T090000Z\r\n");
    expect(ics).toContain("DTEND:20261207T093000Z\r\n");
    expect(ics).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20270131T235959Z");
    expect(ics).toContain("SUMMARY:Plan\\, review\\; and more");
    expect(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    expect(ics.match(/ATTENDEE/g)).toHaveLength(1);
  });
});
