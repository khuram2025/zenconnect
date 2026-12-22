import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { describeRules, passwordProblemFor, REUSED, reusedPassword, rulesFor, sessionFields } from "../auth/policy.js";
import { isPlatformAdmin, requireUser, type Principal } from "../auth/principal.js";
import { Mfa } from "../auth/mfa.js";
import type { SessionData } from "../auth/sessions.js";
import { Problem, badRequest } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";
import { companyZone } from "../lib/company-zone.js";
import { Timed } from "../live/board.js";
import { addPasswordDevice, bindDeviceSession, deviceSignedOut, DeviceInfo, normaliseSetupCode, PLATFORMS, setupCodeHash } from "./mobile.js";

export const SESSION_COOKIE = "zc_session";

/**
 * Sign-in by e-mail, or by phone extension within a company (tenant slug or SIP domain, e.g. "acme" or
 * "acme.local"). Both check the person's own web password. `tenant` with an e-mail is optional and, when
 * given, must be the account's own tenant.
 */
const Login = z
  .object({
    email: z.string().trim().min(3).max(254).optional(),
    extension: z.string().trim().regex(/^[0-9]{3,6}$/, "Enter your extension number (3 to 6 digits)").optional(),
    tenant: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/, "Enter your company code or phone domain").optional(),
    password: z.string().min(1).max(256),
  })
  .superRefine((b, c) => {
    if (b.extension && b.email) c.addIssue({ code: "custom", path: ["email"], message: "Use an e-mail address or an extension, not both" });
    else if (!b.extension && !b.email) c.addIssue({ code: "custom", path: ["email"], message: "Enter your e-mail address or extension" });
  });
export type LoginInput = z.infer<typeof Login>;
/** Native clients that may ask for a bearer token. */
export const TOKEN_CLIENTS = ["chrome-extension", "android", "desktop", "mobile"] as const;
const Code = z.string().trim().regex(/^\d{3} ?\d{3}$/, "Enter the 6-digit code from your authenticator app");
const RecoveryCode = z.string().trim().min(10).max(20);
const TokenLogin = Login.and(
  z.object({
    client: z.enum(TOKEN_CLIENTS),
    device_name: z.string().trim().max(120).optional(),
    // The second sign-in step for people who have one (ADR 0035): a code from the app or a recovery code.
    code: Code.optional(),
    recovery_code: RecoveryCode.optional(),
    // The ZenConnect phone app (client "mobile", migration 125) says what it runs on, so the phone is listed.
    platform: z.enum(PLATFORMS).optional(),
    app_version: DeviceInfo.app_version,
    os_version: DeviceInfo.os_version,
  }),
).refine((b) => b.client !== "mobile" || (!!b.platform && !!b.device_name), { path: ["platform"], message: "The phone app sends its platform and name" });
/** Redeeming a set-up code from a QR code (or typed from a printed sheet). */
const MobileSetup = z.object({ code: z.string().trim().min(12).max(20), via: z.enum(["qr", "code"]).default("qr"), ...DeviceInfo });
const PendingToken = z.string().regex(/^[A-Za-z0-9_-]{20,200}$/, "Sign in again");
const MfaLogin = z
  .object({ mfa_token: PendingToken, code: Code.optional(), recovery_code: RecoveryCode.optional() })
  .refine((b) => !!b.code !== !!b.recovery_code, { path: ["code"], message: "Enter the 6-digit code or a recovery code" });
const MfaSetup = z.object({ mfa_token: PendingToken });
const MfaSetupConfirm = z.object({ mfa_token: PendingToken, code: Code });
/** How long a sign-in may wait for its second step, and how many wrong codes it gets. */
export const MFA_PENDING_SECONDS = 300;
export const MFA_MAX_FAILS = 5;
const ChangePassword = z.object({ current_password: z.string().min(1), new_password: z.string() });

