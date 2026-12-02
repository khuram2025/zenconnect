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
from .manager import SessionManager
from .providers import ProviderRegistry
from .server import App, subscribe_commands
from .session import Deps
from .tools import ToolRunner

DEV_AGENTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config", "agents.dev.json")
log = logging.getLogger("voice_agent")


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


async def amain() -> None:
    logging.basicConfig(level=env("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    catalog = AgentCatalog.load(env("VOICE_AGENT_AGENTS_FILE", DEV_AGENTS))

    if env("SERVICE_SIGNING_KEY_FILE"):
        tokens: Any = Ed25519Minter.from_file(env("SERVICE_SIGNING_KEY_FILE"), kid=env("SERVICE_SIGNING_KEY_ID", "dev"))
    else:
        tokens = StaticToken(env("AI_GATEWAY_TOKEN"))

    if env("AI_GATEWAY_URL"):
        brain: Any = GatewayBrain(env("AI_GATEWAY_URL"), tokens)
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

    registry = ProviderRegistry(catalog.speech_providers, tokens)
    tool_runner = ToolRunner(tokens=tokens)

    def deps_for(profile: Profile) -> Deps:
        s2s = registry.get(profile.s2s) if profile.mode == "speech_to_speech" and profile.s2s else None
        stt = None if s2s else registry.get(profile.stt)
        tts = registry.get(profile.tts)
        return Deps(brain=brain, recognizer=stt, synthesizer=tts, events=sink, calls=calls, tools=tool_runner, s2s=s2s)

    addr = env("VOICE_AGENT_ADDR", "127.0.0.1:8101")
    host, _, port = addr.rpartition(":")
    manager = SessionManager(catalog, deps_for, media_tokens,
                             media_url=env("VOICE_AGENT_MEDIA_URL", f"ws://{host or '127.0.0.1'}:{port}/media/v1/streams"),
                             max_sessions=int(env("VOICE_AGENT_MAX_SESSIONS", "50")),
                             default_sample_rate=int(env("VOICE_AGENT_SAMPLE_RATE", "8000")))
    verifier = None
    if env("AUTH_JWKS_FILE") or env("AUTH_JWKS_URL"):
        verifier = JwtVerifier("voice-agent", jwks_file=env("AUTH_JWKS_FILE") or None,
                               jwks_url=env("AUTH_JWKS_URL") or None)
    dev_auth = env("VOICE_AGENT_DEV_INSECURE_AUTH") == "1"
    if dev_auth:
        log.warning("VOICE_AGENT_DEV_INSECURE_AUTH=1: REST calls without a token are treated as platform admin")
    app = App(manager, verifier=verifier, dev_insecure_auth=dev_auth,
              ready=lambda: nc is None or nc.is_connected)
    sub = await subscribe_commands(nc, manager) if nc else None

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
    await manager.drain(float(env("VOICE_AGENT_DRAIN_SECONDS", "30")))
    await runner.cleanup()
    await registry.close()
    await tool_runner.close()
    if isinstance(brain, GatewayBrain):
        await brain.close()
    if nc:
        await nc.drain()


def main() -> None:
    asyncio.run(amain())


if __name__ == "__main__":
    main()
