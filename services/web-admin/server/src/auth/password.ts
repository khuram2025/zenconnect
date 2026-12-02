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

/** Password rules shown in the UI: 12+ characters, not all one class. */
export function passwordProblem(p: string): string | null {
  if (p.length < 12) return "Use at least 12 characters";
  if (p.length > 256) return "Use at most 256 characters";
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  if (classes < 2) return "Mix letters with numbers or symbols";
  return null;
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
/** Random password without look-alike characters (I, l, 1, O, 0). */
export function generatePassword(len = 20): string {
  let s = "";
  for (let i = 0; i < len; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}
