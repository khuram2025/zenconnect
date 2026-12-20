// Entry point. Configuration comes from the environment (see .env.example).

import { CachedJwks } from "./auth/jwt.js";
import { serviceSigner } from "./auth/signer.js";
import { MemoryPublisher, NatsPublisher, type EventPublisher } from "./events/index.js";
import { GatewayFlowGenerator, MockFlowGenerator, type FlowGenerator } from "./generator/index.js";
import type { AssistantModel } from "./receptionist/assistant.js";
import { GatewayAssistantModel } from "./receptionist/gateway.js";
import { createApp } from "./server.js";
import { MemoryFlowStore } from "./store/memory.js";
import { PostgresFlowStore } from "./store/postgres.js";
import type { FlowStore } from "./store/types.js";

const env = process.env;
const log = (level: string, msg: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ level, msg, service: "ivr-studio", ...fields }));

async function main() {
  const port = Number(env.PORT ?? 8092);
  const host = env.HOST ?? "127.0.0.1";

  const devInsecureAuth = env.AUTH_MODE === "dev-insecure";
  if (devInsecureAuth && env.NODE_ENV === "production") throw new Error("AUTH_MODE=dev-insecure is refused when NODE_ENV=production");
  if (devInsecureAuth) log("warn", "AUTH_MODE=dev-insecure: requests without a token act as tenant_admin. Local development only.");
  const jwks = env.AUTH_JWKS_URL || env.AUTH_JWKS_FILE ? new CachedJwks({ url: env.AUTH_JWKS_URL || undefined, file: env.AUTH_JWKS_FILE || undefined }) : undefined;
  if (!jwks && !devInsecureAuth) throw new Error("Set AUTH_JWKS_URL (web-admin's /api/v1/auth/jwks.json) or AUTH_MODE=dev-insecure");

  let store: FlowStore;
  if (env.DATABASE_URL) {
    const size = Number(env.IVR_DB_POOL_SIZE ?? 5);
    if (!Number.isSafeInteger(size) || size < 1 || size > 100) throw new Error("IVR_DB_POOL_SIZE must be an integer from 1 to 100");
    store = new PostgresFlowStore(env.DATABASE_URL, size);
  } else {
    if (env.NODE_ENV === "production") throw new Error("DATABASE_URL is required in production");
    log("warn", "DATABASE_URL unset: flows are kept in memory and lost on restart.");
    store = new MemoryFlowStore();
  }

  let events: EventPublisher;
  if (env.NATS_URL) events = await NatsPublisher.connect({ url: env.NATS_URL, user: env.NATS_APP_USER, pass: env.NATS_APP_PASSWORD });
  else {
    log("warn", "NATS_URL unset: events are not published.");
    events = new MemoryPublisher();
  }

  const mock = new MockFlowGenerator();
  let generator: FlowGenerator = mock;
  let assistantModel: AssistantModel | undefined;
  if ((env.IVR_GENERATOR ?? "mock") === "gateway") {
    if (!env.AI_GATEWAY_URL) throw new Error("IVR_GENERATOR=gateway needs AI_GATEWAY_URL");
    if (!env.AI_GATEWAY_SIGNING_KEY) throw new Error("IVR_GENERATOR=gateway needs AI_GATEWAY_SIGNING_KEY (service-keys.sh)");
    const gw = {
      baseUrl: env.AI_GATEWAY_URL,
      route: env.AI_GATEWAY_ROUTE || "ivr-author",
      // Own 60 s tokens (ADR 0025); the gateway trusts ai-gateway-callers/ivr-studio.json for service:ivr-studio only.
      token: serviceSigner({
        seedHex: env.AI_GATEWAY_SIGNING_KEY ?? "",
        kid: env.AI_GATEWAY_SIGNING_KID || "ivr-studio",
        service: "ivr-studio",
        audience: "ai-gateway",
      }),
    };
    generator = new GatewayFlowGenerator(gw);
    assistantModel = new GatewayAssistantModel(gw);
  }

  const server = createApp({
    store,
    events,
    generator,
    fallbackGenerator: generator === mock ? undefined : mock,
    assistantModel,
    jwks,
    devInsecureAuth,
    log: (msg, f) => log("info", msg, f),
  });
  server.listen(port, host, () => log("info", "listening", { host, port, store: store.kind, generator: generator.name }));

  const stop = async () => {
    log("info", "shutting down");
    server.close();
    await Promise.allSettled([store.close(), events.close()]);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => {
  log("error", "startup failed", { error: (e as Error).message });
  process.exit(1);
});
