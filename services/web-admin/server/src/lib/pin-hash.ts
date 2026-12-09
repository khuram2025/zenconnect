import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// Conference PINs (migration 056): stored as "scrypt$16384$8$1$<salt base64>$<key base64>" (16-byte salt,
// 32-byte key). pbx-control checks a PIN keyed on the phone against it (featurecodes.scrypt_ok); nothing
// can read a PIN back. Same parameters on both sides.
const N = 16384;
const R = 8;
const P = 1;
const KEY = 32;

function derive(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pin, salt, KEY, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(pin, salt);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function pinMatches(stored: string | null | undefined, pin: string): Promise<boolean> {
  const m = /^scrypt\$16384\$8\$1\$([A-Za-z0-9+/]{22}={0,2})\$([A-Za-z0-9+/]{43}=?)$/.exec(stored ?? "");
  if (!m) return false;
  const want = Buffer.from(m[2]!, "base64");
  const got = await derive(pin, Buffer.from(m[1]!, "base64"));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Why a PIN is too easy to guess, or null: one digit repeated, a straight run (123456, 987654), or the
 *  room number in it. */
export function weakPin(pin: string, room?: string): string | null {
  if (/^(\d)\1+$/.test(pin)) return "Use different digits, not one digit repeated";
  const d = [...pin].map(Number);
  const step = d[1]! - d[0]!;
  if ((step === 1 || step === -1) && d.every((x, i) => i === 0 || x - d[i - 1]! === step)) return "Use a PIN that is not a run of digits";
  if (room && pin.includes(room)) return "The PIN must not contain the room number";
  return null;
}
