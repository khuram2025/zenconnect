// A small OpenID Connect identity provider for tests only (build plan P6-05, ADR 0035 section 6): discovery,
// JWKS, authorization code with PKCE (S256) and a client secret, RS256 ID tokens. There is no sign-in form: the
// "browser" names the person with login_hint, and each person's groups go into the "groups" claim. A person's
// `tamper` makes a bad token on purpose (aud, iss, nonce, sig, exp) so the tests can see it refused.
// Used by server/test/sso.test.ts (in process) and tests/phase6g_test.sh (in a throwaway container on the
// compose network, from the web-admin image, which has jose):
//   MOCK_IDP_PORT=8000 MOCK_IDP_ISSUER=http://zz-mock-idp:8000 MOCK_IDP_CLIENT_ID=zc MOCK_IDP_CLIENT_SECRET=... \
//   MOCK_IDP_USERS='{"pat": {"sub": "1", "email": "pat@x.test", "name": "Pat", "groups": ["g1"]}}' node mock-idp.mjs
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

export async function startMockIdp({ port = 0, host = "127.0.0.1", issuer, clientId, clientSecret, users }) {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "mock-1", alg: "RS256", use: "sig" };
  const codes = new Map();
  const log = [];
  let base = issuer;

  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    log.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks`,
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      });
    }
    if (u.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (u.pathname === "/authorize") {
      const q = u.searchParams;
      const who = users[q.get("login_hint") ?? ""];
      if (q.get("client_id") !== clientId || q.get("response_type") !== "code" || !q.get("redirect_uri")) return json(400, { error: "invalid_request" });
      if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return json(400, { error: "invalid_request", error_description: "PKCE S256 required" });
      if (!(q.get("scope") ?? "").split(" ").includes("openid")) return json(400, { error: "invalid_scope" });
      const back = new URL(q.get("redirect_uri"));
      if (!who) {
        back.searchParams.set("error", "access_denied");
      } else {
        const code = randomBytes(16).toString("base64url");
        codes.set(code, { who, nonce: q.get("nonce"), challenge: q.get("code_challenge"), redirect: q.get("redirect_uri"), at: Date.now() });
        back.searchParams.set("code", code);
      }
      back.searchParams.set("state", q.get("state") ?? "");
      return res.writeHead(302, { location: back.toString() }).end();
    }
    if (u.pathname === "/token" && req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      const f = new URLSearchParams(raw);
      let id = f.get("client_id");
      let secret = f.get("client_secret");
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "");
      if (basic) [id, secret] = Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent);
      if (id !== clientId || (clientSecret && secret !== clientSecret)) return json(401, { error: "invalid_client" });
      const c = codes.get(f.get("code") ?? "");
      codes.delete(f.get("code") ?? "");
      if (!c || f.get("grant_type") !== "authorization_code" || f.get("redirect_uri") !== c.redirect || Date.now() - c.at > 60_000) return json(400, { error: "invalid_grant" });
      const verifier = f.get("code_verifier") ?? "";
      if (createHash("sha256").update(verifier).digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" });
      const t = c.who.tamper;
      const now = Math.floor(Date.now() / 1000);
      const claims = { email: c.who.email, name: c.who.name, groups: c.who.groups ?? [], nonce: t === "nonce" ? "not-the-nonce" : c.nonce };
      if (c.who.email_verified !== undefined) claims.email_verified = c.who.email_verified;
      const idToken = await new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "mock-1" })
        .setIssuer(t === "iss" ? `${base}/other` : base)
        .setAudience(t === "aud" ? "someone-else" : clientId)
        .setSubject(c.who.sub)
        .setIssuedAt(t === "exp" ? now - 7200 : now)
        .setExpirationTime(t === "exp" ? now - 3600 : now + 300)
        .sign(t === "sig" ? other.privateKey : privateKey);
      return json(200, { access_token: randomBytes(16).toString("base64url"), token_type: "Bearer", expires_in: 300, id_token: idToken });
    }
    json(404, { error: "not_found" });
  });
  await new Promise((ok) => srv.listen(port, host, ok));
  const url = `http://${host}:${srv.address().port}`;
  base ??= url;
  return { url, issuer: base, log, close: () => new Promise((ok) => srv.close(() => ok())) };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const idp = await startMockIdp({
    port: Number(process.env.MOCK_IDP_PORT ?? 8000), host: "0.0.0.0", issuer: process.env.MOCK_IDP_ISSUER,
    clientId: process.env.MOCK_IDP_CLIENT_ID, clientSecret: process.env.MOCK_IDP_CLIENT_SECRET, users: JSON.parse(process.env.MOCK_IDP_USERS ?? "{}"),
  });
  console.log(`mock IdP ${idp.issuer} listening on ${idp.url}`);
}
