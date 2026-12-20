import { createHash, randomInt, X509Certificate } from "node:crypto";
import { refreshPhoneLines } from "./phone-push.js";
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant, requireUser, TENANT_ROLES } from "../auth/principal.js";
import { sessionHash } from "../auth/sessions.js";
import { audit } from "../lib/audit.js";
import { isUuid, type Tx } from "../lib/db.js";
import { badRequest, notFound, Problem } from "../lib/problem.js";
import { parse, z } from "../lib/validate.js";

/**
 * The ZenConnect phone app (clients/mobile, migration 125, ADR 0036): one-time set-up codes shown as a QR code in the
 * console, the list of phones each person has set up, and signing one phone out.
 *
 *   POST   /tenants/:tid/users/:id/mobile-setup          a new code (cancels the person's earlier unused ones)
 *   DELETE /tenants/:tid/users/:id/mobile-setup          cancel the person's unused codes
 *   GET    /tenants/:tid/users/:id/mobile-setup          whether a code is waiting (never the code itself)
 *   POST   /tenants/:tid/mobile-setup/sheets             codes for several people, valid 24 hours (printed sheets)
 *   GET    /tenants/:tid/users/:id/mobile-devices        the person's phones
 *   POST   /tenants/:tid/users/:id/mobile-devices/:did/sign-out
 *   POST   /me/mobile-device/test                        the phone app reports its call-quality test
 *   PATCH  /me/mobile-device                             the phone app renames itself (set-up "Name for this phone")
 *   GET    /mobile/ca.pem                                the install's CA certificate (public), which the app
 *                                                        trusts once its SHA-256 matches the QR code's
 *
 * Administrators manage anyone in their company; everyone else only themselves. The code is shown once, when it is
 * made: the database keeps only its SHA-256. Redeeming it is POST /auth/mobile-setup (routes/auth.ts).
 */
type P = { Params: { tid: string; id: string; did: string } };

/** Code alphabet: no 0/O, 1/I/L or U, so a code typed from a printed sheet is hard to get wrong. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 12;
/** How long a code shown on screen works, and one on a printed sheet. */
export const SCREEN_MINUTES = 10;
export const SHEET_MINUTES = 24 * 60;

/** A new code, grouped for reading: "7Q4K-XN2P-88LM" (about 59 bits). */
export function newSetupCode(): string {
  let s = "";
  for (let i = 0; i < CODE_LENGTH; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

/** The code as stored: upper case, without spaces or dashes. Null when malformed. */
export function normaliseSetupCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^[0-9A-Z]{12}$/.test(s) ? s : null;
}
export const setupCodeHash = (normalised: string) => createHash("sha256").update(`zc-mobile-setup/v1|${normalised}`).digest("hex");

let caCache: { file: string; fp: string | null; pem: string | null } | null = null;
/** SHA-256 of the appliance CA's DER, as 64 lower-case hex digits, or null when not configured or unreadable. */
export function caFingerprint(file: string | null): string | null {
  if (!file) return null;
  return loadCa(file).fp;
}
/** The CA certificate as PEM (only the certificate, whatever else the file holds), or null. */
export function caPem(file: string | null): string | null {
  return file ? loadCa(file).pem : null;
}
function loadCa(file: string) {
  if (caCache?.file === file) return caCache;
  let fp: string | null = null;
  let pem: string | null = null;
  try {
    const cert = new X509Certificate(readFileSync(file));
    if (!cert.ca) throw new Error("not a CA certificate");
    fp = createHash("sha256").update(cert.raw).digest("hex");
    pem = cert.toString();
  } catch {
    fp = null;
    pem = null;
  }
  caCache = { file, fp, pem };
  return caCache;
}

/** The console address the phone should use: PUBLIC_URL, else the address this request came to. */
export function serverUrl(ctx: Ctx, req: FastifyRequest): string {
  if (ctx.cfg.publicUrl) return ctx.cfg.publicUrl;
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0]!.trim();
  return `https://${host}`;
}

/**
 * What the QR code holds: an https address (a phone's own camera opens the console's help page) whose fragment, never
 * sent to any server, carries the code and the CA fingerprint. The app reads all three.
 */
export function setupLink(server: string, code: string, fp: string | null): string {
  const frag = new URLSearchParams({ c: code.replace(/-/g, "") });
  if (fp) frag.set("fp", fp);
  return `${server}/app/setup#${frag.toString()}`;
}

export const PLATFORMS = ["android", "ios"] as const;
export const DeviceInfo = {
  device_name: z.string().trim().min(1).max(120),
  platform: z.enum(PLATFORMS),
  app_version: z.string().trim().max(40).optional(),
  os_version: z.string().trim().max(60).optional(),
};

/** Records a phone that signed in with a password (set-up codes record theirs in mobile_setup_redeem). */
export async function addPasswordDevice(c: Tx, tid: string, uid: string, d: { device_name: string; platform: string; app_version?: string; os_version?: string }) {
  const r = await c.query(
    "INSERT INTO mobile_devices (tenant_id, user_id, name, platform, app_version, os_version, set_up_by) VALUES ($1, $2, $3, $4, $5, $6, 'password') RETURNING id",
    [tid, uid, d.device_name, d.platform, d.app_version ?? null, d.os_version ?? null],
  );
  await audit(c, tid, uid, "auth.mobile_signed_in", `web_user/${uid}`, { device: r.rows[0].id, name: d.device_name, platform: d.platform });
  return r.rows[0].id as string;
}

