import { loadConfig } from "./config.js";
import { Db } from "./lib/db.js";
import { MemorySessions, ValkeySessions } from "./auth/sessions.js";
import { TokenIssuer } from "./auth/jwt.js";
import { Bus } from "./events/bus.js";
import { LiveHub } from "./live/hub.js";
import { buildApp } from "./app.js";
import { hashPassword } from "./auth/password.js";
import { CallPolicyForwarder } from "./live/call-policy.js";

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
if (cfg.liveSimulator) app.log.warn("LIVE_SIMULATOR=1: wallboard and agent desktop use simulated calls");

if (cfg.nats) {
  // Owned by pbx-provisioner; created here only if missing. Never pbx.cmd.* (ADR 0003 §2, ADR 0004 §1).
  await bus.ensureStream("pbx", ["zc.*.pbx.extension.*", "zc.*.pbx.trunk.*", "zc.*.pbx.did.*", "zc.*.pbx.dialing.*", "zc.*.pbx.routing.*", "zc.*.pbx.group.*"]).catch((e) => app.log.warn({ err: e }, "could not ensure JetStream stream ZC_PBX"));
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

const shutdown = async () => {
  live.stop();
  await callPolicy.stop();
  await app.close();
  await Promise.allSettled([bus.close(), sessions.close(), db.close()]);
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: cfg.port, host: cfg.host });
