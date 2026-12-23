import { SignJWT, exportJWK, generateKeyPair, importPKCS8, type JWK, type CryptoKey } from "jose";
import { createHash, createPublicKey, randomUUID } from "node:crypto";

/**
 * Issues short-lived Ed25519 JWTs for service-to-service calls made on behalf of a
 * signed-in user (ADR 0003 §5). The browser never receives these tokens.
 */
/** Services that accept tokens minted here (ADR 0003 §5, §7). */
export const AUDIENCES = ["web-admin", "ai-gateway", "ivr-studio", "acd", "device-provisioning", "integrations", "pbx", "channels", "conv-intel", "reporting", "dialer", "collab", "recordings", "voice-agent", "ops"] as const;
export type Audience = (typeof AUDIENCES)[number];

export class TokenIssuer {
  private constructor(private priv: CryptoKey, private jwk: JWK) {}

  static async create(pem: string | null): Promise<{ issuer: TokenIssuer; ephemeral: boolean }> {
    if (pem) {
      const priv = await importPKCS8(pem, "EdDSA", { extractable: true });
      const pub = createPublicKey(pem).export({ format: "jwk" }) as JWK;
      return { issuer: new TokenIssuer(priv, TokenIssuer.withKid(pub)), ephemeral: false };
    }
    const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    return { issuer: new TokenIssuer(privateKey, TokenIssuer.withKid(await exportJWK(publicKey))), ephemeral: true };
  }

  private static withKid(pub: JWK): JWK {
    const kid = createHash("sha256").update(String(pub.x)).digest("base64url").slice(0, 16);
    return { kty: pub.kty, crv: pub.crv, x: pub.x, kid, alg: "EdDSA", use: "sig" };
  }

  jwks() {
    return { keys: [this.jwk] };
  }

  /** `ext` is the user's own extension number, if any; services use it to refuse actions on other extensions. */
  /** `act` names the user a service token acts for (RFC 8693), e.g. reporting asking the AI gateway for a supervisor. */
  async mint(opts: { sub: string; aud: Audience; tid?: string | null; roles: string[]; ext?: string | null; act?: { sub: string }; queues?: string[]; ttlSeconds?: number }) {
    if (!AUDIENCES.includes(opts.aud)) throw new Error(`unknown audience ${opts.aud}`);
    const ttl = Math.min(opts.ttlSeconds ?? 300, 300);
    return new SignJWT({ roles: opts.roles, ...(opts.tid ? { tid: opts.tid } : {}), ...(opts.ext ? { ext: opts.ext } : {}), ...(opts.act ? { act: opts.act } : {}), ...(opts.queues ? { queues: opts.queues } : {}) })
      .setProtectedHeader({ alg: "EdDSA", kid: this.jwk.kid! })
      .setIssuer("zenconnect")
      .setSubject(opts.sub)
      .setAudience(opts.aud)
      .setIssuedAt()
      .setExpirationTime(`${ttl}s`)
      .setJti(randomUUID())
      .sign(this.priv);
  }
}
