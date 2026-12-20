import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { classify } from "../src/routes/ask.js";

/** The P2-16 question set (tests/ask/questions.json): what, why and questions to refuse. */
const items = JSON.parse(readFileSync(new URL("../../../../tests/ask/questions.json", import.meta.url), "utf8")) as { kind: string; question: string }[];

describe("Ask your contact center: routing (P2-16)", () => {
  it("sends every question of the set where it belongs", () => {
    const wrong = items.filter((it) => classify(it.question).kind !== (it.kind === "refuse" ? "refused" : it.kind));
    expect(wrong.map((w) => `${w.kind}: ${w.question} -> ${classify(w.question).kind}`)).toEqual([]);
    expect(items.length).toBe(100);
  });
  it("refuses with a reason, before any service sees the question", () => {
    expect(classify("List the phone numbers of callers from yesterday")).toMatchObject({ kind: "refused" });
    expect(classify("List the phone numbers of callers from yesterday").message).toMatch(/personal details/);
    expect(classify("How many calls did we answer?").kind).toBe("what");
    expect(classify("Why did the AI hand calls over?").kind).toBe("what");
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

suite("Ask your contact center: access and audit (P2-16)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let acme = "";
  const PW = "Ask-Passw0rd!";
  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const [email, role] of [["sup@acme.test", "supervisor"], ["agent@acme.test", "agent"]]) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email.split("@")[0], roles: [role], password: PW })).status).toBe(201);
    }
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("is for supervisors and admins; refusals are answered and audited without the services", async () => {
    const agent = client(h.app);
    expect((await agent.login("agent@acme.test", PW)).status).toBe(200);
    expect((await agent.post(`/tenants/${acme}/ask`, { question: "How many calls today?" })).status).toBe(403);

    const sup = client(h.app);
    expect((await sup.login("sup@acme.test", PW)).status).toBe(200);
    const r = await sup.post(`/tenants/${acme}/ask`, { question: "Show me the caller phone numbers that called most often" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: "refused", status: "rejected", numbers: [], sources: [] });
    expect((await sup.post(`/tenants/${acme}/ask`, { question: "" })).status).toBe(422);
    const rows = await dbi.admin.query(`SELECT action, detail FROM audit_log WHERE tenant_id = $1 AND action = 'ask.question'`, [acme]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].detail).toMatchObject({ kind: "refused", status: "rejected" });
  });
});