/** Points a phone's record at the token it holds now (new sign-in, or a new token after a password change). */
export function bindDeviceSession(ctx: Ctx, tid: string, deviceId: string, token: string) {
  return ctx.db.tenant(tid, (c) =>
    c.query("UPDATE mobile_devices SET session_hash = $2, signed_out_at = NULL, last_seen_at = now() WHERE id = $1", [deviceId, sessionHash(token)]),
  );
}

/** The phone signed itself out (POST /auth/token/revoke). */
export async function deviceSignedOut(ctx: Ctx, tid: string, deviceId: string) {
  const result=await ctx.db.tenant(tid, (c) =>
    c.query("UPDATE mobile_devices SET session_hash = NULL, signed_out_at = coalesce(signed_out_at, now()) WHERE id = $1 RETURNING platform", [deviceId]),
  );
  if(result.rows[0]?.platform==="web") await refreshPhoneLines(ctx,tid);
}

const NewCode = z.object({ valid_minutes: z.union([z.literal(SCREEN_MINUTES), z.literal(SHEET_MINUTES)]).optional() });
const Sheets = z.object({ user_ids: z.array(z.uuid()).min(1).max(500) });
const TestResult = z.object({
  score: z.number().min(1).max(5),
  rtt_ms: z.number().int().min(0).max(60_000).optional(),
  jitter_ms: z.number().min(0).max(10_000).optional(),
  loss_pct: z.number().min(0).max(100).optional(),
  codec: z.string().trim().max(40).optional(),
  network: z.string().trim().max(80).optional(),
});

const DEVICE_COLS = `id, name, platform, app_version, os_version, set_up_by, created_at, last_seen_at, signed_out_at,
                     (session_hash IS NOT NULL AND signed_out_at IS NULL AND
                      (platform <> 'web' OR created_at > now() - interval '30 days')) AS signed_in, last_test, last_test_at`;

