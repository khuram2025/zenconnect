// A small SAML 2.0 identity provider for tests only (build plan P6-05, ADR 0035 s14). It answers an AuthnRequest
// (HTTP-Redirect binding) with a signed assertion posted back as a form (HTTP-POST binding), shaped like
// Microsoft Entra ID's: NameID is the person's subject, and the e-mail, display name and groups are attributes
// under Entra's claim names. There is no sign-in form: the "browser" names the person with ?user=<name> on the
// redirect. A person's `tamper` makes a bad answer on purpose so the tests can see it refused:
//   sig (a group is added after signing), aud (wrong audience), iss (wrong issuer), exp (expired),
//   unsigned (no signature), unsolicited (answers no request), other_request (answers another request),
//   response_only (only the outer response is signed), key (signed with a different key), denied (status
//   AuthnFailed, as when the person cancels).
// Signs with a key made at start; the public key (PEM) is what the company administrator pastes as the provider's
// certificate. Used by server/test/saml.test.ts (in process) and tests/phase6l_test.sh (in a throwaway container
// on the compose network, from the web-admin image, which has xml-crypto through @node-saml/node-saml):
//   MOCK_SAML_PORT=8000 MOCK_SAML_ENTITY=urn:zz:mock-idp MOCK_SAML_SP=urn:zz:zenconnect \
//   MOCK_SAML_USERS='{"pat": {"sub": "p-1", "email": "pat@x.test", "name": "Pat", "groups": ["g1"]}}' node mock-saml-idp.mjs
// GET /key returns the public key, GET /log the requests seen.
import { createServer } from "node:http";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { SignedXml } from "xml-crypto";

export const ENTRA_CLAIMS = {
  email: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  name: "http://schemas.microsoft.com/identity/claims/displayname",
  groups: "http://schemas.microsoft.com/ws/2008/06/identity/claims/groups",
};

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const id = () => `_${randomBytes(16).toString("hex")}`;
const ASSERTION = "//*[local-name(.)='Assertion']";
const RESPONSE = "/*[local-name(.)='Response']";
const C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";

