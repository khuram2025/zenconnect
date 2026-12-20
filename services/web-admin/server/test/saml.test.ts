import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL, bootstrapAdmin, client, freshDatabase, makeApp } from "./helpers.js";
// @ts-expect-error plain JS test tool
import { ENTRA_CLAIMS, formOf, startMockSamlIdp } from "../../scripts/mock-saml-idp.mjs";
import { personOf } from "../src/auth/saml.js";

const suite = ADMIN_URL ? describe : describe.skip;
const SP = "urn:zz:zenconnect";

describe("SAML attributes", () => {
  it("finds the e-mail, the name and the groups", () => {
    const groups = ENTRA_CLAIMS.groups as string;
    const p = (nameID: string, attributes: Record<string, unknown>) => personOf({ issuer: "i", nameID, nameIDFormat: "f", attributes }, groups);
    expect(p("Pat@Acme.Test", {})).toEqual({ subject: "Pat@Acme.Test", email: "pat@acme.test", name: "", groups: [] });
    expect(p("abc123", { [ENTRA_CLAIMS.email]: "Kim@Acme.Test", [ENTRA_CLAIMS.name]: "Kim", [groups]: ["g1", "g2"] }))
      .toEqual({ subject: "abc123", email: "kim@acme.test", name: "Kim", groups: ["g1", "g2"] });
    expect(p("abc123", { mail: ["not an address"], [groups]: "only-one" })).toMatchObject({ email: null, groups: ["only-one"] });
  });
});

/**
 * SAML 2.0 sign-in (P6-05, ADR 0035 s14, migration 118) against a mock identity provider shaped like Entra ID:
 * an administrator adds the provider with its sign-in address and signing key; ZenConnect's metadata names the
 * assertion consumer service; a person signs in and gets their groups' roles; an answer that is tampered with,
 * for another audience or issuer, expired, unsigned, signed only on the outside, signed by another key,
 * unsolicited, for another request, posted twice, or finished in another browser is refused.
 */