export async function mobileRoutes(api: FastifyInstance, ctx: Ctx) {
  /** Administrators act for anyone in the company; anyone else only for themselves. */
  const forPerson = async (req: FastifyRequest, tid: string, id: string) => {
    const { principal, roles } = await requireTenant(req, ctx.db, tid, TENANT_ROLES);
    if (!isUuid(id)) throw notFound("User");
    const admin = roles.includes("tenant_admin");
    if (!admin && id !== principal.id) throw notFound("User");
    return { principal, admin };
  };

  /** Makes a code for each person (who must exist, be enabled and belong to this company). */
  const makeCodes = async (c: Tx, tid: string, actor: string, ids: string[], minutes: number) => {
    const people = await c.query(
      "SELECT u.id, u.display_name, u.email, s.username AS extension FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id WHERE u.id = ANY($1::uuid[]) AND NOT u.disabled",
      [ids],
    );
    const out = [] as Array<{ user_id: string; display_name: string; email: string; extension: string | null; code: string; expires_at: string }>;
    for (const u of people.rows) {
      await c.query("UPDATE mobile_setup_codes SET cancelled_at = now() WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL", [u.id]);
      const code = newSetupCode();
      const r = await c.query(
        "INSERT INTO mobile_setup_codes (tenant_id, user_id, code_hash, created_by, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5)) RETURNING expires_at",
        [tid, u.id, setupCodeHash(normaliseSetupCode(code)!), actor, minutes],
      );
      await audit(c, tid, actor, "admin.mobile_setup_code_created", `web_user/${u.id}`, { valid_minutes: minutes });
      out.push({ user_id: u.id, display_name: u.display_name, email: u.email, extension: u.extension, code, expires_at: r.rows[0].expires_at });
    }
    return out;
  };

  api.post<P>("/tenants/:tid/users/:id/mobile-setup", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal, admin } = await forPerson(req, tid, id);
    const b = parse(NewCode, req.body ?? {});
    const minutes = admin ? (b.valid_minutes ?? SCREEN_MINUTES) : SCREEN_MINUTES;
    const [made] = await ctx.db.tenant(tid, (c) => makeCodes(c, tid, principal.id, [id], minutes));
    if (!made) throw notFound("User");
    const server = serverUrl(ctx, req);
    const fp = caFingerprint(ctx.cfg.mobileCaCertFile);
    reply.header("Cache-Control", "no-store");
    reply.status(201);
    return { ...made, server, ca_fingerprint: fp, setup_url: setupLink(server, made.code, fp), valid_minutes: minutes };
  });

  api.post<P>("/tenants/:tid/mobile-setup/sheets", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(Sheets, req.body);
    const made = await ctx.db.tenant(tid, (c) => makeCodes(c, tid, principal.id, [...new Set(b.user_ids)], SHEET_MINUTES));
    const server = serverUrl(ctx, req);
    const fp = caFingerprint(ctx.cfg.mobileCaCertFile);
    reply.header("Cache-Control", "no-store");
    reply.status(201);
    return { server, ca_fingerprint: fp, valid_minutes: SHEET_MINUTES, sheets: made.map((m) => ({ ...m, setup_url: setupLink(server, m.code, fp) })) };
  });

  api.get<P>("/tenants/:tid/users/:id/mobile-setup", async (req) => {
    const { tid, id } = req.params;
    await forPerson(req, tid, id);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(
        "SELECT created_at, expires_at FROM mobile_setup_codes WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1",
        [id],
      ),
    );
    return { waiting: r.rows[0] ?? null, ca_fingerprint: caFingerprint(ctx.cfg.mobileCaCertFile) };
  });

  api.delete<P>("/tenants/:tid/users/:id/mobile-setup", async (req, reply) => {
    const { tid, id } = req.params;
    const { principal } = await forPerson(req, tid, id);
    await ctx.db.tenant(tid, async (c) => {
      const r = await c.query("UPDATE mobile_setup_codes SET cancelled_at = now() WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > now()", [id]);
      if (r.rowCount) await audit(c, tid, principal.id, "admin.mobile_setup_code_cancelled", `web_user/${id}`, { codes: r.rowCount });
    });
    return reply.status(204).send();
  });

  api.get<P>("/tenants/:tid/users/:id/mobile-devices", async (req) => {
    const { tid, id } = req.params;
    await forPerson(req, tid, id);
    const r = await ctx.db.tenant(tid, (c) =>
      c.query(`SELECT ${DEVICE_COLS} FROM mobile_devices WHERE user_id = $1 ORDER BY (signed_out_at IS NULL) DESC, last_seen_at DESC LIMIT 50`, [id]),
    );
    return { devices: r.rows };
  });

  api.post<P>("/tenants/:tid/users/:id/mobile-devices/:did/sign-out", async (req, reply) => {
    const { tid, id, did } = req.params;
    const { principal } = await forPerson(req, tid, id);
    if (!isUuid(did)) throw notFound("Phone");
    const hash = await ctx.db.tenant(tid, async (c) => {
      const r = await c.query(
        "UPDATE mobile_devices d SET signed_out_at = now(), session_hash = NULL FROM (SELECT id, session_hash FROM mobile_devices WHERE id = $1 AND user_id = $2 FOR UPDATE) o WHERE d.id = o.id RETURNING o.session_hash, d.name",
        [did, id],
      );
      if (!r.rows[0]) throw notFound("Phone");
      await audit(c, tid, principal.id, "admin.mobile_device_signed_out", `web_user/${id}`, { device: did, name: r.rows[0].name });
      return r.rows[0].session_hash as string | null;
    });
    if (hash) await ctx.sessions.destroyHash(hash);
    await refreshPhoneLines(ctx,tid);
    return reply.status(204).send();
  });

  // Public: the CA that signed this install's certificates. The app downloads it before it can trust the server, and
  // uses it only when its SHA-256 matches the fingerprint from the QR code (or the person compared it by eye).
  api.get("/mobile/ca.pem", async (_req, reply) => {
    const pem = caPem(ctx.cfg.mobileCaCertFile);
    if (!pem) throw notFound("Certificate authority");
    reply.header("Cache-Control", "no-cache");
    return reply.type("application/x-pem-file").send(pem);
  });

  // The phone app reports the result of its call-quality test (echo line); the console shows it beside the phone.
  // The set-up screen lets the person name the phone after the code is used ("Sara's Galaxy S24").
  api.patch("/me/mobile-device", async (req, reply) => {
    const p = requireUser(req);
    const s = req.sessionToken ? await ctx.sessions.get(req.sessionToken) : null;
    if (!s?.device_id || !p.tenant_id) throw new Problem(409, "not_a_phone", "Not a phone", "Only the ZenConnect phone app has a phone name");
    const b = parse(z.object({ device_name: DeviceInfo.device_name }), req.body);
    const r = await ctx.db.tenant(p.tenant_id, (c) =>
      c.query("UPDATE mobile_devices SET name = $2, last_seen_at = now() WHERE id = $1 AND user_id = $3 AND signed_out_at IS NULL RETURNING id", [s.device_id, b.device_name, p.id]),
    );
    if (!r.rowCount) throw badRequest("This phone is signed out");
    return reply.status(204).send();
  });

  api.post("/me/mobile-device/test", async (req, reply) => {
    const p = requireUser(req);
    const s = req.sessionToken ? await ctx.sessions.get(req.sessionToken) : null;
    if (!s?.device_id || !p.tenant_id) throw new Problem(409, "not_a_phone", "Not a phone", "Only the ZenConnect phone app reports call-quality tests");
    const b = parse(TestResult, req.body);
    const r = await ctx.db.tenant(p.tenant_id, (c) =>
      c.query("UPDATE mobile_devices SET last_test = $2, last_test_at = now(), last_seen_at = now() WHERE id = $1 AND user_id = $3 RETURNING id", [s.device_id, JSON.stringify(b), p.id]),
    );
    if (!r.rowCount) throw badRequest("This phone is signed out");
    return reply.status(204).send();
  });
}
