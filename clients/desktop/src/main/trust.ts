import { X509Certificate, createHash } from "node:crypto";

/**
 * Trust for the appliance's own certificate authority.
 *
 * Each ZenConnect appliance creates its own CA (deploy/compose/certs.sh) and signs its web
 * console and SIP certificates with it. Desktops don't have that CA, so the app keeps the CA the
 * user (or the administrator's policy file) approved and accepts server chains that lead to it.
 * When an appliance does not publish its CA, the user can pin the exact server certificate
 * instead; that pin has to be approved again when the certificate is re-issued.
 *
 * Pure Node crypto, no Electron, so it is unit-tested.
 */

export interface TrustStore {
  /** PEM certificates of approved CAs. */
  caPems: string[];
  /** SHA-256 fingerprints (hex, no colons, lower case) of approved server certificates. */
  pinnedSha256: string[];
}

const PEM_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** All PEM certificates in a text (a .crt/.pem file can hold several). */
export function splitPems(text: string): string[] {
  return (String(text ?? "").match(PEM_RE) ?? []).map((p) => p.replace(/\r/g, "").trim() + "\n");
}

export function derToPem(der: Buffer): string {
  const b64 = der.toString("base64").match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

export function sha256Hex(pem: string): string {
  return createHash("sha256").update(new X509Certificate(pem).raw).digest("hex");
}

/** "AB:CD:..." the way openssl and zenctl print it, so users can compare. */
export function formatFingerprint(hex: string): string {
  return hex.toUpperCase().match(/.{2}/g)!.join(":");
}

export function normalizeFingerprint(fp: string): string {
  return String(fp ?? "").replace(/[^0-9a-f]/gi, "").toLowerCase();
}

export interface CertSummary {
  subject: string;
  issuer: string;
  sha256: string;
  validFrom: string;
  validTo: string;
  isCa: boolean;
}

export function describeCert(pem: string): CertSummary {
  const c = new X509Certificate(pem);
  const cn = (dn: string) => /CN=([^\n,]+)/.exec(dn)?.[1] ?? dn.replace(/\n/g, ", ");
  return { subject: cn(c.subject), issuer: cn(c.issuer), sha256: formatFingerprint(sha256Hex(pem)), validFrom: c.validFrom, validTo: c.validTo, isCa: c.ca };
}

function inValidity(c: X509Certificate, now: Date): boolean {
  return new Date(c.validFrom) <= now && now <= new Date(c.validTo);
}

function issuedBy(child: X509Certificate, parent: X509Certificate): boolean {
  try {
    return child.checkIssued(parent) && child.verify(parent.publicKey);
  } catch {
    return false;
  }
}

/** Does the certificate name this host (DNS name or IP address)? */
export function matchesHost(leaf: X509Certificate, host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  if (/^[0-9.]+$/.test(h) || h.includes(":")) return leaf.checkIP(h) !== undefined;
  return leaf.checkHost(h) !== undefined;
}

export type TrustVerdict = { trusted: true; via: "ca" | "pin" } | { trusted: false; reason: string };

/**
 * Checks a server chain (leaf first, as presented) for `host` against the user's approved CAs
 * and pins. Intermediates in the chain may sit between the leaf and an approved CA.
 */
export function verifyChain(chainPems: string[], host: string, store: TrustStore, now = new Date()): TrustVerdict {
  if (!chainPems.length) return { trusted: false, reason: "no certificate" };
  let chain: X509Certificate[];
  try {
    chain = chainPems.map((p) => new X509Certificate(p));
  } catch {
    return { trusted: false, reason: "unreadable certificate" };
  }
  const leaf = chain[0]!;
  const pins = new Set(store.pinnedSha256.map(normalizeFingerprint));
  if (pins.has(sha256Hex(chainPems[0]!))) {
    // A pin is an exact certificate the user approved for this server; it still has to be in date.
    return inValidity(leaf, now) ? { trusted: true, via: "pin" } : { trusted: false, reason: "pinned certificate expired" };
  }
  if (!inValidity(leaf, now)) return { trusted: false, reason: "certificate expired or not yet valid" };
  if (!matchesHost(leaf, host)) return { trusted: false, reason: `certificate is not for ${host}` };

  const cas: X509Certificate[] = [];
  for (const p of store.caPems) {
    try {
      const c = new X509Certificate(p);
      if (c.ca && inValidity(c, now)) cas.push(c);
    } catch {
      /* skip unreadable */
    }
  }
  if (!cas.length) return { trusted: false, reason: "no approved certificate authority" };

  let cur = leaf;
  const rest = chain.slice(1);
  for (let depth = 0; depth < 6; depth++) {
    if (cas.some((ca) => ca.raw.equals(cur.raw) && depth > 0)) return { trusted: true, via: "ca" };
    if (cas.some((ca) => issuedBy(cur, ca))) return { trusted: true, via: "ca" };
    const next = rest.find((c) => c.ca && inValidity(c, now) && issuedBy(cur, c));
    if (!next) break;
    cur = next;
  }
  return { trusted: false, reason: "not signed by an approved certificate authority" };
}

/**
 * Picks the CA to offer the user: a CA certificate published by the server (e.g. /ca.crt) that
 * actually issued the presented chain, else the top CA in the chain. Null when the server shows
 * only its own certificate and publishes no CA.
 */
export function pickOfferedCa(chainPems: string[], publishedPems: string[], host: string, now = new Date()): string | null {
  for (const ca of [...publishedPems, ...chainPems.slice(1).reverse()]) {
    try {
      if (!new X509Certificate(ca).ca) continue;
    } catch {
      continue;
    }
    if (verifyChain(chainPems, host, { caPems: [ca], pinnedSha256: [] }, now).trusted) return ca;
  }
  return null;
}