export async function authRoutes(api: FastifyInstance, ctx: Ctx) {
  const cookieOpts = {
    path: "/",
    httpOnly: true,
    secure: ctx.cfg.cookieSecure,
    sameSite: "strict" as const,
    maxAge: ctx.cfg.sessionTtlSeconds,
  };

  /**
   * Checks e-mail (or company + extension) and password; returns the user id. Same answer for every
   * kind of failure (unknown account, wrong company, wrong password, disabled), and the password hash is
   * always verified (a dummy one for unknown accounts) so timing does not tell them apart either.
   */
  const checkLogin = async (b: LoginInput): Promise<string> => {
    // On an appliance there is one company, so an extension alone is enough.
    if (b.extension && !b.tenant) {
      const site = await ctx.site.company();
      if (!site) throw badRequest("Enter your company code to sign in with an extension", [{ field: "tenant", message: "Enter your company code to sign in with an extension" }]);
      b = { ...b, tenant: site.slug };
    }
    const r = await ctx.db.platform((c) =>
      b.extension
        ? c.query("SELECT * FROM auth_find_user_by_extension($1, $2)", [b.tenant, b.extension])
        : c.query("SELECT * FROM auth_find_user($1)", [b.email]),
    );
    const u = r.rows[0];
    // Read for unknown accounts too, so the extra query does not tell them apart.
    const rules = await rulesFor(ctx.db, u?.id ?? null);
    const ok = await verifyPassword(u?.password_hash ?? null, b.password);
    // E-mail with a company: the account must belong to that company (platform admins belong to none).
    let tenantOk = true;
    if (u && ok && b.email && b.tenant) {
      if (!u.tenant_id) tenantOk = false;
      else {
        const t = await ctx.db.tenant(u.tenant_id, (c) => c.query("SELECT slug, sip_domain FROM tenants WHERE id = $1", [u.tenant_id]));
        tenantOk = !!t.rows[0] && (t.rows[0].slug === b.tenant || String(t.rows[0].sip_domain ?? "").toLowerCase() === b.tenant);
      }
    }
    // Locked after too many wrong passwords (migration 113): only someone who knows the password learns that.
    if (u && rules.locked_seconds && ok && !u.disabled && tenantOk) {
      const mins = Math.max(1, Math.ceil(rules.locked_seconds / 60));
      throw new Problem(423, "account_locked", "Account locked", `Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? "" : "s"}, or ask an administrator to unlock it.`);
    }
    if (u && !ok && !rules.locked_seconds && !u.disabled) await ctx.db.platform((c) => c.query("SELECT auth_record_password_failure($1)", [u.id]));
    if (!u || !ok || u.disabled || !tenantOk || rules.locked_seconds) {
      const what = b.extension ? "The company, extension or password is not correct" : "The e-mail or password is not correct";
      throw new Problem(401, "invalid_credentials", "Sign-in failed", what);
    }
    return u.id as string;
  };
  const recordLogin = (userId: string) => ctx.db.platform((c) => c.query("SELECT auth_record_login($1)", [userId]));
  const mfa = new Mfa(ctx.db, ctx.cfg.mfa);

  /** A browser session for someone fully signed in, idle lifetime from the company's rules (migration 113). */
  const startSession = async (userId: string, reply: FastifyReply, record = true) => {
    if (record) await recordLogin(userId);
    const token = await ctx.sessions.create({ user_id: userId, created_at: Date.now(), ...sessionFields(await rulesFor(ctx.db, userId)) });
    reply.setCookie(SESSION_COOKIE, token, cookieOpts);
    return token;
  };

  /**
   * After "sign out everywhere" or a password change: the device that asked stays signed in with a new session
   * (a new cookie, or a new token in the answer for native apps); every other session has ended.
   */
  const keepThisDevice = async (req: FastifyRequest, reply: FastifyReply, p: Principal) => {
    const old = req.sessionToken ? await ctx.sessions.get(req.sessionToken) : null;
    if (req.sessionToken) await ctx.sessions.destroy(req.sessionToken);
    if (old?.client) {
      const epoch = (await rulesFor(ctx.db, p.id)).session_epoch;
      const token = await ctx.sessions.create({ user_id: p.id, created_at: Date.now(), client: old.client, device_name: old.device_name, ttl: old.ttl, epoch, device_id: old.device_id });
      if (old.device_id && p.tenant_id) await bindDeviceSession(ctx, p.tenant_id, old.device_id, token);
      reply.header("Cache-Control", "no-store");
      return { access_token: token, token_type: "Bearer", expires_in: old.ttl ?? ctx.cfg.clientTokenTtlSeconds };
    }
    await startSession(p.id, reply, false);
    return null;
  };

  /** The waiting sign-in behind an mfa_token, or 401 when it has expired. */
  const pending = async (token: string, kind: "verify" | "setup"): Promise<SessionData> => {
    const s = await ctx.sessions.get(token);
    if (!s || s.mfa_pending !== kind) throw new Problem(401, "mfa_expired", "Sign in again", "The sign-in took too long or was already used. Enter your password again.");
    return s;
  };

  /** A wrong code: the old token stops working; after MFA_MAX_FAILS the person starts again with the password. */
  const wrongCode = async (reply: FastifyReply, token: string, s: SessionData) => {
    await ctx.sessions.destroy(token);
    const fails = (s.mfa_fails ?? 0) + 1;
    if (fails >= MFA_MAX_FAILS) throw new Problem(401, "mfa_locked", "Too many wrong codes", "Sign in again with your password.");
    const next = await ctx.sessions.create({ ...s, mfa_fails: fails, ttl: MFA_PENDING_SECONDS });
    const p = new Problem(401, "invalid_code", "The code was not accepted", "Check the code in your authenticator app and try again. Each code works once.");
    return reply.status(401).type("application/problem+json").send({ ...p.body(), mfa_token: next, attempts_left: MFA_MAX_FAILS - fails });
  };

  /** The person's company name, which a password may not contain when common passwords are blocked. */
  const companyName = async (p: Principal) =>
    p.tenant_id ? ((await ctx.db.tenant(p.tenant_id, (c) => c.query("SELECT name, slug FROM tenants WHERE id = $1", [p.tenant_id]))).rows[0]?.name ?? null) : null;

  /** Migration 066: a made-up demo company (deploy/demo). Read through the tenant's own RLS view of its row. */
  const isDemo = async (tid: string) =>
    !!(await ctx.db.tenant(tid, (c) => c.query("SELECT demo FROM tenants WHERE id = $1", [tid]))).rows[0]?.demo;

  /** Each company's own time zone (lib/company-zone.ts). A system admin of many companies reads them from a short cache. */
  const zones = new Timed<string | null>(60_000);
  const zoneOf = (tid: string) => ctx.db.tenant(tid, (c) => companyZone(c, tid));

  /** The signed-in user (with their own extension number) and the tenants they can open. */
  const whoAmI = async (p: Principal) => {
    let tenants: Array<{ id: string; slug: string; name: string; sip_domain: string | null; demo?: boolean; time_zone?: string | null }>;
    const site = await ctx.site.company();
    if (isPlatformAdmin(p)) {
      if (ctx.site.appliance) {
        // The system admin of an appliance sees only its company (none before setup).
        tenants = site ? [{ id: site.id, slug: site.slug, name: site.name, sip_domain: site.sip_domain, demo: await isDemo(site.id) }] : [];
      } else {
        const r = await ctx.db.platform((c) =>
          c.query("SELECT id, slug, name, sip_domain FROM platform_list_tenants($1)", [p.id]),
        );
        tenants = r.rows;
      }
    } else {
      const r = await ctx.db.tenant(p.tenant_id!, (c) => c.query("SELECT id, slug, name, sip_domain, demo FROM tenants"));
      tenants = r.rows;
    }
    for (const t of tenants) t.time_zone = tenants.length > 1 ? await zones.get(t.id, () => zoneOf(t.id)) : await zoneOf(t.id);
    let recordingPlayback = isPlatformAdmin(p);
    let recordingDelete = false;
    if (p.tenant_id) {
      const a = await ctx.db.tenant(p.tenant_id, (c) =>
        c.query("SELECT recording_playback_allowed, recording_delete_allowed FROM web_users WHERE id=$1 AND NOT disabled", [p.id]));
      recordingPlayback = a.rows[0]?.recording_playback_allowed === true;
      recordingDelete = recordingPlayback && p.roles.includes("tenant_admin") && a.rows[0]?.recording_delete_allowed === true;
    }
    let extension: string | null = null;
    if (p.sip_subscriber_id && p.tenant_id) {
      const r = await ctx.db.tenant(p.tenant_id, (c) =>
        c.query("SELECT username FROM sip_subscribers WHERE id = $1", [p.sip_subscriber_id]),
      );
      extension = r.rows[0]?.username ?? null;
    }
    // site.company_id: the company whose pages the console shows without a company in the URL
    // (appliance), the person's own company for company accounts; null when there is none yet or
    // with ZC_DEPLOYMENT=multi.
    const companyId = ctx.site.appliance ? (p.tenant_id ?? site?.id ?? null) : null;
    return {
      user: { ...p, extension, recording_playback_allowed: recordingPlayback, recording_delete_allowed: recordingDelete },
      tenants,
      site: { deployment: ctx.cfg.deployment, company_id: companyId, setup_needed: ctx.site.appliance && !site },
    };
  };

  const loginLimit = { config: { rateLimit: { max: 10, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => r.ip } } };
  // The code step: each waiting sign-in gets MFA_MAX_FAILS codes and needs the password (10 a minute) first.
  const codeLimit = { config: { rateLimit: { max: 30, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => r.ip } } };

  // Password first. People with a second step (or who must set one up) get a short-lived mfa_token instead of a
  // session: {mfa: "verify" | "setup", mfa_token}; the routes below finish the sign-in.
  api.post("/auth/login", loginLimit, async (req, reply) => {
    const body = parse(Login, req.body);
    const userId = await checkLogin(body);
    const st = await mfa.state(userId);
    if (st.enrolled || st.required) {
      const kind = st.enrolled ? "verify" : "setup";
      const t = await ctx.sessions.create({ user_id: userId, created_at: Date.now(), mfa_pending: kind, mfa_fails: 0, ttl: MFA_PENDING_SECONDS });
      reply.header("Cache-Control", "no-store");
      return { ok: false, mfa: kind, mfa_token: t, expires_in: MFA_PENDING_SECONDS };
    }
    await startSession(userId, reply);
    return { ok: true };
  });

  // Second step: a code from the authenticator app, or one recovery code.
  api.post("/auth/login/mfa", codeLimit, async (req, reply) => {
    const body = parse(MfaLogin, req.body);
    const s = await pending(body.mfa_token, "verify");
    const how = await mfa.check(s.user_id, body);
    if (!how) return wrongCode(reply, body.mfa_token, s);
    await ctx.sessions.destroy(body.mfa_token);
    await startSession(s.user_id, reply);
    const left = how === "recovery" ? (await mfa.state(s.user_id)).recovery_codes_left : undefined;
    return { ok: true, ...(left !== undefined ? { recovery_codes_left: left } : {}) };
  });

  // Required but not set up yet (an administrator of a company that requires it): set it up as part of signing in.
  api.post("/auth/login/mfa/setup", codeLimit, async (req, reply) => {
    const body = parse(MfaSetup, req.body);
    const s = await pending(body.mfa_token, "setup");
    const r = await ctx.db.platform((c) => c.query("SELECT email FROM auth_load_user($1)", [s.user_id]));
    reply.header("Cache-Control", "no-store");
    return mfa.begin(s.user_id, r.rows[0]?.email ?? "account");
  });

  api.post("/auth/login/mfa/setup/confirm", codeLimit, async (req, reply) => {
    const body = parse(MfaSetupConfirm, req.body);
    const s = await pending(body.mfa_token, "setup");
    const codes = await mfa.confirm(s.user_id, body.code);
    if (!codes) return wrongCode(reply, body.mfa_token, s);
    await ctx.sessions.destroy(body.mfa_token);
    await startSession(s.user_id, reply);
    reply.header("Cache-Control", "no-store");
    return { ok: true, recovery_codes: codes };
  });

  // Sign-in for native clients (Chrome extension, Android, desktop): a bearer token instead of
  // the browser cookie. It is the same kind of session (same store, roles and sign-out on
  // disable) with a longer sliding idle lifetime, so a phone stays registered for calls.
  api.post("/auth/token", loginLimit, async (req, reply) => {
    const body = parse(TokenLogin, req.body);
    const userId = await checkLogin(body);
    // Native clients send the second step with the password (they have no pending step of their own).
    const st = await mfa.state(userId);
    if (st.enrolled) {
      if (!body.code && !body.recovery_code) throw new Problem(401, "mfa_required", "Code needed", "Enter the 6-digit code from your authenticator app");
      if (!(await mfa.check(userId, body))) throw new Problem(401, "invalid_code", "The code was not accepted", "Check the code in your authenticator app and try again");
    } else if (st.required) {
      throw new Problem(403, "mfa_setup_required", "Two-step sign-in needed", "Sign in to the web console once to set up two-step sign-in, then sign in here");
    }
    await recordLogin(userId);
    const ttl = ctx.cfg.clientTokenTtlSeconds;
    const epoch = (await rulesFor(ctx.db, userId)).session_epoch;
    const r = await ctx.db.platform((c) => c.query("SELECT * FROM auth_load_user($1)", [userId]));
    const u = r.rows[0];
    const p: Principal = { id: u.id, tenant_id: u.tenant_id, email: u.email, display_name: u.display_name, roles: u.roles, sip_subscriber_id: u.sip_subscriber_id };
    // The phone app is listed under the person's phones (migration 125); only company accounts have phones.
    let deviceId: string | undefined;
    if (body.client === "mobile") {
      if (!p.tenant_id) throw new Problem(403, "no_company", "No company", "The phone app is for people in a company. Sign in to the web console instead.");
      deviceId = await ctx.db.tenant(p.tenant_id, (c) =>
        addPasswordDevice(c, p.tenant_id!, userId, { device_name: body.device_name!, platform: body.platform!, app_version: body.app_version, os_version: body.os_version }),
      );
    }
    const token = await ctx.sessions.create({ user_id: userId, created_at: Date.now(), client: body.client, device_name: body.device_name, ttl, epoch, device_id: deviceId });
    if (deviceId) await bindDeviceSession(ctx, p.tenant_id!, deviceId, token);
    req.log.info({ user: userId, client: body.client, by: body.extension ? "extension" : "email" }, "client token issued");
    reply.header("Cache-Control", "no-store");
    return { access_token: token, token_type: "Bearer", expires_in: ttl, ...(deviceId ? { device_id: deviceId } : {}), ...(await whoAmI(p)) };
  });

  // The phone app's QR set-up (migration 125): a one-time code from the console stands in for the password and the
  // second step, because an administrator (or the signed-in person) made it for this one person minutes ago. Any
  // failure gets the same answer. Rate-limited like a password.
  api.post("/auth/mobile-setup", loginLimit, async (req, reply) => {
    const body = parse(MobileSetup, req.body);
    const norm = normaliseSetupCode(body.code);
    const notAccepted = () => new Problem(401, "setup_code_invalid", "Code not accepted", "This set-up code is wrong, used or out of date. Ask for a new one in the console.");
    if (!norm) throw notAccepted();
    const r = await ctx.db.platform((c) =>
      c.query("SELECT * FROM mobile_setup_redeem($1, $2, $3, $4, $5, $6)", [
        setupCodeHash(norm), body.device_name, body.platform, body.app_version ?? null, body.os_version ?? null, body.via,
      ]),
    );
    const row = r.rows[0];
    if (!row) throw notAccepted();
    const ttl = ctx.cfg.clientTokenTtlSeconds;
    const epoch = (await rulesFor(ctx.db, row.user_id)).session_epoch;
    const token = await ctx.sessions.create({ user_id: row.user_id, created_at: Date.now(), client: "mobile", device_name: body.device_name, ttl, epoch, device_id: row.device_id });
    await bindDeviceSession(ctx, row.tenant_id, row.device_id, token);
    const lu = (await ctx.db.platform((c) => c.query("SELECT * FROM auth_load_user($1)", [row.user_id]))).rows[0];
    const p: Principal = { id: lu.id, tenant_id: lu.tenant_id, email: lu.email, display_name: lu.display_name, roles: lu.roles, sip_subscriber_id: lu.sip_subscriber_id };
    req.log.info({ user: row.user_id, client: "mobile", by: "setup_code" }, "client token issued");
    reply.header("Cache-Control", "no-store");
    return { access_token: token, token_type: "Bearer", expires_in: ttl, device_id: row.device_id, ...(await whoAmI(p)) };
  });

  // Ends the session of the bearer token (or cookie) the request carries.
  api.post("/auth/token/revoke", async (req, reply) => {
    if (req.sessionToken) {
      const s = await ctx.sessions.get(req.sessionToken);
      if (s?.device_id && req.principal?.tenant_id) await deviceSignedOut(ctx, req.principal.tenant_id, s.device_id);
    }
    if (req.sessionToken) await ctx.sessions.destroy(req.sessionToken);
    return reply.status(204).send();
  });

  api.post("/auth/logout", async (req, reply) => {
    if (req.sessionToken) await ctx.sessions.destroy(req.sessionToken);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.status(204).send();
  });

  // The signed-in user and the tenants they can open.
  api.get("/auth/me", async (req) => whoAmI(requireUser(req)));

  // The console's start-up check: like /auth/me, but "not signed in" is an answer (204), not an
  // error, so loading the sign-in page doesn't log a failed request in the browser console.
  api.get("/auth/session", async (req, reply) => (req.principal ? whoAmI(req.principal) : reply.status(204).send()));

  api.post(
    "/auth/password",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const p = requireUser(req);
      const body = parse(ChangePassword, req.body);
      const r = await ctx.db.platform((c) => c.query("SELECT password_hash FROM auth_find_user($1)", [p.email]));
      if (!(await verifyPassword(r.rows[0]?.password_hash ?? null, body.current_password))) {
        throw badRequest("Current password is not correct", [{ field: "current_password", message: "Not correct" }]);
      }
      const rules = await rulesFor(ctx.db, p.id);
      const why = passwordProblemFor(body.new_password, rules, { email: p.email, display_name: p.display_name, company: await companyName(p) });
      if (why) throw badRequest(why, [{ field: "new_password", message: why }]);
      if (await reusedPassword(ctx.db, p.id, body.new_password, rules)) throw badRequest(REUSED, [{ field: "new_password", message: REUSED }]);
      const h = await hashPassword(body.new_password);
      // The trigger of migration 113 ends every session made with the old password; this device keeps going.
      await ctx.db.platform((c) => c.query("SELECT auth_set_own_password($1, $2)", [p.id, h]));
      const token = await keepThisDevice(req, reply, p);
      return token ? reply.send(token) : reply.status(204).send();
    },
  );

  // The rules a new password must meet, in words, for the change-password form.
  api.get("/auth/password-rules", async (req) => {
    const p = requireUser(req);
    const rules = await rulesFor(ctx.db, p.id);
    return { min_length: rules.min_length, rules: describeRules(rules) };
  });

  // Sign out on every other browser and phone app; this one stays signed in.
  api.post("/auth/sessions/revoke", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    const p = requireUser(req);
    await ctx.db.platform((c) => c.query("SELECT auth_revoke_own_sessions($1)", [p.id]));
    const token = await keepThisDevice(req, reply, p);
    return token ? reply.send(token) : reply.status(204).send();
  });

  api.get("/auth/jwks.json", async (_req, reply) => {
    reply.header("Cache-Control", "public, max-age=600");
    return ctx.issuer.jwks();
  });
}
