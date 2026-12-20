"""Service entry point: configuration from the environment (ADR 0001), then HTTP + WS + NATS."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import secrets
import signal
from typing import Any

from aiohttp import web

from .agents import AgentCatalog, Profile
from .auth import Ed25519Minter, JwtVerifier, MediaTokens, StaticToken
from .brain import GatewayBrain, Reply, ScriptedBrain
from .events import LogSink, NatsCallControl, NatsSink, RecordingCallControl
from .features import FeatureGate
from .manager import SessionManager
from .providers import ProviderRegistry
from .registry import Registry
from .server import App, subscribe_commands
from .session import Deps
from .surveys import SurveyClient
from .testcall import TestCalls
from .tools import ToolRunner

DEV_AGENTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config", "agents.dev.json")
log = logging.getLogger("voice_agent")


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


async def amain() -> None:
    logging.basicConfig(level=env("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    catalog = AgentCatalog.load(env("VOICE_AGENT_AGENTS_FILE", DEV_AGENTS))

    if env("SERVICE_SIGNING_KEY_FILE"):
        # own 60 s tokens (ADR 0025); the gateway binds this key to service:voice-agent
        tokens: Any = Ed25519Minter.from_file(env("SERVICE_SIGNING_KEY_FILE"), kid=env("SERVICE_SIGNING_KEY_ID", "dev"))
    elif env("AI_GATEWAY_URL"):
        raise SystemExit("AI_GATEWAY_URL is set but SERVICE_SIGNING_KEY_FILE is not: the voice agent signs its own tokens")
    else:
        tokens = StaticToken(None)  # no gateway: offline demo brain, nothing to sign for

    gate = None
    if env("AI_GATEWAY_URL"):
        brain: Any = GatewayBrain(env("AI_GATEWAY_URL"), tokens)
        if env("VOICE_AGENT_FEATURE_CHECK", "1") != "0":
            # ADR 0024: no AI session when the switch is off or the gateway is down; callers go to people
            gate = FeatureGate(env("AI_GATEWAY_URL"), tokens,
                               timeout_s=float(env("VOICE_AGENT_FEATURE_CHECK_TIMEOUT_S", "1.5")))
    else:
        log.warning("AI_GATEWAY_URL is not set: using a scripted stand-in model (development only)")
        brain = ScriptedBrain(default="This is a test agent without an AI model. I'll connect you to a colleague.",
                              rules=[(r".", Reply("I'll connect you to a colleague."))])

    secret = env("VOICE_MEDIA_SECRET")
    if len(secret) < 16:
        log.warning("VOICE_MEDIA_SECRET is not set (or under 16 characters): using a random per-process secret")
        secret = secrets.token_urlsafe(32)
    media_tokens = MediaTokens(secret.encode())

    nc = None
    if env("NATS_URL"):
        import nats

        nc = await nats.connect(env("NATS_URL"), user=env("NATS_APP_USER") or None,
                                password=env("NATS_APP_PASSWORD") or None, name="voice-agent",
                                max_reconnect_attempts=-1)
        sink: Any = NatsSink(nc)
        await sink.ensure_stream()
        calls: Any = NatsCallControl(nc)
    else:
        log.warning("NATS_URL is not set: events go to the log and call control is recorded only")
        sink, calls = LogSink(), RecordingCallControl()

    from .care import PROFILE, Clips
    catalog.profiles[PROFILE] = Profile(name=PROFILE, mode="speech_to_speech", s2s="openrouter_live", tts="care_clips")
    registry = ProviderRegistry(catalog.speech_providers, tokens)
    tool_runner = ToolRunner(tokens=tokens)
    # End-of-call satisfaction surveys (P1-03): answers and opt-outs live in the channels service.
    surveys = SurveyClient(env("VOICE_AGENT_CHANNELS_URL"), tokens) if env("VOICE_AGENT_CHANNELS_URL") else None

    def deps_for(profile: Profile) -> Deps:
        if profile.name == PROFILE:
            return Deps(brain=brain, recognizer=None, synthesizer=Clips(), events=sink,
                        calls=calls, tools=tool_runner, s2s=tokens, surveys=surveys)
        s2s = registry.get(profile.s2s) if profile.mode == "speech_to_speech" and profile.s2s else None
        stt = None if s2s else registry.get(profile.stt)
        tts = registry.get(profile.tts)
        return Deps(brain=brain, recognizer=stt, synthesizer=tts, events=sink, calls=calls, tools=tool_runner, s2s=s2s,
                    surveys=surveys)

    addr = env("VOICE_AGENT_ADDR", "127.0.0.1:8101")
    host, _, port = addr.rpartition(":")
    manager = SessionManager(catalog, deps_for, media_tokens,
                             media_url=env("VOICE_AGENT_MEDIA_URL", f"ws://{host or '127.0.0.1'}:{port}/media/v1/streams"),
                             max_sessions=int(env("VOICE_AGENT_MAX_SESSIONS", "50")),
                             default_sample_rate=int(env("VOICE_AGENT_SAMPLE_RATE", "8000")), gate=gate)
    verifier = None
    if env("AUTH_JWKS_FILE") or env("AUTH_JWKS_URL"):
        verifier = JwtVerifier("voice-agent", jwks_file=env("AUTH_JWKS_FILE") or None,
                               jwks_url=env("AUTH_JWKS_URL") or None)
    dev_auth = env("VOICE_AGENT_DEV_INSECURE_AUTH") == "1"
    if dev_auth:
        log.warning("VOICE_AGENT_DEV_INSECURE_AUTH=1: REST calls without a token are treated as platform admin")
    # Test calls from the console (P2-04): the same executor rules as the registry's agents.
    test_prepare = Registry(catalog, knowledge_url=env("VOICE_AGENT_KNOWLEDGE_URL", "http://127.0.0.1:8102"),
                            integrations_url=env("VOICE_AGENT_INTEGRATIONS_URL", "http://127.0.0.1:8095")).prepare
    tests = TestCalls(catalog, brain, tool_runner, prepare=test_prepare,
                      speed=float(env("VOICE_AGENT_TEST_CALL_SPEED", "3")))
    app = App(manager, verifier=verifier, dev_insecure_auth=dev_auth,
              ready=lambda: nc is None or nc.is_connected, tests=tests)
    sub = await subscribe_commands(nc, manager) if nc else None
    durable = None
    if nc and env("VOICE_AGENT_DURABLE", "1") != "0":
        # P2-07: checkpoints in the zc_voice_sessions bucket; sessions of a runtime that died are handed over
        from .durable import Durable, NatsStore

        store = NatsStore(nc)
        try:
            await store.open()
            durable = Durable(store, sink, lambda: list(manager.live.values()),
                              stale_s=float(env("VOICE_AGENT_DURABLE_STALE_S", "3")))
            await durable.start()
            manager.durable = durable
        except Exception as e:  # JetStream missing: calls still work, a crash just loses the brief
            log.error("durable sessions are off (%s): a crash will hand callers over without a brief", e)
            durable = None
    agents_registry = None
    if nc and env("VOICE_AGENT_REGISTRY", "1") != "0":
        # ADR 0026: agents companies publish in the console, from the NATS bucket web-admin writes
        agents_registry = Registry(catalog, knowledge_url=env("VOICE_AGENT_KNOWLEDGE_URL", "http://127.0.0.1:8102"),
                                   integrations_url=env("VOICE_AGENT_INTEGRATIONS_URL", "http://127.0.0.1:8095"))
        try:
            await agents_registry.start(nc)
        except Exception as e:  # JetStream missing: the file's agents still work
            log.error("could not watch the AI agent registry (%s); only the file's agents are available", e)
            agents_registry = None

    runner = web.AppRunner(app.app)
    await runner.setup()
    await web.TCPSite(runner, host or "127.0.0.1", int(port)).start()
    log.info("voice-agent listening on %s (media %s)", addr, manager.media_url)

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop.set)
    await stop.wait()
    log.info("shutting down: draining %d live sessions", len(manager.live))
    if sub:
        await sub.unsubscribe()
    if agents_registry:
        await agents_registry.stop()
    await tests.close()
    await manager.drain(float(env("VOICE_AGENT_DRAIN_SECONDS", "5")))
    if durable:
        await durable.stop()
    await runner.cleanup()
    await registry.close()
    if surveys:
        await surveys.close()
    await tool_runner.close()
    if isinstance(brain, GatewayBrain):
        await brain.close()
    if nc:
        await nc.drain()


def main() -> None:
    asyncio.run(amain())


if __name__ == "__main__":
    main()
