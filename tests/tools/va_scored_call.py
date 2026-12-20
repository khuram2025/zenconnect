"""An AI agent call the AI resolves itself, published to the real bus (migration 100: AI-handled conversations scored).

Runs inside the voice-agent container (tests/phase2t_test.sh pipes it to `python -`), like va_handover_call.py: the
real AI gateway (mock model, the shipped policy) answers; only the phone line is simulated. Events go to the real
bus (JetStream ZC_VOICE), so conv-intel builds and scores the conversation exactly as for a live call.

    python - <tenant_id> <caller_phone>   -> one JSON line on stdout

The caller asks about an order, then says "end_call resolved"; the agent keeps only its "resolved" outcome so that
the mock model's end_call (first enum value) resolves the call.
"""

from __future__ import annotations

import asyncio
import dataclasses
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


class Tee:
    """Events to memory (for this script's report) and to the bus (for conv-intel)."""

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
    agent = dataclasses.replace(agent, outcomes={k: v for k, v in agent.outcomes.items() if k == "resolved"})
    profile = catalog.profile("dev_sim")
    tokens = Ed25519Minter.from_file(os.environ["SERVICE_SIGNING_KEY_FILE"],
                                     kid=os.environ.get("SERVICE_SIGNING_KEY_ID", "voice-agent"))
    brain = GatewayBrain(os.environ["AI_GATEWAY_URL"], tokens)
    runner = ToolRunner(tokens=tokens)
    nc = await nats.connect(os.environ["NATS_URL"], user=os.environ.get("NATS_APP_USER") or None,
                            password=os.environ.get("NATS_APP_PASSWORD") or None, name="zc-test-p2t")
    memory = MemorySink()
    calls = RecordingCallControl()
    line = SimLine(sample_rate=8000, speed=1.0)
    deps = Deps(brain=brain, recognizer=SimRecognizer(line.bus), synthesizer=ToneSynthesizer(),
                events=Tee(memory, NatsSink(nc)), calls=calls, tools=runner)
    call_id = str(uuid.uuid4())
    info = SessionInfo(f"p2t-{call_id[:8]}", tenant, call_id, "support", caller_number=phone)
    session = VoiceSession(info, agent, profile, line.transport, deps)
    caller = line.caller
    steps: list[str] = []
    t0 = time.monotonic()

    def step(s: str) -> None:
        steps.append(f"{time.monotonic() - t0:5.1f}s {s}")

    caller.start()
    task = asyncio.ensure_future(session.run())
    try:
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        step("greeting heard")
        await caller.say("Hello, where is my order 4411?")
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        step("agent answered")
        await caller.say("end_call resolved")
        await asyncio.wait_for(task, 30)
        step("call ended")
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
    ended = [e for e in memory.events if e["type"].rsplit(".", 1)[-1] == "ended"]
    return {
        "call_id": call_id,
        "session_id": info.session_id,
        "steps": steps,
        "result": None if r is None else {"outcome": r.outcome, "flow_outcome": r.flow_outcome},
        "ended": ended[0]["data"] if ended else None,
        "utterances": len([e for e in memory.events if e["type"].endswith(".utterance")]),
        "transcript": [f"{e['role']}: {e['text']}" for e in session.transcript][:20],
    }


if __name__ == "__main__":
    print(json.dumps(asyncio.run(run(sys.argv[1], sys.argv[2])), ensure_ascii=False))
