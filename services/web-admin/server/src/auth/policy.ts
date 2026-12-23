import type { Db } from "../lib/db.js";
import { generatePassword, MIN_PASSWORD_LENGTH, passwordProblem, verifyPassword } from "./password.js";

/**
 * A company's password and session rules (migration 113, ADR 0035 s7). Platform admins and companies without a
 * row get DEFAULT_RULES, which are what the console did before the rules existed.
 */
export interface SignInRules {
  min_length: number;
  require_mix: boolean;
  block_common: boolean;
  history_count: number;
  lockout_attempts: number;
  lockout_minutes: number;
  idle_minutes: number | null;
  max_session_hours: number | null;
}

export const DEFAULT_RULES: SignInRules = {
  min_length: MIN_PASSWORD_LENGTH,
  require_mix: false,
  block_common: false,
  history_count: 0,
  lockout_attempts: 0,
  lockout_minutes: 15,
  idle_minutes: null,
  max_session_hours: null,
};

/** What a company starts with when it is created in the console. Companies from before this keep their own rules. */
export const NEW_COMPANY_RULES: SignInRules = { ...DEFAULT_RULES, min_length: 10, require_mix: true, block_common: true, lockout_attempts: 10 };

export async function startSignInRules(db: Db, tenantId: string): Promise<void> {
  const r = NEW_COMPANY_RULES;
  await db.tenant(tenantId, (c) => c.query(
    `INSERT INTO auth_sign_in_policy (tenant_id, min_length, require_mix, block_common, lockout_attempts, lockout_minutes)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id) DO NOTHING`,
    [tenantId, r.min_length, r.require_mix, r.block_common, r.lockout_attempts, r.lockout_minutes]));
}

export type PersonRules = SignInRules & {
  /** Seconds left on a lock after too many wrong passwords, or null. */
  locked_seconds: number | null;
  /** The number a new session starts under; raising it signs out every older session. */
  session_epoch: number;
};

/** The rules for one person, their lock and session number. Answers for an unknown id too (the defaults). */
export async function rulesFor(db: Db, userId: string | null): Promise<PersonRules> {
  const none = { ...DEFAULT_RULES, locked_seconds: null, session_epoch: 0 };
  if (!userId) return none;
  const r = await db.platform((c) => c.query("SELECT * FROM auth_sign_in_rules($1)", [userId]));
  return r.rows[0] ?? none;
}

/** Session fields from the person's rules: the number it starts under and the company's idle lifetime. */
export const sessionFields = (rules: PersonRules) => ({ epoch: rules.session_epoch, ...(rules.idle_minutes ? { ttl: rules.idle_minutes * 60 } : {}) });

/** The rules of a company (for admin screens and for people it creates). */
export async function companyRules(db: Db, tenantId: string): Promise<SignInRules> {
  const r = await db.tenant(tenantId, (c) => c.query("SELECT * FROM auth_sign_in_policy WHERE tenant_id = $1", [tenantId]));
  const x = r.rows[0];
  if (!x) return { ...DEFAULT_RULES };
  const { tenant_id: _t, updated_by: _b, updated_at: _a, ...rules } = x;
  return rules as SignInRules;
}

// Passwords that turn up first in every published list of leaked passwords, plus the obvious words for this
// product. Compared after lower-casing and dropping a trailing run of digits and symbols ("Password123!").
const COMMON = new Set(
  (
    "password passw0rd p@ssw0rd p@ssword pass passwd admin administrator root letmein welcome welcome1 qwerty " +
    "qwertyuiop asdfgh asdfghjkl zxcvbnm azerty abc abcd abcdef abcdefg abc123 iloveyou monkey dragon master " +
    "sunshine princess football baseball soccer hockey superman batman trustno1 shadow michael jennifer jordan " +
    "hunter ranger buster thomas robert charlie daniel andrew killer secret secret1 changeme default guest " +
    "test tester testing login access hello hello1 freedom whatever starwars computer internet samsung " +
    "summer winter spring autumn january february march april may june july august september october " +
    "november december monday friday office company support service user username zenconnect callcenter " +
    "contact agent supervisor pbx phone qazwsx 1qaz2wsx zaq12wsx q1w2e3r4 1q2w3e4r a1b2c3 aa bb"
  ).split(" "),
);
const SEQUENCES = ["0123456789", "9876543210", "abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm"];

/** Why a password is well known or guessable from who the person is, or null. */
function commonProblem(p: string, who: { email?: string | null; display_name?: string | null; company?: string | null }): string | null {
  const low = p.toLowerCase();
  const core = low.replace(/[^a-z]+$/, "").replace(/^[^a-z]+/, "");
  if (COMMON.has(low) || (core.length > 0 && COMMON.has(core))) return "This password is too common. Choose one that is harder to guess";
  if (/^(.)\1+$/.test(low)) return "This password is too easy to guess";
  if (low.length >= 4 && SEQUENCES.some((s) => s.includes(low))) return "This password is too easy to guess";
  const local = who.email ? (who.email.split("@")[0] ?? "") : "";
  const parts = [
    ...(local ? [local, ...local.split(/[._+-]/)] : []),
    ...(who.display_name ? who.display_name.split(/\s+/) : []),
    ...(who.company ? [who.company, ...who.company.split(/[\s-]+/)] : []),
  ]
    .map((x) => (x ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""))
    .filter((x) => x.length >= 4);
  if (parts.some((s) => low.includes(s))) return "Don't use your name, e-mail or the company's name in the password";
  return null;
}

const classes = (p: string) => [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;

/** Why a new password breaks the rules, or null. The reuse check (history) is separate: see reusedPassword. */
export function passwordProblemFor(
  p: string,
  rules: SignInRules,
  who: { email?: string | null; display_name?: string | null; company?: string | null } = {},
): string | null {
  const base = passwordProblem(p);
  if (base) return base;
  if (p.length < rules.min_length) return `Use at least ${rules.min_length} characters`;
  if (rules.require_mix && classes(p) < 3) return "Use at least three of: lower-case letters, capitals, digits and symbols";
  if (rules.block_common) return commonProblem(p, who);
  return null;
}

/** The rules in words, for forms that ask for a new password. */
export function describeRules(rules: SignInRules): string[] {
  const out = [`At least ${rules.min_length} characters`];
  if (rules.require_mix) out.push("Three of: lower-case letters, capitals, digits and symbols");
  if (rules.block_common) out.push("Not a common password, and not your name, e-mail or the company's name");
  if (rules.history_count > 0) out.push(rules.history_count === 1 ? "Different from your current password" : `Not one of your last ${rules.history_count} passwords`);
  return out;
}

/** True when the password matches the current one or one of the history_count - 1 before it. */
export async function reusedPassword(db: Db, userId: string, plain: string, rules: SignInRules): Promise<boolean> {
  if (rules.history_count <= 0) return false;
  const r = await db.platform((c) => c.query("SELECT h FROM auth_password_hashes($1, $2) h", [userId, rules.history_count]));
  for (const row of r.rows) if (await verifyPassword(row.h, plain)) return true;
  return false;
}

/** A generated password that meets the rules (length and mix; generated text is never a common word). */
export function generateFor(rules: SignInRules, len = 16): string {
  const n = Math.max(len, rules.min_length);
  for (;;) {
    const p = generatePassword(n);
    if (classes(p) >= 3 || !rules.require_mix) return p;
  }
}

export const REUSED = "Choose a password you have not used recently";
