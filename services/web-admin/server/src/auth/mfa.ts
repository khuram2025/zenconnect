// The second sign-in step's server side (build plan P6-05, ADR 0035; migration 111). The database keeps each
// person's secret where only the auth_mfa_* functions reach it; this module computes and checks the codes.
import type { Db } from "../lib/db.js";
import {
  newRecoveryCodes, newSecret, normaliseRecoveryCode, openSecret, otpauthUri, recoveryHash, sealSecret, verifyTotp,
} from "../lib/totp.js";

export interface MfaConfig { requirePlatformAdmin: boolean; encryptionKey: Buffer | null; issuer: string }
export interface MfaState { enrolled: boolean; required: boolean; setup_started: boolean; recovery_codes_left: number }

export class Mfa {
  constructor(private db: Db, private cfg: MfaConfig, private now: () => number = Date.now) {}

  async state(userId: string): Promise<MfaState> {
    return this.db.platform(async (c) => {
      const s = (await c.query("SELECT enrolled, required FROM auth_mfa_state($1, $2)", [userId, this.cfg.requirePlatformAdmin])).rows[0];
      const m = (await c.query("SELECT confirmed, recovery_left FROM auth_mfa_secret($1)", [userId])).rows[0];
      return {
        enrolled: !!s?.enrolled,
        required: !!s?.required,
        setup_started: !!m && !m.confirmed,
        recovery_codes_left: m?.confirmed ? Number(m.recovery_left) : 0,
      };
    });
  }

  /** Starts setting up: a new secret (replacing one not yet confirmed) and the link for the authenticator app. */
  async begin(userId: string, account: string): Promise<{ secret: string; otpauth_uri: string }> {
    const secret = newSecret();
    await this.db.platform((c) => c.query("SELECT auth_mfa_begin($1, $2)", [userId, sealSecret(secret, this.cfg.encryptionKey)]));
    return { secret, otpauth_uri: otpauthUri(this.cfg.issuer, account, secret) };
  }

  /** Confirms set-up with a code from the app; returns the ten recovery codes (shown once), or null. */
  async confirm(userId: string, code: string): Promise<string[] | null> {
    const m = await this.secret(userId);
    if (!m || m.confirmed) return null;
    const step = verifyTotp(m.secret, code, this.now());
    if (step === null) {
      await this.failed(userId);
      return null;
    }
    const codes = newRecoveryCodes();
    const ok = await this.db.platform(async (c) =>
      (await c.query("SELECT auth_mfa_confirm($1, $2, $3) AS ok", [userId, step, codes.map(recoveryHash)])).rows[0]?.ok === true);
    return ok ? codes : null;
  }

  /**
   * Checks a code from the app (each 30-second code works once) or an unused recovery code (then it is used up).
   * A wrong one is written to the audit log.
   */
  async check(userId: string, input: { code?: string; recovery_code?: string }): Promise<"code" | "recovery" | null> {
    let how: "code" | "recovery" | null = null;
    if (input.code) {
      const m = await this.secret(userId);
      const step = m?.confirmed ? verifyTotp(m.secret, input.code, this.now()) : null;
      if (step !== null) {
        const fresh = await this.db.platform(async (c) =>
          (await c.query("SELECT auth_mfa_take_step($1, $2) AS ok", [userId, step])).rows[0]?.ok === true);
        if (fresh) how = "code";
      }
    } else if (input.recovery_code && normaliseRecoveryCode(input.recovery_code).length === 10) {
      const ok = await this.db.platform(async (c) =>
        (await c.query("SELECT auth_mfa_use_recovery($1, $2) AS ok", [userId, recoveryHash(input.recovery_code!)])).rows[0]?.ok === true);
      if (ok) how = "recovery";
    }
    if (!how) await this.failed(userId);
    return how;
  }

  /** Ten new recovery codes; the old ones stop working. */
  async renewRecovery(userId: string): Promise<string[]> {
    const codes = newRecoveryCodes();
    await this.db.platform((c) => c.query("SELECT auth_mfa_set_recovery($1, $2)", [userId, codes.map(recoveryHash)]));
    return codes;
  }

  /** Removes it (the person, an administrator of their company, or a platform admin); false when there was none. */
  async remove(userId: string, actorId: string): Promise<boolean> {
    return this.db.platform(async (c) => (await c.query("SELECT auth_mfa_remove($1, $2) AS ok", [userId, actorId])).rows[0]?.ok === true);
  }

  private async secret(userId: string): Promise<{ secret: string; confirmed: boolean } | null> {
    const r = await this.db.platform((c) => c.query("SELECT secret, confirmed FROM auth_mfa_secret($1)", [userId]));
    const row = r.rows[0];
    return row ? { secret: openSecret(row.secret, this.cfg.encryptionKey), confirmed: row.confirmed } : null;
  }

  private async failed(userId: string) {
    await this.db.platform((c) => c.query("SELECT auth_mfa_record_failure($1)", [userId]));
  }
}
