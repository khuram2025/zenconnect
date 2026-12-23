import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";

/** Two made-up companies with people, queues and calls, and a stand-in for the queue service, for the public API and AI tool tests. */
export const PW = "Public-Reads-Passw0rd!";
export const CALLS = {
  answered: "11111111-1111-4111-8111-111111111111", missed: "22222222-2222-4222-8222-222222222222",
  outbound: "33333333-3333-4333-8333-333333333333", foreign: "44444444-4444-4444-8444-444444444444",
};

export async function seeded(opts: Parameters<typeof makeApp>[1] = {}) {
  const dbi = await freshDatabase();
  const h = await makeApp(dbi, opts);
  const creds = await bootstrapAdmin(h.db);
  const root = client(h.app);
  await root.login(creds.email, creds.password);
  const company = async (slug: string) => (await root.post("/platform/tenants", { name: slug, slug, sip_domain: `${slug}.test` })).body.id as string;
  const acme = await company("acme");
  const globex = await company("globex");
  const user = async (tid: string, email: string, display_name: string, roles: string[], extension?: string) => {
    const r = await root.post(`/tenants/${tid}/users`, { email, display_name, roles, password: PW });
    if (r.status !== 201) throw new Error(`user ${email}: ${JSON.stringify(r.body)}`);
    if (extension) {
      const s = (await q("INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name) SELECT id, $2, sip_domain, $3, $3, $4 FROM tenants WHERE id = $1 RETURNING id", [tid, extension, "0".repeat(32), display_name])).id;
      await q("UPDATE web_users SET sip_subscriber_id = $2 WHERE id = $1", [r.body.id, s]);
      return { id: r.body.id as string, sip: s as string };
    }
    return { id: r.body.id as string, sip: "" };
  };
  const q = async (sql: string, args: unknown[] = []) => (await dbi.admin.query(sql, args)).rows[0];
  await user(acme, "admin@acme.test", "Ada Admin", ["tenant_admin"]);
  await user(acme, "dev@acme.test", "Dev", ["developer"]);
  await user(globex, "admin@globex.test", "Gil Admin", ["tenant_admin"]);
  const lena = await user(acme, "lena@acme.test", "Lena Agent", ["agent"], "1001");
  await user(acme, "omar@acme.test", "Omar Agent", ["agent"], "1002");
  const hidden = await user(acme, "hidden@acme.test", "Hidden Person", ["agent"], "1003");
  await user(globex, "gus@globex.test", "Gus Agent", ["agent"], "1001");
  await q("INSERT INTO extension_settings (tenant_id, subscriber_id, hidden) VALUES ($1, $2, true) ON CONFLICT (subscriber_id) DO UPDATE SET hidden = true", [acme, hidden.sip]);
  const dep = (await q("INSERT INTO departments (tenant_id, name) VALUES ($1, 'Sales') RETURNING id", [acme])).id;
  await q("INSERT INTO department_members (department_id, user_id, tenant_id) VALUES ($1, $2, $3)", [dep, lena.id, acme]);
  const support = (await q("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'support', 'Support', '8001') RETURNING id", [acme])).id;
  await q("INSERT INTO acd_queues (tenant_id, name, display_name, number) VALUES ($1, 'sales', 'Sales line', '8002')", [acme]);

  const call = async (tid: string, id: string, minutesAgo: number, o: { from: string; to: string; direction: string; talk: number; ext?: string; queue?: string; name?: string }) => {
    const start = new Date(Date.now() - minutesAgo * 60_000);
    const answer = o.talk ? new Date(start.getTime() + 7_000) : null;
    const end = new Date(start.getTime() + (7 + o.talk) * 1000);
    await q(`INSERT INTO cdrs (tenant_id, call_uuid, caller_id_number, destination_number, context, start_stamp, answer_stamp, end_stamp, duration, billsec, hangup_cause)
             VALUES ($1, $2, $3, $4, 'default', $5, $6, $7, $8, $9, $10)`,
    [tid, id, o.from, o.to, start, answer, end, 7 + o.talk, o.talk, o.talk ? "NORMAL_CLEARING" : "ORIGINATOR_CANCEL"]);
    await q(`INSERT INTO rpt_calls (tenant_id, call_id, direction, caller_id_number, caller_id_name, destination_number, extensions, answered_by_extension, queue_id, started_at, answered_at, ended_at, billsec)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [tid, id, o.direction, o.from, o.name ?? null, o.to, o.ext ? [o.ext] : [], o.ext ?? null, o.queue ?? null, start, answer, end, o.talk]);
    if (o.queue) {
      await q(`INSERT INTO rpt_queue_legs (tenant_id, contact_id, call_id, queue_id, leg_started_at, contact_enqueued_at, answered_at, extension, ended_at, outcome)
               VALUES ($1, gen_random_uuid(), $2, $3, $4, $4, $5, $6, $7, $8)`, [tid, id, o.queue, start, answer, o.ext ?? null, end, o.talk ? "completed" : "abandoned"]);
    }
  };
  await call(acme, CALLS.answered, 60, { from: "+999555010001", to: "8001", direction: "inbound", talk: 90, ext: "1001", queue: support, name: "Sample Caller" });
  await call(acme, CALLS.missed, 50, { from: "+999555010002", to: "8001", direction: "inbound", talk: 0, queue: support });
  await call(acme, CALLS.outbound, 60 * 24 * 10, { from: "1002", to: "+999555010003", direction: "outbound", talk: 30 });
  await call(globex, CALLS.foreign, 30, { from: "+999555019999", to: "1001", direction: "inbound", talk: 10, ext: "1001" });

  const asked: string[] = [];
  const stub: Server = createServer((req, res) => {
    asked.push(req.url!);
    const at = new Date().toISOString();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tenant_id: acme, at, agents: [], contacts: [], queues: [{
      queue_id: support, name: "support", display_name: "Support", number: "8001", waiting: 3, longest_wait_seconds: 42,
      agents: { logged_in: 4, available: 1, reserved: 0, on_call: 2, wrap_up: 1, away: 0 },
      today: { offered: 20, answered: 17, abandoned: 3, short_abandoned: 0, overflowed: 0, answered_within_sla: 15 }, service_level_pct: 75.5, avg_wait_seconds: null, at,
    }] }));
  });
  await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
  process.env.ACD_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

  const signedIn = new Map<string, ReturnType<typeof client>>();
  const as = async (email: string) => {
    let c = signedIn.get(email);
    if (!c) { signedIn.set(email, (c = client(h.app))); const r = await c.login(email, PW); if (r.status !== 200) throw new Error(`sign-in ${email}: ${r.status}`); }
    return c;
  };
  const close = async () => { delete process.env.ACD_URL; stub.close(); await h.close(); await dbi.drop(); };
  return { dbi, h, q, acme, globex, as, asked, close };
}
export type Seeded = Awaited<ReturnType<typeof seeded>>;
