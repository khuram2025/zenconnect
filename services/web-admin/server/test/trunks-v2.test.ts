import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
import { trunkRuleErrors } from "../src/routes/trunks.js";
import { TRUNK_TEMPLATES } from "../src/lib/trunk-templates.js";

describe("trunk v2 rules (027)", () => {
  const base = { auth_mode: "ip", register: false, inbound_cidrs: ["203.0.113.0/24"], caller_id_mode: "passthrough" };
  it("SRTP required needs TLS; caps can't exceed the total; a proxy port needs a proxy", () => {
    expect(trunkRuleErrors({ ...base, srtp: "required", transport: "udp" }).map((e) => e.field)).toEqual(["srtp"]);
    expect(trunkRuleErrors({ ...base, srtp: "required", transport: "tls" })).toEqual([]);
    expect(trunkRuleErrors({ ...base, max_channels: 10, max_inbound: 12, max_outbound: 10 }).map((e) => e.field)).toEqual(["max_inbound"]);
    expect(trunkRuleErrors({ ...base, outbound_proxy_port: 5060 }).map((e) => e.field)).toEqual(["outbound_proxy"]);
  });
  it("templates have unique ids and only known values", () => {
    const ids = TRUNK_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of TRUNK_TEMPLATES) {
      expect(t.id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
      for (const c of t.defaults.codecs ?? []) expect(["PCMA", "PCMU", "G722", "OPUS"]).toContain(c);
      if (t.defaults.srtp === "required") expect(t.defaults.transport).toBe("tls");
      if (t.defaults.auth_mode === "ip") expect(t.defaults.register).toBe(false);
    }
  });
});

const suite = ADMIN_URL ? describe : describe.skip;

suite("trunk model v2, templates and overview (027)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let root: ReturnType<typeof client>;
  let acme = "";

  beforeAll(async () => {
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
  });
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
  });

  it("a new trunk gets today's defaults for every v2 field", async () => {
    const r = await root.post(`/tenants/${acme}/trunks`, { name: "Plain", host: "sip.carrier.example", username: "u1", caller_id_mode: "extension" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      kind: "carrier", template_id: null, auth_username: null, register_expiry_s: 300, tls_verify: true, srtp: "off",
      dtmf_mode: "rfc2833", t38: false, allow_refer: false, allow_replaces: true, send_diversion: true, identity_header: "pai",
      privacy: true, allow_inbound: true, allow_outbound: true, max_inbound: null, max_cps: null, inbound_e164: true,
    });
  });

  it("saves advanced SIP settings from a template, and checks them", async () => {
    const r = await root.post(`/tenants/${acme}/trunks`, {
      name: "Cisco link", kind: "pbx", template_id: "pbx-cisco", host: "10.1.1.5", transport: "tls", port: 5061, auth_mode: "ip",
      inbound_cidrs: ["10.1.1.5"], caller_id_mode: "passthrough", srtp: "required", dtmf_mode: "info", allow_refer: true,
      identity_header: "rpid", outbound_proxy: "proxy.example", outbound_proxy_port: 5070, max_channels: 30, max_inbound: 20,
      max_outbound: 10, max_cps: 5, max_call_s: 7200, public_address: "198.51.100.7", allow_inbound: false,
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ kind: "pbx", template_id: "pbx-cisco", srtp: "required", outbound_proxy_port: 5070, max_cps: 5, allow_inbound: false });
    const toUdp = await root.patch(`/tenants/${acme}/trunks/${r.body.id}`, { transport: "udp" });
    expect(toUdp.status).toBe(422);
    expect(toUdp.body.errors[0].field).toBe("srtp");
    const cap = await root.patch(`/tenants/${acme}/trunks/${r.body.id}`, { max_channels: 15 });
    expect(cap.body.errors.map((e: any) => e.field)).toEqual(["max_inbound"]);
    const tpl = await root.patch(`/tenants/${acme}/trunks/${r.body.id}`, { template_id: "nope" });
    expect(tpl.body.errors[0].field).toBe("template_id");
    const kind = await root.patch(`/tenants/${acme}/trunks/${r.body.id}`, { kind: "fax" });
    expect(kind.status).toBe(422);
    const ok = await root.patch(`/tenants/${acme}/trunks/${r.body.id}`, { max_inbound: null, max_channels: 15, kind: "sbc" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ max_inbound: null, max_channels: 15, kind: "sbc" });
  });

  it("lists templates and the phone-side limits", async () => {
    const r = await root.get(`/tenants/${acme}/trunk-templates`);
    expect(r.status).toBe(200);
    expect(r.body.items.find((t: any) => t.id === "teams-direct-routing")).toMatchObject({ kind: "teams", unavailable: expect.any(String) });
    expect(r.body.limits).toHaveProperty("t38");
  });

  it("overview: 24 hourly buckets, ASR and ACD from reporting's calls", async () => {
    const add = (dir: string, answered: boolean, billsec: number, cause: string | null) => dbi.admin.query(
      `INSERT INTO rpt_calls (tenant_id, call_id, direction, started_at, answered_at, billsec, hangup_cause)
       VALUES ($1, gen_random_uuid()::text, $2, now(), CASE WHEN $3 THEN now() END, $4, $5)`,
      [acme, dir, answered, billsec, cause],
    );
    await add("inbound", true, 60, "NORMAL_CLEARING");
    await add("inbound", true, 120, "NORMAL_CLEARING");
    await add("outbound", false, 0, "USER_BUSY");
    await add("internal", true, 30, "NORMAL_CLEARING");
    const r = await root.get(`/tenants/${acme}/lines/overview`);
    expect(r.status).toBe(200);
    expect(r.body.hours).toHaveLength(24);
    expect(r.body.hours.at(-1)).toMatchObject({ inbound: 2, outbound: 1, answered: 2 });
    expect(r.body.totals).toMatchObject({ attempted: 3, answered: 2, acd_sec: 90, asr: 66.7, inbound: 2, outbound: 1 });
    expect(r.body.failure_causes).toEqual([{ cause: "USER_BUSY", calls: 1 }]);
  });
});