suite("SAML sign-in (P6-05)", () => {
  let dbi: Awaited<ReturnType<typeof freshDatabase>>;
  let h: Awaited<ReturnType<typeof makeApp>>;
  let idp: { url: string; entityId: string; ssoUrl: string; publicKey: string; close: () => Promise<void> };
  let acme = "";
  let pid = "";
  const PW = "Saml-Passw0rd!";
  const HOST = { host: "console.test" };
  const users: Record<string, { sub: string; email: string; name: string; groups: string[]; tamper?: string }> = {
    lead: { sub: "e-lead", email: "lead@acme.test", name: "Lena Lead", groups: ["ZC Supervisors"] },
    existing: { sub: "e-ex", email: "existing@acme.test", name: "Existing", groups: ["ZC Agents"] },
    nogroup: { sub: "e-ng", email: "ng@acme.test", name: "No Group", groups: ["Sales"] },
  };
  for (const t of ["sig", "aud", "iss", "exp", "unsigned", "unsolicited", "other_request", "response_only", "key", "denied"]) {
    users[t] = { sub: `e-${t}`, email: `${t.replace("_", "")}@acme.test`, name: t, groups: ["ZC Agents"], tamper: t };
  }

  type R = { statusCode: number; headers: Record<string, unknown>; body: string };
  /** A browser signing in as `user`: start, the provider's page, the posted answer, then the finishing page. */
  async function saml(user: string, opts: { cookie?: string; postTwice?: boolean } = {}) {
    const start = await h.app.inject({ method: "GET", url: `/api/v1/auth/sso/${pid}/start?next=/phone`, headers: HOST });
    const none = { start, acs: start as R, done: start as R, cookie: "", again: undefined as R | undefined };
    if (start.statusCode !== 302 || !String(start.headers.location).startsWith(idp.ssoUrl)) return none;
    const sc = String([start.headers["set-cookie"]].flat().find((c) => String(c).startsWith("zc_sso="))).split(";")[0]!;
    const page = await fetch(`${start.headers.location}&user=${user}`);
    expect(page.status).toBe(200);
    const form = formOf(await page.text());
    expect(form.action).toBe("http://console.test/api/v1/auth/sso/saml/acs");
    const post = () => h.app.inject({
      method: "POST", url: "/api/v1/auth/sso/saml/acs", headers: { ...HOST, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ SAMLResponse: form.SAMLResponse, RelayState: form.RelayState }).toString(),
    });
    const acs = await post();
    const again = opts.postTwice ? await post() : undefined;
    const to = /url=([^"]+)"/.exec(acs.body)?.[1];
    if (acs.statusCode !== 200 || !to) return { start, acs, done: acs, cookie: "", again };
    const done = await h.app.inject({ method: "GET", url: to, headers: { ...HOST, ...(opts.cookie === "" ? {} : { cookie: opts.cookie ?? sc }) } });
    const sess = [done.headers["set-cookie"]].flat().find((c) => String(c ?? "").startsWith("zc_session="));
    return { start, acs, done, cookie: sess ? String(sess).split(";")[0]! : "", again };
  }
  const me = async (cookie: string) => (await h.app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { cookie } })).json();
  const errorOf = (r: { statusCode: number; headers: Record<string, unknown> }) =>
    (r.statusCode === 302 ? new URL(String(r.headers.location), "http://x").searchParams.get("sso_error") : `status ${r.statusCode}`);

  beforeAll(async () => {
    idp = await startMockSamlIdp({ entityId: "urn:zz:mock-entra", spEntityId: SP, users });
    dbi = await freshDatabase();
    h = await makeApp(dbi);
    const creds = await bootstrapAdmin(h.db);
    const root = client(h.app);
    expect((await root.login(creds.email, creds.password)).status).toBe(200);
    acme = (await root.post("/platform/tenants", { name: "Acme", slug: "acme", sip_domain: "acme.test" })).body.id;
    for (const [email, roles] of [["admin@acme.test", ["tenant_admin"]], ["existing@acme.test", ["supervisor"]]] as const) {
      expect((await root.post(`/tenants/${acme}/users`, { email, display_name: email.split("@")[0], roles, password: PW })).status).toBe(201);
    }
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    await dbi?.drop();
    await idp?.close();
  });

  it("is set up by an administrator with the provider's address and signing key", async () => {
    const admin = client(h.app);
    await admin.login("admin@acme.test", PW);
    const body = {
      name: "Acme Entra ID (SAML)", protocol: "saml", issuer: idp.entityId, client_id: SP, saml_sso_url: idp.ssoUrl,
      saml_certificate: idp.publicKey, groups_claim: ENTRA_CLAIMS.groups,
      role_map: [{ group: "ZC Admins", roles: ["tenant_admin"] }, { group: "zc supervisors", roles: ["supervisor", "agent"] }, { group: "ZC Agents", roles: ["agent"] }],
      create_users: true, email_domains: ["acme.test"],
    };
    expect((await admin.post(`/tenants/${acme}/sso/providers`, { ...body, saml_certificate: undefined })).status).toBe(422);
    expect((await admin.post(`/tenants/${acme}/sso/providers`, { ...body, saml_certificate: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----" })).status).toBe(422);
    expect((await admin.post(`/tenants/${acme}/sso/providers`, { ...body, protocol: "oidc", client_secret: "x" })).status).toBe(422); // urn: issuer is SAML only
    const c = await admin.post(`/tenants/${acme}/sso/providers`, body);
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    pid = c.body.id;
    expect(c.body).toMatchObject({ protocol: "saml", issuer: "urn:zz:mock-entra", has_secret: false });
    expect(c.body.acs_url).toMatch(/^http:\/\/[^/]+\/api\/v1\/auth\/sso\/saml\/acs$/);
    expect(c.body.metadata_url).toMatch(new RegExp(`/api/v1/auth/sso/${pid}/metadata$`));
    const t = await admin.post(`/tenants/${acme}/sso/providers/${pid}/test`);
    expect(t.body).toMatchObject({ ok: true, protocol: "saml", certificate: "public_key", encrypted: false });
    const md = await h.app.inject({ method: "GET", url: `/api/v1/auth/sso/${pid}/metadata`, headers: HOST });
    expect(md.statusCode).toBe(200);
    expect(md.headers["content-type"]).toContain("samlmetadata+xml");
    expect(md.body).toContain(`entityID="${SP}"`);
    expect(md.body).toContain('Location="http://console.test/api/v1/auth/sso/saml/acs"');
    expect((await h.app.inject({ method: "GET", url: "/api/v1/auth/sso/providers?company=acme" })).json()).toEqual({ items: [{ id: pid, name: "Acme Entra ID (SAML)" }] });
    // Changing it keeps the protocol; a new address is checked as SAML.
    const u = await admin.put(`/tenants/${acme}/sso/providers/${pid}`, { ...body, protocol: "oidc", saml_sso_url: `${idp.ssoUrl}?x=1` });
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    expect(u.body).toMatchObject({ protocol: "saml", saml_sso_url: `${idp.ssoUrl}?x=1` });
    expect((await admin.put(`/tenants/${acme}/sso/providers/${pid}`, body)).status).toBe(200);
  });

  it("signs a person in with their groups' roles", async () => {
    const r = await saml("lead");
    const why = (await dbi.admin.query("SELECT detail FROM audit_log WHERE action = 'auth.sso_refused'")).rows;
    expect(r.acs.statusCode, JSON.stringify(why)).toBe(200);
    expect(r.done.statusCode).toBe(200);
    expect(r.done.body).toContain("url=/phone");
    expect((await me(r.cookie)).user).toMatchObject({ email: "lead@acme.test", display_name: "Lena Lead", roles: ["supervisor", "agent"], tenant_id: acme });
    const e = await saml("existing");
    expect((await me(e.cookie)).user).toMatchObject({ email: "existing@acme.test", roles: ["agent"] });
    // Again: found by the NameID, no new person.
    expect((await me((await saml("lead")).cookie)).user.email).toBe("lead@acme.test");
    expect((await dbi.admin.query("SELECT count(*)::int AS n FROM auth_sso_identities WHERE provider_id = $1", [pid])).rows[0].n).toBe(2);
    expect(errorOf((await saml("nogroup")).done)).toBe("refused_no_role");
  });

  it("refuses answers that are not exactly right", async () => {
    for (const t of ["sig", "aud", "iss", "exp", "unsigned", "unsolicited", "other_request", "response_only", "key"]) {
      expect(errorOf((await saml(t)).acs), t).toBe("failed");
    }
    expect(errorOf((await saml("denied")).acs)).toBe("denied");
    // The same answer posted twice: the second finds nothing.
    const twice = await saml("lead", { postTwice: true });
    expect(twice.acs.statusCode).toBe(200);
    expect(errorOf(twice.again!)).toBe("expired");
    // Finished in a browser that did not start it (no cookie, or someone else's): refused (login CSRF).
    expect(errorOf((await saml("lead", { cookie: "" })).done)).toBe("expired");
    expect(errorOf((await saml("lead", { cookie: "zc_sso=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })).done)).toBe("expired");
    // A made-up answer with no sign-in behind it.
    const forged = await h.app.inject({ method: "POST", url: "/api/v1/auth/sso/saml/acs", headers: { ...HOST, "content-type": "application/x-www-form-urlencoded" }, payload: "SAMLResponse=PHg%2B&RelayState=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    expect(errorOf(forged)).toBe("expired");
    const n = (await dbi.admin.query("SELECT count(*)::int AS n FROM web_users WHERE email LIKE ANY ($1)", [["sig@%", "aud@%", "unsigned@%", "key@%", "responseonly@%"]])).rows[0].n;
    expect(n).toBe(0);
    const refused = (await dbi.admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'auth.sso_refused' AND detail->>'outcome' = 'token_rejected'")).rows[0].n;
    expect(refused).toBe(10);
    // The other API stays protected by the CSRF header: only the assertion consumer service is open to a form post.
    const other = await h.app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { ...HOST, "content-type": "application/x-www-form-urlencoded" }, payload: "a=b" });
    expect(other.statusCode).toBe(403);
  });
});
