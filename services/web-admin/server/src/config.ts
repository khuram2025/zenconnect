// Configuration from environment variables only (ADR 0001 / 0003).
import type { LiveKitConfig } from "./meetings/livekit.js";
import { parseKeyRing, parseMode, type EncryptionMode, type KeyRing } from "./lib/at-rest.js";
import { parseKey } from "./lib/totp.js";
import { turnConfig, type TurnConfig } from "./lib/turn.js";

export interface Config {
  port: number;
  host: string;
  production: boolean;
  db: { host: string; port: number; database: string; user: string; password: string; max: number };
  valkeyUrl: string | null;
  nats: { url: string; user?: string; pass?: string } | null;
  jwtPrivateKeyPem: string | null;
  cookieSecure: boolean;
  sessionTtlSeconds: number;
  /** How long one read of the start page's figures serves everyone in the company (0: always read again). */
  sharedAnswerMs: number;
  /** Idle lifetime of bearer tokens for native clients (extension, Android, desktop); sliding. */
  clientTokenTtlSeconds: number;
  bootstrapAdmin: { email: string; password: string; name: string } | null;
  liveSimulator: boolean | "demo";
  /** ACD base URL; the live screens load its wallboard snapshot on first use. */
  acdUrl: string | null;
  /** Browser softphone WebSocket URL; null = wss://<console host>/sip/ws (proxied to Kamailio). */
  sipWssUrl: string | null;
  /** The media relay for browser phones on strict networks (TURN_URLS and TURN_SECRET); null = none. */
  turn: TurnConfig | null;
  /** The console address people are sent (meeting invites, .ics); null = the address of the request. */
  publicUrl: string | null;
  /** Read-only mount of the zc_recordings volume; null = playback off (dev without the volume). */
  recordingsDir: string | null;
  voicemailDir: string | null;
  /** Where FreeSWITCH writes recordings; cdrs.recording_path starts with it. */
  fsRecordingsDir: string;
  /** Opens encrypted recordings (RECORDING_KEYS, docs/adr/0167); empty = plain recordings only. */
  recordingKeys: KeyRing;
  /** Encrypts trunk passwords before they are stored (TRUNK_SECRET_KEYS, TRUNK_SECRET_ENCRYPTION, docs/adr/0167). */
  trunkSecrets: { mode: EncryptionMode; keys: KeyRing };
  webRoot: string | null;
  /**
   * "appliance" (default): an on-site install for one company. The console hides companies: no
   * switcher, no company in URLs, extension sign-in needs no company code, and the setup screen
   * creates the one company. "multi": several companies on one install (hosted edition, later).
   * Either way every table keeps tenant_id and row-level security underneath.
   */
  deployment: "appliance" | "multi";
  /** Appliance mode: short name of the company to use when the database holds more than one. */
  siteCompany: string | null;
  /** The meetings SFU (LiveKit); null = Meet is not installed (the page says so). */
  livekit: LiveKitConfig | null;
  /**
   * Second sign-in step (P6-05, ADR 0035). mfa.requirePlatformAdmin: platform admins must use it
   * (MFA_REQUIRE_PLATFORM_ADMIN=1); companies set their own rule for their administrators.
   * mfa.encryptionKey: optional AES-256 key for stored secrets (MFA_ENCRYPTION_KEY).
   */
  mfa: { requirePlatformAdmin: boolean; encryptionKey: Buffer | null; issuer: string };
  /**
   * The appliance's certificate authority (PEM), whose SHA-256 fingerprint goes into phone app set-up QR codes
   * (MOBILE_CA_CERT_FILE, migration 125) so the app can trust the on-site certificate without asking. null = the
   * app shows the fingerprint and asks the person to compare it.
   */
  mobileCaCertFile: string | null;
}

