"""Optional: a simulated call against a running services/ai-gateway (its offline mock provider).

    cd services/ai-gateway && go run ./cmd/devtoken -init dev-keys
    AUTH_JWKS_FILE=dev-keys/jwks.json AI_GATEWAY_ENABLE_MOCK_PROVIDER=1 go run ./cmd/ai-gateway &
    AI_GATEWAY_TEST_URL=http://127.0.0.1:8091 SERVICE_SIGNING_KEY_FILE=../ai-gateway/dev-keys/private.key \\
      python -m pytest tests/test_live_gateway.py
"""

from __future__ import annotations

import os

import pytest

from tests.harness import make_agent, make_call
from voice_agent.auth import Ed25519Minter
from voice_agent.brain import GatewayBrain

URL = os.environ.get("AI_GATEWAY_TEST_URL")
KEY = os.environ.get("SERVICE_SIGNING_KEY_FILE")

pytestmark = [pytest.mark.asyncio, pytest.mark.skipif(not (URL and KEY), reason="needs a running ai-gateway")]


async def test_call_through_real_gateway():
    brain = GatewayBrain(URL or "", Ed25519Minter.from_file(KEY or ""))
    # The mock fills a required enum with its first value. Advertise a deliberately
    # invalid outcome so the real gateway rejects the space in the identifier.
    # End the tool round after that denial to exercise the silent-turn handoff.
    agent = make_agent(outcomes={"invalid outcome": {"type": "hangup"}}, max_tool_rounds=0)
    c = make_call(brain=brain, agent=agent)  # type: ignore[arg-type]
    try:
        c.start()
        await c.caller.wait_agent_spoke_then_quiet(300)
        await c.caller.say("where is my parcel")
        await c.caller.wait_until(lambda: any(s.startswith("mock reply") for s in c.spoken()), timeout=15)
        # The mock proposes a tool the caller names with arguments that fail end_call's schema: the gateway
        # denies it, and the runtime hands over instead of leaving the caller in silence.
        await c.caller.say("please end_call now")
        r = await c.result(timeout=20)
        assert c.events.of("tool_denied")[0]["data"]["tool"] == "end_call"
        assert c.session.tools_called == 0
        assert (r.outcome, r.handoff_reason) == ("handoff", "low_confidence")
    finally:
        await c.close()
        await brain.close()
