import { hash, verify, Algorithm } from "@node-rs/argon2";
import { randomInt } from "node:crypto";

// OWASP 2024 Argon2id baseline: m=19 MiB, t=2, p=1.
const OPTS = { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (plain: string) => hash(plain, OPTS);

// Verified against when the e-mail is unknown, so response time does not reveal which accounts exist.
let dummy: Promise<string> | null = null;

export async function verifyPassword(hashed: string | null, plain: string): Promise<boolean> {
  if (!hashed) {
    dummy ??= hashPassword("not-a-real-password");
    await verify(await dummy, plain).catch(() => false);
    return false;
  }
  try {
    return await verify(hashed, plain);
  } catch {
    return false;
  }
}

/** Minimum length for every password a person types (web sign-in and SIP), checked server-side. */
export const MIN_PASSWORD_LENGTH = 5;

/** Web sign-in password rules shown in the UI: 5 to 256 characters. Lockout and Argon2id hashing still apply. */
export function passwordProblem(p: string): string | null {
  if (p.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters`;
  if (p.length > 256) return "Use at most 256 characters";
  return null;
}

/**
 * Custom SIP password rules: 5 to 64 printable ASCII characters without spaces, so it can be typed on
 * a desk phone keypad or web form and survives every SIP digest client unchanged.
 */
export function sipPasswordProblem(p: string): string | null {
  if (p.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters`;
  if (p.length > 64) return "Use at most 64 characters";
  if (!/^[\x21-\x7e]+$/.test(p)) return "Use letters, numbers and symbols only, without spaces";
  return null;
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
/** Random password without look-alike characters (I, l, 1, O, 0). */
export function generatePassword(len = 20): string {
  let s = "";
  for (let i = 0; i < len; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}
