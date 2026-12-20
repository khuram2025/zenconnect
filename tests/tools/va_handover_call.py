"""An AI agent conversation that ends in a handover to a person, with the brief (build plan P2-06, ADR 0011 s5).

Runs inside the voice-agent container (tests/phase2f_test.sh pipes it to `python -`), like va_action_call.py:
the real AI gateway (mock model, the shipped policy) decides and the real integrations service runs the read
action; only the phone line is simulated. Events go to the real bus (JetStream ZC_VOICE) as well as to memory,
so web-admin's live view receives voice.handoff_requested exactly as from a live call. The transfer itself is
recorded, not sent to pbx-control (there is no real call leg); the test enqueues the call with the ACD itself,
using the enqueue parameters the agent asked for.

    python - <tenant_id> <caller_phone>   -> one JSON line on stdout

The caller was verified by the IVR (facts identity.verified, otp_verified, method). They ask for
crm_lookup_contact (read, runs), then create_ticket (needs their yes; they press 2 = no), then ask for a person.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid
from typing import Any

from voice_agent.agents import AgentCatalog
from voice_agent.auth import Ed25519Minter
from voice_agent.brain import GatewayBrain
from voice_agent.events import MemorySink, NatsSink, RecordingCallControl
from voice_agent.providers.sim import SimRecognizer, ToneSynthesizer
from voice_agent.session import Deps, SessionInfo, VoiceSession
from voice_agent.simcall import SimLine
from voice_agent.tools import ToolRunner

FACTS = {"identity": {"verified": True, "otp_verified": True, "method": "one-time code"}}


class Tee:
    """Events to memory (for this script's report) and to the bus (for web-admin and reporting)."""

    def __init__(self, *sinks: Any):
        self.sinks = sinks

    async def publish(self, tenant_id: str, event: str, data: dict[str, Any], *, correlation_id: str | None,
                      subject: str | None = None) -> None:
        for s in self.sinks:
            await s.publish(tenant_id, event, data, correlation_id=correlation_id, subject=subject)


async def run(tenant: str, phone: str) -> dict:
    import nats

    catalog = AgentCatalog.load(os.environ["VOICE_AGENT_AGENTS_FILE"])
    agent = catalog.agent(tenant, "support")
    assert agent is not None, "no support agent"
    profile = catalog.profile("dev_sim")
    tokens = Ed25519Minter.from_file(os.environ["SERVICE_SIGNING_KEY_FILE"],
                                     kid=os.environ.get("SERVICE_SIGNING_KEY_ID", "voice-agent"))
    brain = GatewayBrain(os.environ["AI_GATEWAY_URL"], tokens)
    runner = ToolRunner(tokens=tokens)
    nc = await nats.connect(os.environ["NATS_URL"], user=os.environ.get("NATS_APP_USER") or None,
                            password=os.environ.get("NATS_APP_PASSWORD") or None, name="zc-test-p2f")
    memory = MemorySink()
    calls = RecordingCallControl()
    line = SimLine(sample_rate=8000, speed=1.0)
    deps = Deps(brain=brain, recognizer=SimRecognizer(line.bus), synthesizer=ToneSynthesizer(),
                events=Tee(memory, NatsSink(nc)), calls=calls, tools=runner)
    call_id = str(uuid.uuid4())
    info = SessionInfo(f"p2f-{call_id[:8]}", tenant, call_id, "support", caller_number=phone, facts=FACTS)
    session = VoiceSession(info, agent, profile, line.transport, deps)
    caller = line.caller
    steps: list[str] = []
    t0 = time.monotonic()

    def step(s: str) -> None:
        steps.append(f"{time.monotonic() - t0:5.1f}s {s}")

    def of(kind: str) -> list[dict]:
        return [e for e in memory.events if e["type"].rsplit(".", 1)[-1] == kind]

    caller.start()
    task = asyncio.ensure_future(session.run())
    try:
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        step("greeting heard")
        await caller.say(f"crm_lookup_contact {phone}")
        await caller.wait_until(lambda: bool(of("tool_called")) or bool(of("tool_failed")), timeout=20)
        step("read action done")
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        await caller.say("create_ticket printer")
        await caller.wait_until(lambda: session._awaiting is not None and session._awaiting.kind == "confirm",
                                timeout=20)
        await caller.wait_agent_spoke_then_quiet(300, timeout=20)
        caller.press("2")
        step("caller said no to the ticket")
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        await caller.say("I want to speak to a person please")
        step("caller asked for a person")
        await asyncio.wait_for(task, 30)
        step("handed over")
    except TimeoutError:
        step("timed out")
    finally:
        if not task.done():
            caller.hangup()
        try:
            await asyncio.wait_for(task, 15)
        except (TimeoutError, Exception) as e:  # noqa: BLE001  report a session that did not end
            step(f"session end: {type(e).__name__}")
        await caller.stop()
        await runner.close()
        await brain.close()
        await nc.drain()

    r = session.result
    hand = of("handoff_requested")
    return {
        "call_id": call_id,
        "session_id": info.session_id,
        "steps": steps,
        "brief": hand[0]["data"] if hand else None,
        "result": None if r is None else {"outcome": r.outcome, "handoff_reason": r.handoff_reason,
                                          "handoff_queue": r.handoff_queue},
        "transfers": calls.commands,
        "transcript": [f"{e['role']}: {e['text']}" for e in session.transcript][:20],
    }


if __name__ == "__main__":
    print(json.dumps(asyncio.run(run(sys.argv[1], sys.argv[2])), ensure_ascii=False))
