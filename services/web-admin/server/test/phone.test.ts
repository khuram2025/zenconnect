import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import push from "web-push";
import { randomBytes, randomUUID } from "node:crypto";
import { makeEvent } from "../src/events/envelope.js";
import { PHONES_TTL_MS } from "../src/routes/phone.js";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, linkDir, linkFile, makeApp } from "./helpers.js";

const suite = ADMIN_URL ? describe : describe.skip;

// Sign-in by extension, the directory, personal voicemail and the call-center profile (routes/phone.ts).
suite("phone features for native clients and the console", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  let globex = "";
  let root: ReturnType<typeof client>;
  let alice: ReturnType<typeof client>;
  let dev: ReturnType<typeof client>;
  const ids: Record<string, string> = {};

  const token = (body: Record<string, unknown>) =>
    h.app.inject({ method: "POST", url: "/api/v1/auth/token", headers: { "x-requested-with": "zenconnect" }, payload: { client: "desktop", ...body } });

  beforeAll(async () => {
    dbi = await freshDatabase();
    const keys=push.generateVAPIDKeys();
    vi.stubEnv("PHONE_PUSH_PUBLIC_KEY",keys.publicKey);
    vi.stubEnv("PHONE_PUSH_PRIVATE_KEY",keys.privateKey);
    vi.stubEnv("PHONE_PUSH_SUBJECT","https://phone.example.org");
    try { h = await makeApp(dbi); } finally { vi.unstubAllEnvs(); }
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
    expect((await user(acme, "alice@acme.test", "Alice Agent", ["agent"], ids.acme1001)).status).toBe(201);
    expect((await user(acme, "bob@acme.test", "Bob Builder", ["agent"], ids.acme1002)).status).toBe(201);
    expect((await user(acme, "dev@acme.test", "Dev Only", ["developer"])).status).toBe(201);
    expect((await user(globex, "hank@globex.test", "Hank", ["agent"], ids.globex1001)).status).toBe(201);
    alice = client(h.app);
    expect((await alice.login("alice@acme.test", "Phone-Passw0rd!")).status).toBe(200);
    dev = client(h.app);
    expect((await dev.login("dev@acme.test", "Phone-Passw0rd!")).status).toBe(200);
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("lets an administrator provision only an eligible user's current line in their company",async()=>{
    const users=`/tenants/${acme}/users`;
    const pass=randomBytes(24).toString("base64url")+"Aa1!";
    const email="provisioner@acme.test";
    const who=await root.post(users,{email,display_name:"Provisioner",password:pass,roles:["tenant_admin"]});
    expect(who.status).toBe(201);
    const admin=client(h.app);
    expect((await admin.login(email,pass)).status).toBe(200);
    const uid=(await alice.get("/auth/me")).body.user.id;
    const path=users+"/"+uid+"/phone-pair";
    const args={extension:"1001"};
    const issue=async()=>({code:(await admin.post(path,args)).body.code});
    const headers={"x-zen-phone":"1"};
    const connect=(ticket:object)=>client(h.app).post("/phone-app/connect",ticket,headers);
    expect((await alice.post(path,args)).status).toBe(403);
    expect((await admin.post(path.replace(acme,globex),args)).status).toBe(404);
    expect((await admin.post(path.replace(uid,who.body.id),args)).status).toBe(409);
    expect((await admin.post(path,{extension:"1002"})).status).toBe(409);
    const discarded=await issue();
    expect((await admin.post("/phone-app/pair-status",discarded)).body.pending).toBe(true);
    await admin.post("/phone-app/cancel",discarded);
    expect((await connect(discarded)).status).toBe(401);
    const ticket=await issue();
    const handset=client(h.app);
    expect((await handset.post("/phone-app/connect",ticket,headers)).body.extension).toBe("1001");
    expect((await admin.post("/phone-app/pair-status",ticket)).body.pending).toBe(false);
    expect((await connect(ticket)).status).toBe(401);
    expect((await handset.get(`/tenants/${acme}/agent/sip`,headers)).body.extension).toBe("1001");
    expect((await handset.get(users,headers)).status).toBe(401);
    expect((await handset.post(path,args,headers)).status).toBe(401);
    const stale=await issue();
    expect((await root.patch(users+"/"+who.body.id,{roles:["agent"]})).status).toBe(200);
    expect((await connect(stale)).status).toBe(401);
    const blocked=(await root.post(path,args)).body;
    await root.patch(users+"/"+uid,{disabled:true});
    try{
      expect((await root.post(path,args)).status).toBe(403);
      expect((await connect({code:blocked.code})).status).toBe(401);
    }finally{
      await root.patch(users+"/"+uid,{disabled:false});
      await alice.login("alice@acme.test","Phone-Passw0rd!");
    }
  });

  it("pairs a web phone once, limits it to the owner's line, and revokes it", async () => {
    const base = `/tenants/${acme}`;
    const phone = client(h.app);
    const headers = {"x-zen-phone":"1"};
    const pair = () => alice.post(base+"/me/phone-pair");
    const desktop=await alice.post("/phone-app/my-qr",{extension:"1002"});
    expect(desktop.body).toMatchObject({extension:"1001",seconds:300});
    expect((await alice.post("/phone-app/pair-status",{code:desktop.body.code})).body.pending).toBe(true);
    expect((await phone.post("/phone-app/my-qr")).status).toBe(401);
    await alice.post("/phone-app/cancel",{code:desktop.body.code});
    expect((await alice.post("/phone-app/pair-status",{code:desktop.body.code})).body.pending).toBe(false);
    const qr = await pair();
    expect(qr.status).toBe(200);
    expect(qr.body).toMatchObject({extension:"1001",seconds:300});
    expect((await phone.post("/phone-app/connect",{code:qr.body.code},headers)).status).toBe(200);
    expect((await client(h.app).post("/phone-app/connect",{code:qr.body.code},headers)).status).toBe(401);
    expect((await phone.get("/phone-app/session",headers)).body.extension).toBe("1001");
    expect((await phone.post("/phone-app/my-qr",{},headers)).status).toBe(401);
    expect((await phone.get(base+"/agent/sip",headers)).body.extension).toBe("1001");
    expect((await phone.get(base+"/me/calls",headers)).status).toBe(200);
    // The phone app parks and keeps calls too (503: no phone system in this test), but only with these methods.
    expect((await phone.get(base+"/agent/parked",headers)).status).toBe(503);
    expect((await phone.post(base+"/agent/park",{sip_call_id:"a"},headers)).status).toBe(503);
    expect((await phone.post(base+"/agent/phone-calls",{action:"back",sip_call_ids:["a"],at:1},headers)).status).toBe(503);
    expect((await phone.post(base+"/directory",{},headers)).status).not.toBe(200);
    expect((await phone.post(base+"/agent/dial",{to:"1002"},headers)).status).toBe(401);
    expect((await phone.get(base+"/directory",headers)).status).toBe(200);
    // Its owner's voicemail (no phone system in this test, so "unavailable" rather than "not signed in").
    const message=base+"/me/voicemail/0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0001";
    for(const r of [await phone.get(base+"/me/voicemail",headers),await phone.get(message+"/audio",headers),
      await phone.post(message,{action:"read"},headers),await phone.del(message,headers)]) expect(r.body.code).toBe("voicemail_unavailable");
    expect((await phone.get(`/tenants/${globex}/me/voicemail`,headers)).status).toBe(401);
    expect((await phone.get(base+"/agent/sip")).status).toBe(401);
    expect((await phone.get("/auth/me",headers)).status).toBe(401);
    expect((await phone.get(`/tenants/${globex}/directory`,headers)).status).toBe(401);
    expect((await phone.post(base+"/me/phone-pair",{},headers)).status).toBe(401);
    const uid=(await alice.get("/auth/me")).body.user.id;
    const devices=base+`/users/${uid}/mobile-devices`;
    const d=(await alice.get(devices)).body.devices[0];
    expect(d).toMatchObject({platform:"web",signed_in:true});
    const path="/phone-app/push";
    const sub={endpoint:"https://fcm.googleapis.com/fcm/send/example",
      keys:{p256dh:push.generateVAPIDKeys().publicKey,auth:randomBytes(16).toString("base64url")}};
    expect((await alice.get(path)).status).toBe(401);
    expect((await phone.post(path,{...sub,endpoint:"https://web.push.apple.com.example.org/test"},headers)).status).toBeGreaterThanOrEqual(400);
    expect((await phone.post(path,sub,headers)).body.enabled).toBe(true);
    expect((await alice.get(devices)).body.devices[0]).not.toHaveProperty("web_push");
    const send=vi.spyOn(push,"sendNotification").mockResolvedValue({statusCode:201,headers:{},body:""});
    try {
      const attempt=randomUUID();
      const publish=(tenantId:string,extension:string,ringing:boolean,id=attempt,source?:string)=>{
        const e=makeEvent({tenantId,domain:"phone",event:"offer",source:"service/pbx-control",
          data:{attempt:id,extension,ringing,seconds:30,...(source?{source}:{})}});
        h.bus.publishLocal(e.subject,e.envelope);
      };
      publish(globex,"1001",true);
      publish(acme,"1002",true);
      expect((await phone.get(path,headers)).body.offer).toBeNull();
      publish(acme,"1001",true);
      publish(acme,"1001",true);
      await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0]![1]).not.toContain(attempt);
      publish(acme,"1001",false,randomUUID());
      expect((await phone.get(path,headers)).body.offer.attempt).toBe(attempt);
      expect(JSON.parse(String(send.mock.calls[0]![1]))).toMatchObject({kind:"call",source:"direct"});
      // A queue call rings as well: the app shows the latest, and the first one again when that ends.
      const queue=randomUUID();
      publish(acme,"1001",true,queue,"queue");
      await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(2));
      expect(Object.keys(JSON.parse(String(send.mock.calls[1]![1]))).sort()).toEqual(["kind","source","until"]);
      expect(JSON.parse(String(send.mock.calls[1]![1])).source).toBe("queue");
      expect((await phone.get(path,headers)).body.offer).toMatchObject({attempt:queue,source:"queue"});
      publish(acme,"1001",false,queue);
      expect((await phone.get(path,headers)).body.offer.attempt).toBe(attempt);
      publish(acme,"1001",false);
      expect((await phone.get(path,headers)).body.offer).toBeNull();
      send.mockRejectedValueOnce({statusCode:410});
      expect((await phone.post(path+"/test",{},headers)).status).toBe(503);
      expect((await phone.get(path,headers)).body.enabled).toBe(false);
      expect((await phone.post(path,sub,headers)).body.enabled).toBe(true);
    } finally {send.mockRestore();}
    expect((await alice.post(devices+"/"+d.id+"/sign-out")).status).toBe(204);
    expect((await phone.get("/phone-app/session",headers)).status).toBe(401);
    expect((await phone.get(path,headers)).status).toBe(401);
    const after=await h.db.tenant(acme,c=>c.query("SELECT web_push FROM mobile_devices WHERE id=$1",[d.id]));
    expect(after.rows[0].web_push).toBeNull();
    const pending = (await pair()).body.code;
    await alice.post("/phone-app/cancel",{code:pending});
    expect((await phone.post("/phone-app/connect",{code:pending},headers)).status).toBe(401);
  });

  it("signs in with company + extension + web password, under the same rules as e-mail", async () => {
    // By tenant slug and by SIP domain (any case): the linked user of that tenant's extension.
    const bySlug = await token({ tenant: "acme", extension: "1001", password: "Phone-Passw0rd!" });
    expect(bySlug.statusCode).toBe(200);
    expect(JSON.parse(bySlug.body).user).toMatchObject({ email: "alice@acme.test", tenant_id: acme, extension: "1001" });
    const byDomain = await token({ tenant: "Globex.Test", extension: "1001", password: "Phone-Passw0rd!" });
    expect(JSON.parse(byDomain.body).user).toMatchObject({ email: "hank@globex.test", tenant_id: globex });

    // Wrong company, unknown extension, extension without a user, wrong password: one answer for all.
    const fails = await Promise.all([
      token({ tenant: "globex", extension: "1002", password: "Phone-Passw0rd!" }),
      token({ tenant: "acme", extension: "1003", password: "Phone-Passw0rd!" }),
      token({ tenant: "acme", extension: "1002", password: "wrong" }),
    ]);
    for (const f of fails) {
      expect(f.statusCode).toBe(401);
      expect(JSON.parse(f.body)).toMatchObject({ code: "invalid_credentials", detail: "The company, extension or password is not correct" });
    }
    // An e-mail with the wrong company is refused too (the account belongs to acme).
    expect((await token({ email: "alice@acme.test", tenant: "globex", password: "Phone-Passw0rd!" })).statusCode).toBe(401);
    // Field rules: extension needs a company, not both e-mail and extension.
    const v = await token({ extension: "1001", password: "x" });
    expect(v.statusCode).toBe(422);
    expect(JSON.parse(v.body).errors[0].field).toBe("tenant");
    expect((await token({ email: "alice@acme.test", extension: "1001", tenant: "acme", password: "x" })).statusCode).toBe(422);
    // Successful extension sign-ins are audited like e-mail ones.
    const log = await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'auth.login' AND tenant_id = $1", [globex]);
    expect(log.rows[0].n).toBeGreaterThan(0);
  });

  it("refuses a disabled user signing in by extension", async () => {
    const id = (await dbi.admin.query("SELECT id FROM web_users WHERE email = 'bob@acme.test'")).rows[0].id;
    expect((await root.patch(`/tenants/${acme}/users/${id}`, { disabled: true })).status).toBe(200);
    try {
      expect((await token({ tenant: "acme", extension: "1002", password: "Phone-Passw0rd!" })).statusCode).toBe(401);
    } finally {
      await root.patch(`/tenants/${acme}/users/${id}`, { disabled: false });
    }
  });

  it("omits hidden staff and shared phones before phonebook search and pagination", async () => {
    await dbi.admin.query(
      "INSERT INTO extension_settings (tenant_id,subscriber_id,hidden) VALUES ($1,$2,true),($1,$3,true) ON CONFLICT (subscriber_id) DO UPDATE SET hidden=true",
      [acme, ids.acme1002, ids.acme1003],
    );
    try {
      const path = `/tenants/${acme}/directory`;
      const d = await alice.get(path + "?limit=1");
      expect(d.body.items.map((x: any) => x.extension)).toEqual(["1001"]);
      expect(d.body.truncated).toBe(false);
      for (const q of ["1002", "bob", "lobby", "1003"]) {
        expect((await alice.get(path + "?q=" + q)).body.items).toEqual([]);
      }
    } finally {
      await dbi.admin.query("UPDATE extension_settings SET hidden=false WHERE tenant_id=$1", [acme]);
    }
  });

  it("lists the tenant's directory to its members only, without e-mail addresses", async () => {
    const r = await alice.get(`/tenants/${acme}/directory`);
    expect(r.status).toBe(200);
    const uid = async (email: string) => (await dbi.admin.query("SELECT id::text FROM web_users WHERE email = $1", [email])).rows[0].id as string;
    expect(r.body.items).toEqual([
      { extension: "1001", name: "Alice Agent", label: "Alice desk", is_me: true, user_id: await uid("alice@acme.test") },
      { extension: "1002", name: "Bob Builder", label: "Bob", is_me: false, user_id: await uid("bob@acme.test") },
      { extension: "1003", name: "Lobby phone", label: null, is_me: false, user_id: null },
    ]);
    expect(JSON.stringify(r.body)).not.toContain("@");
    expect((await alice.get(`/tenants/${acme}/directory?q=bob`)).body.items.map((x: any) => x.extension)).toEqual(["1002"]);
    expect((await alice.get(`/tenants/${acme}/directory?q=100`)).body.items).toHaveLength(3);
    expect((await alice.get(`/tenants/${acme}/directory?q=%25`)).body.items).toHaveLength(3);
    // Another tenant's directory does not exist for this user; signed-out callers get nothing.
    expect((await alice.get(`/tenants/${globex}/directory`)).status).toBe(404);
    expect((await client(h.app).get(`/tenants/${acme}/directory`)).status).toBe(401);
  });

  it("says which colleagues have a phone signed in, from the phone system, hidden staff left out", async () => {
    const path = `/tenants/${acme}/agent/phones`;
    // No phone system connection: a clear "unavailable" state (the dialer then shows no online hint).
    expect((await alice.get(path)).body.code).toBe("phone_system_unavailable");
    const asked: string[] = [];
    let answer: Record<string, unknown> = { ok: true, extensions: ["1001", "1003", "1009", "../x", 7] };
    const bus = h.bus as any;
    const orig = bus.request;
    Object.defineProperty(bus, "hasNats", { get: () => true, configurable: true });
    bus.request = async (subject: string) => {
      asked.push(subject);
      return answer;
    };
    await dbi.admin.query(
      "INSERT INTO extension_settings (tenant_id,subscriber_id,hidden) VALUES ($1,$2,true) ON CONFLICT (subscriber_id) DO UPDATE SET hidden=true",
      [acme, ids.acme1003],
    );
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const r = await alice.get(path);
      expect(r.status).toBe(200);
      expect(r.headers["cache-control"]).toBe("no-store");
      // 1003 is hidden staff, 1009 is not an extension of this company, the rest is not an extension at all.
      expect(r.body.online).toEqual(["1001"]);
      expect(asked).toEqual([`zc.${acme}.pbx.cmd.registrations`]);
      // A room of open dialers asks the phone system once every few seconds.
      expect((await dev.get(path)).body.online).toEqual(["1001"]);
      expect(asked).toHaveLength(1);
      now += PHONES_TTL_MS + 1;
      answer = { ok: true, extensions: ["1002"] };
      expect((await alice.get(path)).body.online).toEqual(["1002"]);
      expect(asked).toHaveLength(2);
      now += PHONES_TTL_MS + 1;
      answer = { ok: false, code: "failed" };
      expect((await alice.get(path)).status).toBe(502);
      // No extensions given to the phone system yet: nobody can be signed in.
      now += PHONES_TTL_MS + 1;
      answer = { ok: false, code: "unknown_tenant" };
      expect((await alice.get(path)).body).toMatchObject({ online: [] });
      // Another company's phones are not this user's business; signed-out callers get nothing.
      expect((await alice.get(`/tenants/${globex}/agent/phones`)).status).toBe(404);
      expect((await client(h.app).get(path)).status).toBe(401);
      expect(asked.every((s) => s.startsWith(`zc.${acme}.`))).toBe(true);
    } finally {
      clock.mockRestore();
      bus.request = orig;
      delete bus.hasNats;
      await dbi.admin.query("UPDATE extension_settings SET hidden=false WHERE tenant_id=$1", [acme]);
    }
  });

  it("parks and keeps calls only for the caller's own extension, and says why not", async () => {
    const base = `/tenants/${acme}/agent`;
    expect((await alice.post(`${base}/park`, { sip_call_id: "abc@x" })).body.code).toBe("phone_system_unavailable");
    const asked: Array<{ subject: string; data: any }> = [];
    let answer: Record<string, unknown> = { ok: true, slot: "7001", code: "7001" };
    const bus = h.bus as any;
    const orig = bus.request;
    Object.defineProperty(bus, "hasNats", { get: () => true, configurable: true });
    bus.request = async (subject: string, env: any) => {
      asked.push({ subject, data: env.data });
      return answer;
    };
    try {
      const parked = await alice.post(`${base}/park`, { sip_call_id: "abc@x", peer: "1002", peer_name: "Bob", extension: "1002" });
      expect(parked).toMatchObject({ status: 200, body: { slot: "7001", code: "7001" } });
      // The extension comes from the session, never from the request.
      expect(asked.at(-1)).toEqual({ subject: `zc.${acme}.pbx.cmd.park`, data: { extension: "1001", sip_call_id: "abc@x", peer: "1002", peer_name: "Bob" } });
      expect((await alice.post(`${base}/phone-calls`, { action: "leaving", sip_call_ids: ["a", "b"], at: 5 })).status).toBe(204);
      expect(asked.at(-1)).toEqual({ subject: `zc.${acme}.pbx.cmd.phone_calls`, data: { extension: "1001", action: "leaving", sip_call_ids: ["a", "b"], at: 5 } });
      expect((await alice.post(`${base}/phone-calls`, { action: "leaving", sip_call_ids: [], at: 5 })).status).toBe(422);
      expect((await alice.post(`${base}/park`, { sip_call_id: "a b" })).status).toBe(422);

      answer = { ok: true, enabled: true, calls: [{ slot: "7001", code: "7001", number: "1002", name: "", parked_at: 1700000000, parked_by: "1001" }] };
      expect((await alice.get(`${base}/parked`)).body).toEqual({ enabled: true, items: [{ slot: "7001", code: "7001", number: "1002", name: null, parked_at: "2023-11-14T22:13:20.000Z", parked_by: "1001" }] });
      for (const [code, status, words] of [["park_off", 409, /turned off/], ["park_full", 409, /in use/], ["call_gone", 409, /ended/], ["odd", 502, /could not/]] as const) {
        answer = { ok: false, code };
        const r = await alice.post(`${base}/park`, { sip_call_id: "abc" });
        expect([r.status, r.body.code]).toEqual([status, code]);
        expect(r.body.detail).toMatch(words);
      }
      const n = asked.length;
      expect((await dev.post(`${base}/park`, { sip_call_id: "abc" })).status).toBe(403);
      expect((await alice.get(`/tenants/${globex}/agent/parked`)).status).toBe(404);
      expect((await client(h.app).get(`${base}/parked`)).status).toBe(401);
      expect(asked).toHaveLength(n);
    } finally {
      bus.request = orig;
      delete bus.hasNats;
    }
  });

  it("serves only the caller's own voicemail, from their own box, through pbx-control", async () => {
    // No phone system connection: a clear "unavailable" state.
    expect((await alice.get(`/tenants/${acme}/me/voicemail`)).body.code).toBe("voicemail_unavailable");
    // No extension: no mailbox.
    expect((await dev.get(`/tenants/${acme}/me/voicemail`)).body.code).toBe("no_extension");

    const dir = mkdtempSync(join(tmpdir(), "zc-vm-"));
    const box = join(dir, "default", "acme.test", "1001");
    mkdirSync(box, { recursive: true });
    mkdirSync(join(dir, "default", "acme.test", "1002"), { recursive: true });
    const wav = Buffer.concat([Buffer.from("RIFF0000WAVE"), Buffer.alloc(500, 3)]);
    const m1 = "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0001";
    const m2 = "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0002";
    const m3 = "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0003";
    writeFileSync(join(box, `msg_${m1}.wav`), wav);
    writeFileSync(join(dir, "default", "acme.test", "1002", `msg_${m2}.wav`), wav);
    const fileLink = linkFile(join(dir, "default", "acme.test", "1002", `msg_${m2}.wav`), join(box, `msg_${m3}.wav`));
    const listed = [
      { id: m1, folder: "inbox", created_at: "2026-12-05T10:00:00Z", read_at: null, caller_name: "Bob", caller_number: "1002", duration_seconds: 7, path: `default/acme.test/1001/msg_${m1}.wav` },
      // pbx-control would never list these for 1001; web-admin must still refuse to serve them.
      { id: m2, folder: "inbox", created_at: "2026-12-05T09:00:00Z", read_at: "2026-12-05T09:30:00Z", caller_name: null, caller_number: "1002", duration_seconds: 3, path: `default/acme.test/1002/msg_${m2}.wav` },
      { id: m3, folder: "inbox", created_at: "2026-12-05T08:00:00Z", read_at: null, caller_name: null, caller_number: "1003", duration_seconds: 3, path: `default/acme.test/1001/msg_${m3}.wav` },
    ];
    const asked: Array<{ subject: string; data: any }> = [];
    const bus = h.bus as any;
    const orig = { request: bus.request, has: Object.getOwnPropertyDescriptor(Object.getPrototypeOf(bus), "hasNats") };
    Object.defineProperty(bus, "hasNats", { get: () => true, configurable: true });
    bus.request = async (subject: string, env: any) => {
      asked.push({ subject, data: env.data });
      if (subject.endsWith(".vm_list")) return { ok: true, extension: env.data.extension, messages: listed };
      if (env.data.id === "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0009") return { ok: false, code: "not_found" };
      return { ok: true, id: env.data.id, action: env.data.action, new: 0, total: 1 };
    };
    h.cfg.voicemailDir = dir;
    await dbi.admin.query(`INSERT INTO voicemail_transcripts (tenant_id, message_id, extension, status, text, language) VALUES
      ($1, $3, '1001', 'done', 'أرجو الاتصال بي', 'ar'), ($1, $4, '1002', 'done', 'other box', 'en'), ($2, $5, '1001', 'done', 'other company', 'en')`,
      [acme, globex, m1, m2, m3]);
    try {
      const l = await alice.get(`/tenants/${acme}/me/voicemail`);
      expect(l.status).toBe(200);
      expect(l.headers["cache-control"]).toBe("no-store");
      expect(l.body).toMatchObject({ extension: "1001", new: 2, total: 3 });
      expect(l.body.items[0]).toEqual({ id: m1, folder: "inbox", created_at: "2026-12-05T10:00:00Z", read_at: null, caller_name: "Bob", caller_number: "1002", duration_seconds: 7, audio: true,
        transcript: { status: "done", text: "أرجو الاتصال بي", language: "ar" } });
      expect(l.body.items.slice(1).map((m: any) => m.transcript)).toEqual([null, null]);  // another box or company: not shown
      expect(JSON.stringify(l.body)).not.toContain("default/");
      // The extension and tenant come from the session, never from the request.
      expect(asked[0]).toEqual({ subject: `zc.${acme}.pbx.cmd.vm_list`, data: { extension: "1001" } });

      const audio = await alice.get(`/tenants/${acme}/me/voicemail/${m1}/audio`);
      expect(audio.status).toBe(200);
      expect(audio.headers["content-type"]).toBe("audio/wav");
      expect(Buffer.compare(audio.body, wav)).toBe(0);
      expect((await alice.get(`/tenants/${acme}/me/voicemail/${m1}/audio`, { range: "bytes=0-9" })).status).toBe(206);
      // Someone else's box, a symlink out of the box, an unknown id, a bad id.
      expect((await alice.get(`/tenants/${acme}/me/voicemail/${m2}/audio`)).body.code).toBe("audio_missing");
      if (fileLink) expect((await alice.get(`/tenants/${acme}/me/voicemail/${m3}/audio`)).body.code).toBe("audio_missing");
      expect((await alice.get(`/tenants/${acme}/me/voicemail/0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0009/audio`)).status).toBe(404);
      expect((await alice.get(`/tenants/${acme}/me/voicemail/..%2F..%2Fetc/audio`)).status).toBe(404);

      expect((await alice.post(`/tenants/${acme}/me/voicemail/${m1}`, { action: "read" })).status).toBe(200);
      expect(asked.at(-1)).toEqual({ subject: `zc.${acme}.pbx.cmd.vm_update`, data: { extension: "1001", id: m1, action: "read" } });
      expect((await alice.post(`/tenants/${acme}/me/voicemail/${m1}`, { action: "delete" })).status).toBe(422);
      expect((await alice.post(`/tenants/${acme}/me/voicemail/0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0009`, { action: "read" })).status).toBe(404);
      expect((await alice.del(`/tenants/${acme}/me/voicemail/${m1}`)).status).toBe(204);
      const log = await dbi.admin.query("SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'voicemail.%' ORDER BY id", [acme]);
      expect(log.rows.map((r: any) => r.action)).toEqual(["voicemail.played", "voicemail.deleted"]);
      // Another tenant: 404 before anything is asked of the phone system.
      const n = asked.length;
      expect((await alice.get(`/tenants/${globex}/me/voicemail`)).status).toBe(404);
      expect(asked.length).toBe(n);

      // A box that is itself a link to someone else's box (a junction on Windows) is refused too.
      const m4 = "0b0c9f60-5a59-4a4e-9a51-2c1f3f0b0004";
      rmSync(box, { recursive: true, force: true });
      linkDir(join(dir, "default", "acme.test", "1002"), box);
      listed.push({ id: m4, folder: "inbox", created_at: "2026-12-05T07:00:00Z", read_at: null, caller_name: null, caller_number: "1003", duration_seconds: 3, path: `default/acme.test/1001/msg_${m2}.wav` });
      expect((await alice.get(`/tenants/${acme}/me/voicemail/${m4}/audio`)).body.code).toBe("audio_missing");
    } finally {
      h.cfg.voicemailDir = null;
      bus.request = orig.request;
      delete bus.hasNats;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shows call-center controls only to agents the contact center knows, with their own queues", async () => {
    const seen: Array<{ method: string; url: string; sub: string; ext: unknown; body: string }> = [];
    const fake: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const claims = decodeJwt(String(req.headers.authorization).replace(/^Bearer /, ""));
        seen.push({ method: req.method!, url: req.url!, sub: String(claims.sub), ext: claims.ext, body });
        const json = (s: number, b: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
        if (req.url!.endsWith("/agents/me") && claims.ext === "1001") {
          return json(200, { agent_id: "a1", state: "wrap_up", reason: null, pending_state: null, since: "2026-12-05T10:00:00Z", enabled: true, extension: "1001", queue_ids: ["q1", "q3"], answered_today: 4 });
        }
        if (req.url!.endsWith("/agents/me")) return json(404, { code: "not_found" });
        if (req.url!.endsWith("/queues")) {
          return json(200, { items: [{ id: "q1", name: "sales", display_name: "Sales", number: "8001" }, { id: "q2", name: "vip", display_name: "VIP", number: "8002" }, { id: "q3", name: "chat", display_name: null, number: null }] });
        }
        if (req.url!.endsWith("/agents/me/state")) return json(200, { ok: true, pending: false, agent: { state: JSON.parse(body).state, pending_state: null } });
        json(404, {});
      });
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    process.env.ACD_URL = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    try {
      const p = await alice.get(`/tenants/${acme}/agent/profile`);
      expect(p.status).toBe(200);
      expect(p.body).toMatchObject({ eligible: true, agent: { state: "wrap_up", extension: "1001", answered_today: 4 }, queues_unavailable: false });
      expect(p.body.queues).toEqual([{ id: "q1", name: "sales", display_name: "Sales", number: "8001" }, { id: "q3", name: "chat", display_name: null, number: null }]);
      // agents/me as the user; the queue list as web-admin itself (agents may not list queues).
      expect(seen.find((s) => s.url.endsWith("/agents/me"))).toMatchObject({ sub: expect.stringMatching(/^[0-9a-f-]{36}$/), ext: "1001" });
      expect(seen.find((s) => s.url.endsWith("/queues"))?.sub).toBe("service:web-admin");

      // Finishing wrap-up = available; away needs a known reason.
      const st = await alice.put(`/tenants/${acme}/agent/state`, { state: "available" });
      expect(st.status).toBe(200);
      expect(st.body).toMatchObject({ ok: true, state: "available", pending: false });
      expect((await alice.put(`/tenants/${acme}/agent/state`, { state: "away", reason: "nap" })).status).toBe(422);

      // Not eligible: a developer (no call-center role, ACD not even asked) and an agent the ACD does not know.
      const n = seen.length;
      expect((await dev.get(`/tenants/${acme}/agent/profile`)).body).toEqual({ eligible: false, reason: "not_an_agent" });
      expect(seen.length).toBe(n);
      expect((await dev.put(`/tenants/${acme}/agent/state`, { state: "available" })).status).toBe(403);
      const bob = client(h.app);
      await bob.login("bob@acme.test", "Phone-Passw0rd!");
      expect((await bob.get(`/tenants/${acme}/agent/profile`)).body).toEqual({ eligible: false, reason: "not_an_agent" });
    } finally {
      delete process.env.ACD_URL;
      await new Promise((r) => fake.close(r));
    }
    // Contact center not installed: not eligible, nothing to show.
    expect((await alice.get(`/tenants/${acme}/agent/profile`)).body).toEqual({ eligible: false, reason: "no_contact_center" });
  });
});
