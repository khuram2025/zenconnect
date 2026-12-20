import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { AuditKeeper } from "../src/routes/audit.js";

const suite = ADMIN_URL ? describe : describe.skip;

/**
 * Audit log (build plan P3-05, migration 074, ADR 0027): rows are sealed into a hash chain per company;
 * the check finds a changed row, a removed row and removed newest rows; every finished AI action run
 * needs an audit row; search, CSV export, roles and company isolation.
 */
suite("Audit log chain and checks (P3-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let keeper: AuditKeeper;
  const t: Record<string, string> = {};
  const PW = "Audit-Passw0rd!";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    keeper = new AuditKeeper(h.db, h.bus, { info: () => {}, warn: () => {} }, { checkHour: 2 });
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    for (const slug of ["acme", "globex", "initech", "umbrella"]) {
      t[slug] = (await root.post("/platform/tenants", { name: slug, slug, sip_domain: `${slug}.test` })).body.id;
      for (const [email, roles] of [[`admin@${slug}.test`, ["tenant_admin"]], [`sup@${slug}.test`, ["supervisor"]], [`agent@${slug}.test`, ["agent"]]] as const) {
        expect((await root.post(`/tenants/${t[slug]}/users`, { email, display_name: email, roles, password: PW })).status).toBe(201);
      }
    }
  });
  afterAll(async () => {
    keeper?.stop();
    await h?.close();
    await dbi?.drop();
  });

  // One sign-in per person (sign-in is rate limited).
  const signedIn = new Map<string, ReturnType<typeof client>>();
  const as = async (email: string) => {
    if (signedIn.has(email)) return signedIn.get(email)!;
    const c = client(h.app);
    expect((await c.login(email, PW)).status).toBe(200);
    signedIn.set(email, c);
    return c;
  };
  const rows = async (tid: string) =>
    (await dbi.admin.query("SELECT id::text, seal_seq::int, action FROM audit_log WHERE tenant_id = $1 ORDER BY seal_seq NULLS LAST, id", [tid])).rows;

  it("seals every row into a chain per company and the check passes", async () => {
    expect(await keeper.seal()).toBeGreaterThan(0);
    const r = await rows(t.acme!);
    expect(r.length).toBeGreaterThanOrEqual(3);
    expect(r.map((x) => x.seal_seq)).toEqual(r.map((_, i) => i + 1));
    const admin = await as("admin@acme.test");
    const res = await admin.post(`/tenants/${t.acme}/audit/integrity/check`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Number(res.body.checked)).toBeGreaterThanOrEqual(3);
    expect(res.body.head_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.events.some((e) => e.subject === `zc.${t.acme}.audit.check.passed`)).toBe(true);
    // The check itself is an audit row (sealed on the next pass) and shows as the last check.
    const integ = await admin.get(`/tenants/${t.acme}/audit/integrity`);
    expect(integ.body.last_check.id).toBe(res.body.id);
    expect(integ.body.head.hash).toBe(res.body.head_hash);
    const list = await admin.get(`/tenants/${t.acme}/audit?category=audit`);
    expect(list.body.items[0].action).toBe("audit.check.passed");
  });

  it("finds a row changed behind the app's back", async () => {
    await keeper.seal();
    const r = await rows(t.acme!);
    const victim = r[1]!;
    // The app itself cannot change or remove audit rows.
    await expect(h.db.tenant(t.acme!, (c) => c.query("UPDATE audit_log SET action = 'x' WHERE id = $1", [victim.id]))).rejects.toThrow(/permission denied/);
    await expect(h.db.tenant(t.acme!, (c) => c.query("DELETE FROM audit_log WHERE id = $1", [victim.id]))).rejects.toThrow(/permission denied/);
    // A database superuser can; the chain shows it.
    await dbi.admin.query(`UPDATE audit_log SET detail = detail || '{"note":"edited"}' WHERE id = $1`, [victim.id]);
    const admin = await as("admin@acme.test");
    const res = await admin.post(`/tenants/${t.acme}/audit/integrity/check`);
    expect(res.body.ok).toBe(false);
    expect(res.body.first_bad_id).toBe(victim.id);
    expect(res.body.problem).toMatch(/changed after it was written/);
    expect(h.events.some((e) => e.subject === `zc.${t.acme}.audit.check.failed`)).toBe(true);
    // Other companies' chains are unaffected.
    const g = await (await as("admin@globex.test")).post(`/tenants/${t.globex}/audit/integrity/check`);
    expect(g.body.ok).toBe(true);
  });

  it("finds a removed row and removed newest rows", async () => {
    await keeper.seal();
    const g = await rows(t.globex!);
    await dbi.admin.query("DELETE FROM audit_log WHERE id = $1", [g[1]!.id]);
    const gc = await (await as("admin@globex.test")).post(`/tenants/${t.globex}/audit/integrity/check`);
    expect(gc.body.ok).toBe(false);
    expect(gc.body.first_bad_id).toBe(g[2]!.id);
    expect(gc.body.problem).toMatch(/missing before this one/);

    const ia = await as("admin@initech.test");
    await keeper.seal();
    const i = await rows(t.initech!);
    const last = i[i.length - 1]!;
    await dbi.admin.query("DELETE FROM audit_log WHERE id = $1", [last.id]);
    const ic = await ia.post(`/tenants/${t.initech}/audit/integrity/check`);
    expect(ic.body.ok).toBe(false);
    expect(ic.body.problem).toMatch(/newest 1 entries are missing/);
  });

  it("finds an AI action run without an audit row", async () => {
    const tid = t.umbrella!;
    const ins = (key: string) => dbi.admin.query(
      `INSERT INTO integration_action_runs (tenant_id, tool, idempotency_key, args_sha256, status, created_at)
       VALUES ($1, 'book_appointment', $2, repeat('a', 64), 'succeeded', now() - interval '1 hour') RETURNING id::text`, [tid, key]);
    const covered = (await ins("k1")).rows[0].id;
    const orphan = (await ins("k2")).rows[0].id;
    await dbi.admin.query(
      `INSERT INTO audit_log (tenant_id, action, target, detail) VALUES ($1, 'ai.action.executed', 'action/book_appointment', $2)`,
      [tid, JSON.stringify({ run_id: covered, outcome: "executed", connector: "sandbox", record_id: "BK-1", approvals: ["supervisor"] })]);
    const admin = await as("admin@umbrella.test");
    let res = await admin.post(`/tenants/${tid}/audit/integrity/check`);
    expect(res.body.ok).toBe(false);
    expect(res.body.runs_checked).toBe("2");
    expect(res.body.runs_missing).toBe("1");
    expect(res.body.missing_run_ids).toEqual([orphan]);
    expect(res.body.problem).toMatch(/1 AI action runs have no audit entry/);
    await dbi.admin.query(
      `INSERT INTO audit_log (tenant_id, action, target, detail) VALUES ($1, 'ai.action.failed', 'action/book_appointment', $2)`,
      [tid, JSON.stringify({ run_id: orphan, outcome: "failed" })]);
    res = await admin.post(`/tenants/${tid}/audit/integrity/check`);
    expect(res.body.ok).toBe(true);
    expect(res.body.runs_missing).toBe("0");
  });

  it("nightly check covers every company and the platform chain", async () => {
    const out = await keeper.nightly();
    const by = new Map(out.map((r: any) => [r.tenant_id ?? "platform", r]));
    expect(by.get(t.acme)?.ok).toBe(false);
    expect(by.get(t.globex)?.ok).toBe(false);
    expect(by.get(t.initech)?.ok).toBe(false);
    expect(by.get(t.umbrella)?.ok).toBe(true);
    expect(by.get("platform")?.ok).toBe(true);
    expect(out.every((r: any) => r.kind === "nightly")).toBe(true);
    const integ = await (await as("admin@umbrella.test")).get(`/tenants/${t.umbrella}/audit/integrity`);
    expect(integ.body.last_nightly.kind).toBe("nightly");
    // The keeper runs the nightly check once, in its hour.
    let calls = 0;
    const k = new AuditKeeper(h.db, h.bus, { info: () => {}, warn: () => {} }, { checkHour: 3, now: () => new Date(2027, 0, 5, 3, 10) });
    k.nightly = async () => { calls++; return []; };
    await k.tick();
    await k.tick();
    expect(calls).toBe(1);
  });

  it("searches, filters and exports what is on screen", async () => {
    const admin = await as("admin@umbrella.test");
    const tid = t.umbrella!;
    const ai = await admin.get(`/tenants/${tid}/audit?category=ai`);
    expect(ai.status).toBe(200);
    expect(ai.body.items.length).toBe(2);
    expect(ai.body.items.every((x: any) => x.action.startsWith("ai.action."))).toBe(true);
    const q = await admin.get(`/tenants/${tid}/audit?q=BK-1`);
    expect(q.body.items.map((x: any) => x.action)).toEqual(["ai.action.executed"]);
    const future = await admin.get(`/tenants/${tid}/audit?from=2999-01-01`);
    expect(future.body.items).toEqual([]);
    const today = new Date().toISOString().slice(0, 10);
    expect((await admin.get(`/tenants/${tid}/audit?to=${today}&category=ai`)).body.items.length).toBe(2);
    expect((await admin.get(`/tenants/${tid}/audit?category=nope`)).status).toBe(422);
    expect((await admin.get(`/tenants/${tid}/audit?from=yesterday`)).status).toBe(422);
    expect((await admin.get(`/tenants/${tid}/audit?actor=system&category=ai`)).body.items.length).toBe(2);

    await keeper.seal();
    const csv = await admin.get(`/tenants/${tid}/audit?format=csv&category=ai`);
    expect(csv.status).toBe(200);
    expect(String(csv.headers["content-type"])).toContain("text/csv");
    const text = String(csv.body).replace(/^﻿/, "");
    const lines = text.trim().split("\r\n");
    expect(lines[0]).toBe("id,time_utc,actor,actor_id,action,target,outcome,system,record,conversation,approvals,detail_json,chain_position,row_hash");
    expect(lines.length).toBe(3);
    expect(text).toContain("BK-1");
    expect(text).toMatch(/,[0-9a-f]{64}\r\n/);
    // The export is itself audited.
    const ex = await admin.get(`/tenants/${tid}/audit?q=audit.export`);
    expect(ex.body.items[0].action).toBe("audit.export");
  });

  it("a receipt kept outside exposes a chain rewritten from scratch", async () => {
    const admin = await as("admin@umbrella.test");
    const tid = t.umbrella!;
    await keeper.seal();
    const rc = await admin.get(`/tenants/${tid}/audit/integrity/receipt`);
    expect(rc.status).toBe(200);
    expect(rc.headers["content-disposition"]).toMatch(/audit-receipt-\d+\.json/);
    const receipt = rc.body as { format: string; company_id: string; seq: number; hash: string };
    expect(receipt).toMatchObject({ format: "zenconnect-audit-receipt/1", company_id: tid, company_name: "umbrella" });
    const check = (b: unknown) => admin.post(`/tenants/${tid}/audit/integrity/receipt-check`, b);
    expect((await check(receipt)).body).toMatchObject({ outcome: "matches", match: true, chain_ok: true, seq: receipt.seq });
    // Newer entries do not change an older receipt.
    await keeper.seal();
    expect((await check(receipt)).body.outcome).toBe("matches");
    // Wrong receipts are refused or reported.
    expect((await check({ ...receipt, hash: "x" })).status).toBe(422);
    expect((await check({ ...receipt, seq: 0 })).status).toBe(422);
    expect((await check({ ...receipt, format: "other/1" })).status).toBe(422);
    expect((await check({ ...receipt, company_id: t.acme })).body.title).toBe("Receipt of another company");
    expect((await check({ ...receipt, hash: "0".repeat(64) })).body.outcome).toBe("changed");
    expect((await check({ ...receipt, seq: 999999 })).body.outcome).toBe("not_reached");

    // A database superuser edits an old entry and recomputes every hash and the head: the chain check passes...
    const first = (await rows(tid))[0]!;
    await dbi.admin.query(`UPDATE audit_log SET detail = detail || '{"note":"rewritten"}' WHERE id = $1`, [first.id]);
    await dbi.admin.query(`DO $$ DECLARE r record; prev text := repeat('0', 64); h text; BEGIN
      FOR r IN SELECT * FROM audit_log WHERE tenant_id = '${tid}' AND seal_seq IS NOT NULL ORDER BY seal_seq LOOP
        h := audit_row_hash(prev, audit_row_canon(r.id, r.tenant_id, r.actor_user_id, r.action, r.target, r.detail, r.at));
        UPDATE audit_log SET prev_hash = prev, row_hash = h WHERE id = r.id; prev := h;
      END LOOP;
      UPDATE audit_chain_heads SET last_hash = prev WHERE tenant_id = '${tid}'; END $$`);
    expect((await admin.post(`/tenants/${tid}/audit/integrity/check`)).body.ok).toBe(true);
    // ...but the receipt from before no longer matches.
    const after = (await check(receipt)).body;
    expect(after).toMatchObject({ outcome: "changed", match: false, chain_ok: true });
    expect(after.hash_now).not.toBe(receipt.hash);
    const logged = (await dbi.admin.query("SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'audit.receipt_checked' ORDER BY id DESC LIMIT 1", [tid])).rows[0];
    expect(logged.detail).toMatchObject({ outcome: "changed", seq: receipt.seq });
    // Supervisors cannot read or check receipts.
    const sup = await as("sup@umbrella.test");
    expect((await sup.get(`/tenants/${tid}/audit/integrity/receipt`)).status).toBe(403);
    expect((await sup.post(`/tenants/${tid}/audit/integrity/receipt-check`, receipt)).status).toBe(403);
  });

  it("is for company administrators of their own company only", async () => {
    const sup = await as("sup@acme.test");
    expect((await sup.get(`/tenants/${t.acme}/audit`)).status).toBe(403);
    expect((await sup.post(`/tenants/${t.acme}/audit/integrity/check`)).status).toBe(403);
    const other = await as("admin@globex.test");
    expect((await other.get(`/tenants/${t.acme}/audit/integrity`)).status).toBe(404);
    expect((await other.get(`/tenants/${t.acme}/audit?format=csv`)).status).toBe(404);
    // RLS: a company sees only its own chain head and checks.
    const n = await h.db.tenant(t.globex!, async (c) => (await c.query("SELECT count(DISTINCT tenant_id)::int AS n FROM audit_checks")).rows[0].n);
    expect(n).toBe(1);
    // The verify function only ever checks the current company.
    await expect(h.db.platform((c) => c.query("SELECT * FROM audit_verify()"))).rejects.toThrow(/no tenant set/);
  });
});
