// A minimal browser for tests/phase6g_test.sh: follows one single sign-on round trip by hand (start ->
// identity provider -> callback) keeping the cookies, then asks /auth/me with the session it got. Runs inside the
// mock provider's container on the compose network. The callback's origin is replaced by the console's own
// address (what the appliance's reverse proxy does for a real browser).
//   node sso_browser.mjs <console origin> <provider id> <login_hint> [--no-cookie]
// Prints one JSON line: {start, callback, sso_error, signed_in, email, roles}.
const [origin, pid, hint, flag] = process.argv.slice(2);
const cookieOf = (res, name) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`)) ?? "";
const out = {};
const start = await fetch(`${origin}/api/v1/auth/sso/${pid}/start?next=%2Fphone&login_hint=${encodeURIComponent(hint)}`, { redirect: "manual" });
out.start = start.status;
const sso = cookieOf(start, "zc_sso");
const toIdp = start.headers.get("location") ?? "";
if (start.status === 302 && !toIdp.startsWith("/login")) {
  const idp = await fetch(toIdp, { redirect: "manual" });
  const back = new URL(idp.headers.get("location") ?? "/", origin);
  const cb = await fetch(`${origin}${back.pathname}${back.search}`, { redirect: "manual", headers: flag === "--no-cookie" ? {} : { cookie: sso } });
  out.callback = cb.status;
  const loc = cb.headers.get("location");
  if (loc) out.sso_error = new URL(loc, origin).searchParams.get("sso_error");
  const session = cookieOf(cb, "zc_session");
  if (session) {
    const me = await fetch(`${origin}/api/v1/auth/me`, { headers: { cookie: session } });
    const m = await me.json();
    out.signed_in = me.status === 200;
    out.email = m.user?.email;
    out.roles = m.user?.roles;
    await fetch(`${origin}/api/v1/auth/logout`, { method: "POST", headers: { cookie: session, "x-requested-with": "zenconnect" } });
  }
} else {
  out.sso_error = new URL(toIdp || "/", origin).searchParams.get("sso_error");
}
console.log(JSON.stringify(out));