function sign(xml, privateKey, xpath, after) {
  const sig = new SignedXml({ privateKey, signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", canonicalizationAlgorithm: C14N });
  sig.addReference({ xpath, transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", C14N], digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256" });
  sig.computeSignature(xml, { location: { reference: after, action: "after" } });
  return sig.getSignedXml();
}

export async function startMockSamlIdp({ port = 0, host = "127.0.0.1", entityId, spEntityId, users }) {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const other = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const log = [];
  let base = entityId;

  function answer(who, req) {
    const t = who.tamper;
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const notAfter = t === "exp" ? iso(now - 10 * 60_000) : iso(now + 5 * 60_000);
    const inResp = t === "unsolicited" ? "" : ` InResponseTo="${esc(t === "other_request" ? id() : req.id)}"`;
    const issuer = t === "iss" ? "urn:zz:someone-else" : base;
    const audience = t === "aud" ? "urn:zz:another-service" : spEntityId;
    const status = t === "denied"
      ? `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Responder"><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:AuthnFailed"/></samlp:StatusCode></samlp:Status>`
      : `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`;
    const attr = (name, values) => `<saml:Attribute Name="${esc(name)}">${values.map((v) => `<saml:AttributeValue>${esc(v)}</saml:AttributeValue>`).join("")}</saml:Attribute>`;
    const assertion = t === "denied" ? "" :
      `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id()}" Version="2.0" IssueInstant="${iso(now)}">` +
      `<saml:Issuer>${esc(issuer)}</saml:Issuer>` +
      `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${esc(who.sub)}</saml:NameID>` +
      `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${inResp} NotOnOrAfter="${notAfter}" Recipient="${esc(req.acs)}"/></saml:SubjectConfirmation></saml:Subject>` +
      `<saml:Conditions NotBefore="${iso(now - 60_000)}" NotOnOrAfter="${notAfter}"><saml:AudienceRestriction><saml:Audience>${esc(audience)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
      `<saml:AuthnStatement AuthnInstant="${iso(now)}" SessionIndex="${id()}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
      `<saml:AttributeStatement>${attr(ENTRA_CLAIMS.email, [who.email])}${attr(ENTRA_CLAIMS.name, [who.name])}${attr(ENTRA_CLAIMS.groups, who.groups ?? [])}</saml:AttributeStatement>` +
      `</saml:Assertion>`;
    let xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id()}" Version="2.0" IssueInstant="${iso(now)}" Destination="${esc(req.acs)}"${inResp}>` +
      `<saml:Issuer>${esc(issuer)}</saml:Issuer>${status}${assertion}</samlp:Response>`;
    const key = t === "key" ? other.privateKey : keys.privateKey;
    if (t === "response_only") xml = sign(xml, key, RESPONSE, `${RESPONSE}/*[local-name(.)='Issuer']`);
    else if (t !== "unsigned" && t !== "denied") xml = sign(xml, key, ASSERTION, `${ASSERTION}/*[local-name(.)='Issuer']`);
    if (t === "sig") xml = xml.replace(`<saml:AttributeValue>${esc(who.groups?.[0] ?? "")}</saml:AttributeValue>`, `<saml:AttributeValue>${esc(who.groups?.[0] ?? "")}</saml:AttributeValue><saml:AttributeValue>ZC Admins</saml:AttributeValue>`);
    return Buffer.from(xml).toString("base64");
  }

  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    log.push(`${req.method} ${u.pathname}`);
    const text = (status, body, type = "text/plain") => res.writeHead(status, { "content-type": type, "cache-control": "no-store" }).end(body);
    if (u.pathname === "/key") return text(200, keys.publicKey);
    if (u.pathname === "/log") return text(200, JSON.stringify(log), "application/json");
    if (u.pathname !== "/sso") return text(404, "not found");
    const raw = u.searchParams.get("SAMLRequest");
    if (!raw) return text(400, "no SAMLRequest");
    let xml;
    try {
      xml = inflateRawSync(Buffer.from(raw, "base64")).toString("utf8");
    } catch {
      return text(400, "SAMLRequest is not deflated base64");
    }
    const reqId = /\sID="([^"]+)"/.exec(xml)?.[1];
    const acs = /AssertionConsumerServiceURL="([^"]+)"/.exec(xml)?.[1];
    const spIssuer = /<(?:saml2?:)?Issuer[^>]*>([^<]+)</.exec(xml)?.[1];
    if (!reqId || !acs) return text(400, "AuthnRequest without ID or AssertionConsumerServiceURL");
    if (spIssuer !== spEntityId) return text(400, `unknown service provider ${spIssuer}`);
    const who = users[u.searchParams.get("user") ?? ""];
    if (!who) return text(400, "unknown user");
    const body = answer(who, { id: reqId, acs });
    const relay = u.searchParams.get("RelayState") ?? "";
    text(200, `<!doctype html><form method="post" action="${esc(acs)}"><input type="hidden" name="SAMLResponse" value="${body}"><input type="hidden" name="RelayState" value="${esc(relay)}"><noscript><button>Continue</button></noscript></form><script>document.forms[0].submit()</script>`, "text/html");
  });
  await new Promise((ok) => srv.listen(port, host, ok));
  const url = `http://${host}:${srv.address().port}`;
  base ??= url;
  return { url, entityId: base, ssoUrl: `${url}/sso`, publicKey: keys.publicKey, log, close: () => new Promise((ok) => srv.close(() => ok())) };
}

/** Reads the posted form out of the mock's answer page. */
export function formOf(html) {
  const val = (n) => new RegExp(`name="${n}" value="([^"]*)"`).exec(html)?.[1] ?? "";
  return { action: /action="([^"]+)"/.exec(html)?.[1] ?? "", SAMLResponse: val("SAMLResponse"), RelayState: val("RelayState").replace(/&amp;/g, "&") };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const idp = await startMockSamlIdp({
    port: Number(process.env.MOCK_SAML_PORT ?? 8000), host: "0.0.0.0", entityId: process.env.MOCK_SAML_ENTITY,
    spEntityId: process.env.MOCK_SAML_SP, users: JSON.parse(process.env.MOCK_SAML_USERS ?? "{}"),
  });
  console.log(`mock SAML IdP ${idp.entityId} listening on ${idp.url}`);
}
