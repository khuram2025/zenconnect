import { CALLBACK_SUBJECTS } from "./public/api.js";
import { loadConfig } from "./config.js";
import { Db } from "./lib/db.js";
import { MemorySessions, ValkeySessions } from "./auth/sessions.js";
import { TokenIssuer } from "./auth/jwt.js";
import { Bus } from "./events/bus.js";
import { LiveHub } from "./live/hub.js";
import { buildApp } from "./app.js";
import { hashPassword } from "./auth/password.js";
import { CallPolicyForwarder } from "./live/call-policy.js";
import { syncPublishedAgents } from "./routes/ai-agent-registry.js";
import { AuditKeeper } from "./routes/audit.js";
import { EvalNightly, evalRunner } from "./routes/ai-evals.js";
import { RetentionKeeper, retentionHour } from "./routes/retention.js";

const cfg = loadConfig();
const db = new Db(cfg.db);
const sessions = cfg.valkeyUrl ? new ValkeySessions(cfg.valkeyUrl, cfg.sessionTtlSeconds) : new MemorySessions(cfg.sessionTtlSeconds);
const { issuer, ephemeral } = await TokenIssuer.create(cfg.jwtPrivateKeyPem);
const log = { info: (m: string) => console.log(m), error: (o: unknown, m: string) => console.error(m, o) };
const bus = await Bus.create(cfg.nats, log);
const live = new LiveHub(bus, db, {
  simulate: cfg.liveSimulator,
  acdUrl: cfg.acdUrl,
  issuer,
  log: { warn: (obj, msg) => console.warn(JSON.stringify({ level: "warn", msg, ...obj })) },
});
const app = await buildApp({ cfg, db, sessions, issuer, bus, live });

if (!cfg.valkeyUrl) app.log.warn("VALKEY_URL not set: sessions are in memory (dev only)");
if (ephemeral) app.log.warn("JWT_PRIVATE_KEY_PEM not set: using an ephemeral signing key (dev only)");
if (cfg.liveSimulator === "demo") app.log.info("LIVE_SIMULATOR=demo: demo companies get simulated calls on the wallboard and agent desktop");
else if (cfg.liveSimulator) app.log.warn("LIVE_SIMULATOR=1: wallboard and agent desktop use simulated calls");

if (cfg.nats) {
  // Owned by pbx-provisioner; created here only if missing. Never pbx.cmd.* (ADR 0003 §2, ADR 0004 §1).
  await bus.ensureStream("pbx", ["zc.*.pbx.extension.*", "zc.*.pbx.trunk.*", "zc.*.pbx.did.*", "zc.*.pbx.dialing.*", "zc.*.pbx.routing.*", "zc.*.pbx.group.*"]).catch((e) => app.log.warn({ err: e }, "could not ensure JetStream stream ZC_PBX"));
  // Callback requests from the public API (ADR 0028); integrations turns them into webhooks.
  await bus.ensureStream("callback", CALLBACK_SUBJECTS).catch((e) => app.log.warn({ err: e }, "could not ensure JetStream stream ZC_CALLBACK"));
}

if (cfg.nats) {
  // ADR 0026: the voice agent reads published AI agents from NATS; copy them again in case the bucket was lost.
  syncPublishedAgents(db, bus, app.log)
    .then((n) => n && app.log.info(`copied ${n} published AI agent(s) to NATS`))
    .catch((e) => app.log.warn({ err: e }, "could not copy published AI agents to NATS"));
}

if (cfg.bootstrapAdmin) {
  const b = cfg.bootstrapAdmin;
  const h = await hashPassword(b.password);
  const r = await db.platform((c) => c.query("SELECT auth_bootstrap_admin($1, $2, $3) AS created", [b.email, b.name, h]));
  if (r.rows[0]?.created) app.log.info(`created first platform admin ${b.email}`);
}

// Call rules (032): quota/fraud alerts and blocks raised by the CDR trigger -> NATS.
const callPolicy = new CallPolicyForwarder(cfg.db, db, bus, { warn: (o, m) => app.log.warn(o, m) });
await callPolicy.start();

// P3-05: seal audit rows every minute, check every chain once a night (ADR 0027).
const checkHour = Number(process.env.AUDIT_CHECK_HOUR ?? "2");
const auditKeeper = new AuditKeeper(db, bus, { info: (m) => app.log.info(m), warn: (o, m) => app.log.warn(o, m) }, {
  checkHour: Number.isInteger(checkHour) && checkHour >= 0 && checkHour < 24 ? checkHour : 2,
});
auditKeeper.start();

// P2-18: nightly AI evaluation report, only when AI_EVAL_NIGHTLY_HOUR (0-23, appliance local time) is set.
const evalHour = process.env.AI_EVAL_NIGHTLY_HOUR;
let evalNightly: EvalNightly | null = null;
if (evalHour !== undefined && evalHour !== "") {
  const h = Number(evalHour);
  if (Number.isInteger(h) && h >= 0 && h < 24) {
    const elog = { info: (m: string) => app.log.info(m), warn: (o: unknown, m: string) => app.log.warn(o as object, m) };
    evalNightly = new EvalNightly(evalRunner({ db, bus, issuer }, elog), db, bus, h, elog);
    evalNightly.start();
  } else app.log.warn(`AI_EVAL_NIGHTLY_HOUR=${evalHour} is not an hour (0-23): nightly AI evaluations are off`);
}

// P6-06: daily data retention per store at PRIVACY_RETENTION_HOUR (default 3, appliance local time). Companies
// that set no period are not touched; 'report' stores are only counted.
const retention = new RetentionKeeper(db, retentionHour(), { info: (m) => app.log.info(m), warn: (o, m) => app.log.warn(o as object, m) });
retention.start();

const shutdown = async () => {
  retention.stop();
  evalNightly?.stop();
  auditKeeper.stop();
  live.stop();
  await callPolicy.stop();
  await app.close();
  await Promise.allSettled([bus.close(), sessions.close(), db.close()]);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: cfg.port, host: cfg.host });
