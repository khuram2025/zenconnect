import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { phoneTail, subjectHash } from "../src/routes/privacy.js";

const suite = ADMIN_URL ? describe : describe.skip;
const TOOLS = resolve(import.meta.dirname, "../../../../tests/tools");

/** Runs one of the psql scripts in tests/tools with its :'var' values filled in (psql meta-commands dropped). */
function script(name: string, vars: Record<string, string>): string {
  return readFileSync(resolve(TOOLS, name), "utf8")
    .split("\n").filter((l) => !l.startsWith("\\")).join("\n")
    .replace(/:'([a-z]+)'/g, (_, k: string) => `'${vars[k]!.replace(/'/g, "''")}'`);
}

describe("phone matching", () => {
  it("matches the forms of one number and never extensions", () => {
    expect(phoneTail("+1 (555) 019-4321")).toBe("550194321");
    expect(phoneTail("0015550194321")).toBe("550194321");
    expect(phoneTail("1001")).toBeNull();
    const t = "8c4f0a52-31c4-4c8e-9a51-1d0d3e6b4a10";
    expect(subjectHash(t, ["+15550194321"], ["Pat@Example.test"], [])).toBe(subjectHash(t, ["(555) 019-4321"], ["pat@example.test"], []));
    expect(subjectHash(t, ["+15550194321"], [], [])).not.toBe(subjectHash("00000000-0000-4000-8000-000000000000", ["+15550194321"], [], []));
  });
});

/**
 * Customer data erasure (P6-06, migration 104): a synthetic customer spread over every store is erased by phone
 * number; a dry run changes nothing; afterwards a scan of every text and JSON column of the company finds the
 * number, email and name only in the do-not-call list; the same customer in another company is untouched;
 * recordings go through the recordings service, and one on legal hold is reported, not deleted.
 */
