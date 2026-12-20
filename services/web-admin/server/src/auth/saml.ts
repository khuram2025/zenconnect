import { createPublicKey, X509Certificate } from "node:crypto";
import { SAML, ValidateInResponseTo, type CacheProvider, type Profile } from "@node-saml/node-saml";

// SAML 2.0 single sign-on for a company's identity provider (build plan P6-05, ADR 0035 s14, migration 118).
// ZenConnect is the service provider: it sends an AuthnRequest with the HTTP-Redirect binding and takes the answer
// with the HTTP-POST binding at /api/v1/auth/sso/saml/acs. An answer is accepted only when:
//   * the assertion is signed by the provider's stored certificate or public key (a response signature alone is
//     not enough; wrapping attacks are refused by node-saml's verified-assertion reading),
//   * its Issuer is the provider's entity ID and its Audience is ZenConnect's entity ID (client_id),
//   * it answers the AuthnRequest this sign-in sent (InResponseTo; unsolicited answers are refused), once,
//   * its time conditions hold (one minute of clock difference allowed).

export interface SamlProvider { id: string; issuer: string; client_id: string; saml_sso_url: string; saml_certificate: string; groups_claim: string }

export interface SamlPerson { subject: string; email: string | null; name: string; groups: string[] }

/** One request ID per sign-in: saved when the request is made, consumed once when its answer arrives. */
class OneRequest implements CacheProvider {
  saved: string | null = null;
  private readonly request: string | null;
  constructor(private expected: string | null = null) {
    this.request = expected;
  }
  async saveAsync(key: string, value: string) {
    this.saved = key;
    return { value, createdAt: Date.now() };
  }
  // The subject's InResponseTo is looked up after the response's was consumed: it must name the same request.
  async getAsync(key: string) {
    return this.request && key === this.request ? new Date().toISOString() : null;
  }
  async removeAsync(key: string | null) {
    if (key !== this.expected) return null;
    this.expected = null;
    return key;
  }
  async consumeAsync(key: string) {
    if (!this.expected || key !== this.expected) return null;
    this.expected = null;
    return key;
  }
}

function client(p: SamlProvider, acsUrl: string, cache: CacheProvider) {
  return new SAML({
    callbackUrl: acsUrl,
    entryPoint: p.saml_sso_url,
    issuer: p.client_id,
    audience: p.client_id,
    idpCert: p.saml_certificate,
    idpIssuer: p.issuer,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: 10 * 60 * 1000,
    cacheProvider: cache,
    acceptedClockSkewMs: 60_000,
    identifierFormat: null,
    disableRequestedAuthnContext: true,
  });
}

/** The address to send the browser to, and the request ID the answer must name. */
export async function samlStart(p: SamlProvider, acsUrl: string): Promise<{ url: string; requestId: string }> {
  const cache = new OneRequest();
  const url = await client(p, acsUrl, cache).getAuthorizeUrlAsync("", {});
  if (!cache.saved) throw new Error("no request id");
  return { url, requestId: cache.saved };
}

const EMAIL_CLAIMS = ["email", "mail", "emailaddress", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn"];
const NAME_CLAIMS = ["displayName", "displayname", "name", "http://schemas.microsoft.com/identity/claims/displayname",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name", "urn:oid:2.16.840.1.113730.3.1.241", "cn"];

const first = (v: unknown): string | null => {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === "string" && x.trim() ? x.trim() : null;
};
const looksLikeEmail = (s: string | null) => !!s && /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(s);

/** Reads the person from a checked assertion. */
export function personOf(profile: Profile, groupsClaim: string): SamlPerson {
  const attrs = (profile.attributes ?? {}) as Record<string, unknown>;
  let email = looksLikeEmail(profile.nameID) ? profile.nameID : null;
  for (const k of EMAIL_CLAIMS) {
    if (email) break;
    const v = first(attrs[k]);
    if (looksLikeEmail(v)) email = v;
  }
  let name = "";
  for (const k of NAME_CLAIMS) {
    const v = first(attrs[k]);
    if (v) { name = v.slice(0, 200); break; }
  }
  const g = attrs[groupsClaim];
  const groups = (Array.isArray(g) ? g : g === undefined ? [] : [g]).filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 500);
  return { subject: profile.nameID, email: email ? email.toLowerCase() : null, name, groups };
}

/** Checks the provider's answer (see the top of this file). Throws with the reason when it is refused. */
export async function samlFinish(p: SamlProvider, acsUrl: string, requestId: string, samlResponse: string): Promise<SamlPerson> {
  const { profile, loggedOut } = await client(p, acsUrl, new OneRequest(requestId)).validatePostResponseAsync({ SAMLResponse: samlResponse });
  if (loggedOut || !profile) throw new Error("not a sign-in answer");
  if (!profile.nameID) throw new Error("no NameID");
  if (profile.issuer !== p.issuer) throw new Error("wrong issuer");
  return personOf(profile, p.groups_claim);
}

/** ZenConnect's service-provider metadata for the company's identity provider. */
export function samlMetadata(p: SamlProvider, acsUrl: string): string {
  return client(p, acsUrl, new OneRequest()).generateServiceProviderMetadata(null);
}

/** Checks a pasted certificate or public key; returns when it stops being valid (null for a bare key). */
export function certificateInfo(pem: string): { kind: "certificate" | "public_key"; expires: string | null; subject: string | null } {
  if (pem.includes("BEGIN CERTIFICATE")) {
    const c = new X509Certificate(pem);
    return { kind: "certificate", expires: new Date(c.validTo).toISOString(), subject: c.subject.replace(/\n/g, ", ").slice(0, 200) };
  }
  createPublicKey(pem);
  return { kind: "public_key", expires: null, subject: null };
}
