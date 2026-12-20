// A minimal browser for tests/phase6l_test.sh: follows one SAML 2.0 sign-in by hand (start -> identity provider
// -> the posted answer at the assertion consumer service -> finish) keeping the cookies, then asks /auth/me with
// the session it got. Runs inside the mock provider's container on the compose network. The answer's form
// address is replaced by the console's own origin (what the appliance's reverse proxy does for a real browser).
//   node saml_browser.mjs <console origin> <provider id> <user> [--no-cookie | --twice]
// Prints one JSON line: {start, acs, again, finish, sso_error, signed_in, email, roles}.
const [origin, pid, user, flag] = process.argv.slice(2);
const cookieOf = (res, name) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`)) ?? "";
const errorOf = (res) => {
  const loc = res.headers.get("location");
  return loc ? new URL(loc, origin).searchParams.get("sso_error") : null;
};
const out = {};
const start = await fetch(`${origin}/api/v1/auth/sso/${pid}/start?next=%2Fphone`, { redirect: "manual" });
out.start = start.status;
const sso = cookieOf(start, "zc_sso");
const toIdp = start.headers.get("location") ?? "";
if (start.status === 302 && !toIdp.startsWith("/login")) {
  const page = await (await fetch(`${toIdp}&user=${encodeURIComponent(user)}`)).text();
  const val = (n) => new RegExp(`name="${n}" value="([^"]*)"`).exec(page)?.[1] ?? "";
  const action = new URL(/action="([^"]+)"/.exec(page)?.[1] ?? "/", origin);
  const body = new URLSearchParams({ SAMLResponse: val("SAMLResponse"), RelayState: val("RelayState").replace(/&amp;/g, "&") }).toString();
  const post = () => fetch(`${origin}${action.pathname}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  const acs = await post();
  out.acs = acs.status;
  if (flag === "--twice") {
    const again = await post();
    out.again = again.status;
    out.again_error = errorOf(again);
  }
  out.sso_error = errorOf(acs);
  const to = /url=([^"]+)"/.exec(acs.status === 200 ? await acs.text() : "")?.[1];
  if (to) {
    const fin = await fetch(`${origin}${to}`, { redirect: "manual", headers: flag === "--no-cookie" ? {} : { cookie: sso } });
    out.finish = fin.status;
    out.sso_error = errorOf(fin);
    const session = cookieOf(fin, "zc_session");
    if (session) {
      const me = await fetch(`${origin}/api/v1/auth/me`, { headers: { cookie: session } });
      const m = await me.json();
      out.signed_in = me.status === 200;
      out.email = m.user?.email;
      out.roles = m.user?.roles;
      await fetch(`${origin}/api/v1/auth/logout`, { method: "POST", headers: { cookie: session, "x-requested-with": "zenconnect" } });
    }
  }
} else {
  out.sso_error = new URL(toIdp || "/", origin).searchParams.get("sso_error");
}
console.log(JSON.stringify(out));