suite("Customer data erasure (P6-06)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let stub: Server;
  const deletes: { id: string; auth: string }[] = [];
  let acme = "";
  let globex = "";
  const PW = "Privacy-Passw0rd!";
  const V = { phone: "+15550194321", email: "pat.erase@example.test", name: "Pat Erase" };
  let admin: ReturnType<typeof client>;
  let sup: ReturnType<typeof client>;

  const scan = async (tid: string) => {
    const r = await dbi.admin.query(script("privacy_scan.sql", { tid, ...V }));
    const last = Array.isArray(r) ? r[r.length - 1] : r;
    return (last.rows as { hit: string }[]).map((x) => x.hit.replace(/ \d+( kept)?$/, "$1"));
  };

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    globex = (await root.post("/platform/tenants", { name: "Globex", slug: "globex", sip_domain: "globex.test" })).body.id;
    for (const [email, roles] of [["admin@acme.test", ["tenant_admin"]], ["sup@acme.test", ["supervisor"]]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email.split("@")[0], roles, password: PW })).status).toBe(201);
    }
    admin = client(h.app);
    expect((await admin.login("admin@acme.test", PW)).status).toBe(200);
    sup = client(h.app);
    expect((await sup.login("sup@acme.test", PW)).status).toBe(200);
    for (const [tid, tag] of [[acme, "a1"], [globex, "g1"]]) await dbi.admin.query(script("privacy_seed.sql", { tid: tid!, tag: tag!, ...V }));
    // A second recording of the customer's call, on legal hold.
    await dbi.admin.query(
      `INSERT INTO rec_recordings (tenant_id, call_id, path, status, direction, legal_hold)
       SELECT tenant_id, call_id, 'privacy-test/held.wav', 'ready', 'inbound', true FROM rec_recordings WHERE tenant_id = $1`, [acme]);
    stub = createServer((req, res) => {
      const m = /^\/api\/v1\/tenants\/([0-9a-f-]{36})\/recordings\/([0-9a-f-]{36})$/.exec(req.url ?? "");
      if (req.method !== "DELETE" || !m || m[1] !== acme) { res.writeHead(404).end(); return; }
      deletes.push({ id: m[2]!, auth: String(req.headers.authorization ?? "") });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: m[2], status: "deleted" }));
    });
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    process.env.RECORDINGS_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    delete process.env.RECORDINGS_URL;
    stub?.close();
    await h?.close();
    await dbi?.drop();
  });

  it("only company admins may erase, and a customer must be named", async () => {
    expect((await sup.post(`/tenants/${acme}/privacy/erase`, { phones: [V.phone] })).status).toBe(403);
    expect((await admin.post(`/tenants/${globex}/privacy/erase`, { phones: [V.phone] })).status).toBe(404);
    const r = await admin.post(`/tenants/${acme}/privacy/erase`, { phones: ["1001"] });
    expect(r.status).toBe(422);
  });

  it("a dry run counts everything and changes nothing", async () => {
    const before = await scan(acme);
    expect(before).toContain("insight_segments.text");
    const r = await admin.post(`/tenants/${acme}/privacy/erase`, { phones: ["(555) 019-4321"] });
    expect(r.status).toBe(200);
    expect(r.body.dry_run).toBe(true);
    expect(r.body.counts).toMatchObject({ customers: 2, chats: 1, transcripts: 1, call_records: 2, campaign_records: 1, recordings: 1, reminders: 2 });
    expect(r.body.recordings.filter((x: { legal_hold: boolean }) => x.legal_hold)).toHaveLength(1);
    expect(await scan(acme)).toEqual(before);
    expect(deletes).toHaveLength(0);
  });

  it("erasure leaves nothing but the do-not-call entry, and other companies are untouched", async () => {
    const other = await scan(globex);
    const r = await admin.post(`/tenants/${acme}/privacy/erase`, { phones: [V.phone], dry_run: false, reference: "Ticket 4411" });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("partial");                       // one recording is on legal hold
    expect(r.body.recordings.deleted).toBe(1);
    expect(r.body.recordings.on_legal_hold).toHaveLength(1);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.auth).toMatch(/^Bearer /);
    expect(r.body.kept).toMatchObject({ do_not_call: 1 });
    expect(await scan(acme)).toEqual(["dialer_dnc.phone_e164 kept"]);
    expect(await scan(globex)).toEqual(other);
    // Calls stay countable: the number keeps its country and area digits only.
    const calls = await dbi.admin.query(`SELECT caller_id_number, destination_number FROM cdrs WHERE tenant_id = $1 ORDER BY id`, [acme]);
    expect(calls.rows).toEqual([
      { caller_id_number: "5550******", destination_number: "8001" },
      { caller_id_number: "1001", destination_number: "0015550******" },
    ]);
    // A repeat finds nothing more.
    const again = await admin.post(`/tenants/${acme}/privacy/erase`, { phones: [V.phone] });
    expect(again.body.counts).toMatchObject({ customers: 0, transcripts: 0, call_records: 0 });
  });

  it("requests and the audit log carry a hash, never the identifiers", async () => {
    const r = await admin.get(`/tenants/${acme}/privacy/requests`);
    expect(r.status).toBe(200);
    expect(r.body.items.map((x: { kind: string }) => x.kind)).toEqual(["dry_run", "erase", "dry_run"]);
    expect(r.body.items[1].reference).toBe("Ticket 4411");
    const hash = subjectHash(acme, [V.phone], [], []);
    expect(r.body.items.every((x: { subject_hash: string }) => x.subject_hash === hash)).toBe(true);
    const logs = await dbi.admin.query(`SELECT action, detail::text AS d FROM audit_log WHERE tenant_id = $1 AND action LIKE 'privacy.%'`, [acme]);
    expect(logs.rows).toHaveLength(3);
    for (const l of logs.rows) expect(l.d).not.toMatch(/550194321|0194321|pat\.erase|Pat Erase/i);
    expect((await sup.get(`/tenants/${acme}/privacy/requests`)).status).toBe(403);
  });

  it("the function refuses to run without a company", async () => {
    await expect(h.db.platform((c) => c.query("SELECT privacy_erase_customer(ARRAY['+15550194321'], NULL, NULL)"))).rejects.toThrow(/app.tenant_id/);
  });
});