function int(v: string | undefined, d: number): number {
  const n = v ? Number.parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : d;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === "production";
  const valkeyUrl =
    env.VALKEY_URL ??
    (env.VALKEY_PASSWORD
      ? `redis://:${encodeURIComponent(env.VALKEY_PASSWORD)}@${env.VALKEY_HOST ?? "127.0.0.1"}:${env.VALKEY_PORT ?? "6379"}`
      : null);
  const cfg: Config = {
    port: int(env.PORT, 8090),
    host: env.HOST ?? "0.0.0.0",
    production,
    db: {
      host: env.PGHOST ?? "127.0.0.1",
      port: int(env.PGPORT, 5432),
      database: env.POSTGRES_DB ?? env.PGDATABASE ?? "zenconnect",
      user: env.APP_DB_USER ?? "zen_app",
      password: env.APP_DB_PASSWORD ?? "",
      max: int(env.PG_POOL_MAX, 10),
    },
    valkeyUrl,
    nats: env.NATS_URL
      ? { url: env.NATS_URL, user: env.NATS_APP_USER, pass: env.NATS_APP_PASSWORD }
      : null,
    jwtPrivateKeyPem: env.JWT_PRIVATE_KEY_PEM
      ? env.JWT_PRIVATE_KEY_PEM.replace(/\\n/g, "\n")
      : null,
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE !== "false" : production,
    sharedAnswerMs: production ? 5_000 : 0,
    sessionTtlSeconds: int(env.SESSION_TTL_HOURS, 12) * 3600,
    clientTokenTtlSeconds: int(env.CLIENT_TOKEN_TTL_DAYS, 30) * 86400,
    bootstrapAdmin:
      env.ZC_BOOTSTRAP_ADMIN_EMAIL && env.ZC_BOOTSTRAP_ADMIN_PASSWORD
        ? {
            email: env.ZC_BOOTSTRAP_ADMIN_EMAIL,
            password: env.ZC_BOOTSTRAP_ADMIN_PASSWORD,
            name: env.ZC_BOOTSTRAP_ADMIN_NAME ?? "Platform admin",
          }
        : null,
    // 1/true: every company gets simulated live traffic (dev). demo: only demo companies (migration 066);
    // the others follow the real phone system and ACD.
    liveSimulator: env.LIVE_SIMULATOR === "demo" ? "demo" : env.LIVE_SIMULATOR === "1" || env.LIVE_SIMULATOR === "true",
    // In the compose stack the ACD is reachable by service name.
    acdUrl: env.ACD_URL ? env.ACD_URL : env.ACD_URL === "" ? null : production ? "http://acd:8093" : null,
    sipWssUrl: env.SIP_WSS_URL || null,
    turn: turnConfig(env.TURN_URLS, env.TURN_SECRET),
    publicUrl: env.PUBLIC_URL ? env.PUBLIC_URL.replace(/\/+$/, "") : null,
    recordingsDir: env.RECORDINGS_DIR ? env.RECORDINGS_DIR.replace(/\/$/, "") : env.RECORDINGS_DIR === "" ? null : production ? "/recordings" : null,
    fsRecordingsDir: (env.FS_RECORDINGS_DIR ?? "/var/lib/freeswitch/recordings").replace(/\/$/, ""),
    recordingKeys: parseKeyRing(env.RECORDING_KEYS, "RECORDING_KEYS"),
    trunkSecrets: { mode: parseMode(env.TRUNK_SECRET_ENCRYPTION, "TRUNK_SECRET_ENCRYPTION"), keys: parseKeyRing(env.TRUNK_SECRET_KEYS, "TRUNK_SECRET_KEYS") },
    // FreeSWITCH voicemail boxes (zc_voicemail volume, read-only) for personal voicemail playback.
    voicemailDir: env.VOICEMAIL_DIR ? env.VOICEMAIL_DIR.replace(/\/$/, "") : env.VOICEMAIL_DIR === "" ? null : production ? "/voicemail" : null,
    webRoot: env.WEB_ROOT ?? null,
    deployment: env.ZC_DEPLOYMENT === "multi" ? "multi" : "appliance",
    siteCompany: env.ZC_SITE_COMPANY ? env.ZC_SITE_COMPANY.trim().toLowerCase() : null,
    livekit: env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET
      ? {
          url: env.LIVEKIT_URL || (production ? "http://livekit:7880" : "http://127.0.0.1:7880"),
          apiKey: env.LIVEKIT_API_KEY,
          apiSecret: env.LIVEKIT_API_SECRET,
          publicUrl: env.LIVEKIT_PUBLIC_URL || null,
        }
      : null,
    mfa: {
      requirePlatformAdmin: env.MFA_REQUIRE_PLATFORM_ADMIN === "1" || env.MFA_REQUIRE_PLATFORM_ADMIN === "true",
      encryptionKey: parseKey(env.MFA_ENCRYPTION_KEY),
      issuer: (env.MFA_ISSUER || "ZenConnect").slice(0, 60),
    },
    mobileCaCertFile: env.MOBILE_CA_CERT_FILE || null,
  };
  if (env.ZC_DEPLOYMENT && env.ZC_DEPLOYMENT !== "multi" && env.ZC_DEPLOYMENT !== "appliance") {
    throw new Error('ZC_DEPLOYMENT must be "appliance" or "multi"');
  }
  if (cfg.trunkSecrets.mode === "on" && !cfg.trunkSecrets.keys.current) throw new Error("TRUNK_SECRET_ENCRYPTION=on needs TRUNK_SECRET_KEYS");
  if (production) {
    if (!cfg.valkeyUrl) throw new Error("VALKEY_URL or VALKEY_PASSWORD is required in production");
    if (!cfg.jwtPrivateKeyPem) throw new Error("JWT_PRIVATE_KEY_PEM is required in production");
    if (!cfg.db.password) throw new Error("APP_DB_PASSWORD is required in production");
  }
  return cfg;
}
