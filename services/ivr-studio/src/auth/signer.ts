// Short-lived service tokens this service signs for itself (ADR 0025): one per
// call, 60 seconds, sub=service:<service>, with its own Ed25519 key from
// service-keys.sh. The AI gateway trusts the key only for that subject.

import { createPrivateKey, randomBytes, sign as edSign, type KeyObject } from "node:crypto";

// PKCS#8 wrapper for a raw 32-byte Ed25519 seed.
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

export const SERVICE_TOKEN_TTL_S = 60;

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export interface SignerOptions {
  seedHex: string;
  kid: string;
  service: string;
  audience: string;
  now?: () => number; // ms
}

export function serviceSigner(o: SignerOptions): (tenantId: string) => string {
  const seed = /^[0-9a-fA-F]{64}$/.test(o.seedHex.trim()) ? Buffer.from(o.seedHex.trim(), "hex") : undefined;
  if (!seed) throw new Error("signing key: want a hex Ed25519 seed (64 hex characters)");
  if (!o.kid || !o.service || !o.audience) throw new Error("signing key: kid, service and audience are required");
  const key: KeyObject = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
  const header = b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: o.kid }));
  return (tenantId: string) => {
    const iat = Math.floor((o.now ? o.now() : Date.now()) / 1000);
    const payload = b64url(
      JSON.stringify({
        iss: "zenconnect",
        sub: `service:${o.service}`,
        aud: o.audience,
        tid: tenantId,
        iat,
        exp: iat + SERVICE_TOKEN_TTL_S,
        jti: randomBytes(12).toString("hex"),
      }),
    );
    const input = `${header}.${payload}`;
    return `${input}.${b64url(edSign(null, Buffer.from(input), key))}`;
  };
}
