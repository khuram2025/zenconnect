// Time-based one-time codes (RFC 6238 over RFC 4226 HOTP) for the second sign-in step (build plan P6-05, ADR 0035).
// HMAC-SHA1, 6 digits, 30-second steps: what every authenticator app (Microsoft, Google, 1Password, ...) uses
// with an otpauth:// link. Node's crypto only; no outside service is called.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const STEP_SECONDS = 30;
export const DIGITS = 6;

export function base32Encode(b: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of b) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32 (any case, spaces and '=' ignored); null when a character is not base32. */
export function base32Decode(s: string): Buffer | null {
  const clean = s.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP value for one counter, as a zero-padded string. */
export function hotp(key: Buffer, counter: number, digits = DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algorithm, key).update(msg).digest();
  const off = h[h.length - 1]! & 0x0f;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const stepAt = (ms: number) => Math.floor(ms / 1000 / STEP_SECONDS);

/**
 * Checks a 6-digit code against the steps around `nowMs` (one step either way, for clocks that drift and for
 * slow typing). Returns the matching step, newest first, or null. The caller must still refuse a step that was
 * already used (auth_mfa_take_step) so a code cannot be replayed.
 */
export function verifyTotp(secretB32: string, code: string, nowMs = Date.now(), window = 1): number | null {
  const key = base32Decode(secretB32);
  const c = code.replace(/\s/g, "");
  if (!key || key.length < 10 || !/^\d{6}$/.test(c)) return null;
  const now = stepAt(nowMs);
  for (let d = window; d >= -window; d--) {
    const want = Buffer.from(hotp(key, now + d));
    if (timingSafeEqual(want, Buffer.from(c))) return now + d;
  }
  return null;
}

/** A new 160-bit secret (RFC 4226's recommended length), base32. */
export const newSecret = () => base32Encode(randomBytes(20));

/** The link an authenticator app reads (as text or as a QR code made from it). */
export function otpauthUri(issuer: string, account: string, secretB32: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const q = new URLSearchParams({ secret: secretB32, issuer, algorithm: "SHA1", digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${q.toString()}`;
}

// Recovery codes: ten one-time codes like "k7pq2-mx4tz", stored only as sha256 hashes.
const RC = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o, 1/l/i
export function newRecoveryCodes(n = 10): string[] {
  const one = () => Array.from({ length: 10 }, () => RC[randomInt(RC.length)]).join("");
  return Array.from({ length: n }, () => {
    const s = one();
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}
export const normaliseRecoveryCode = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
export const recoveryHash = (s: string) => createHash("sha256").update(normaliseRecoveryCode(s)).digest("hex");

/**
 * Optional encryption of stored secrets (MFA_ENCRYPTION_KEY: 32 bytes as base64 or 64 hex characters).
 * Without the key the secret is stored as base32 inside a table only the auth functions can read.
 */
export function parseKey(v: string | undefined): Buffer | null {
  if (!v) return null;
  const k = /^[0-9a-f]{64}$/i.test(v) ? Buffer.from(v, "hex") : Buffer.from(v, "base64");
  if (k.length !== 32) throw new Error("MFA_ENCRYPTION_KEY must be 32 bytes (base64 or 64 hex characters)");
  return k;
}

export function sealSecret(secretB32: string, key: Buffer | null): string {
  if (!key) return secretB32;
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(secretB32, "utf8"), c.final()]);
  return `enc1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url")}`;
}

/** The base32 secret back from storage; throws when it is encrypted and the key is missing or wrong. */
export function openSecret(stored: string, key: Buffer | null): string {
  if (!stored.startsWith("enc1:")) return stored;
  if (!key) throw new Error("two-step secret is encrypted but MFA_ENCRYPTION_KEY is not set");
  const raw = Buffer.from(stored.slice(5), "base64url");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}
