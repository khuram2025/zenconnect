"""An AI agent call the agent resolves, then asks for a satisfaction score (build plan P1-03).

Runs inside the voice-agent container (tests/phase2k_test.sh pipes it to `python -`), like va_handover_call.py:
the real AI gateway (mock model, the shipped policy) decides, and the real channels service answers "may we ask
this caller?" and stores the score, with the voice agent's own service token. Only the phone line is simulated.
The agent is "support" from the agents file with its survey switched on for this call.

    python - <tenant_id> <caller_phone> <spoken answer>   -> one JSON line on stdout

The caller says "end_call resolved" (the mock model calls end_call), hears the question and says the answer.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import sys
import time
import uuid

from voice_agent.agents import AgentCatalog, Survey
from voice_agent.auth import Ed25519Minter
from voice_agent.brain import GatewayBrain
from voice_agent.events import MemorySink, RecordingCallControl
from voice_agent.providers.sim import SimRecognizer, ToneSynthesizer
from voice_agent.session import Deps, SessionInfo, VoiceSession
from voice_agent.simcall import SimLine
from voice_agent.surveys import SurveyClient
from voice_agent.tools import ToolRunner


async def run(tenant: str, phone: str, answer: str) -> dict:
    catalog = AgentCatalog.load(os.environ["VOICE_AGENT_AGENTS_FILE"])
    agent = catalog.agent(tenant, "support")
    assert agent is not None, "no support agent"
    # Only the "resolved" outcome, so that the mock model's end_call (first enum value) resolves the call.
    agent = dataclasses.replace(agent, survey=Survey(enabled=True),
                                outcomes={k: v for k, v in agent.outcomes.items() if k == "resolved"})
    profile = catalog.profile("dev_sim")
    tokens = Ed25519Minter.from_file(os.environ["SERVICE_SIGNING_KEY_FILE"],
                                     kid=os.environ.get("SERVICE_SIGNING_KEY_ID", "voice-agent"))
    brain = GatewayBrain(os.environ["AI_GATEWAY_URL"], tokens)
    runner = ToolRunner(tokens=tokens)
    surveys = SurveyClient(os.environ["VOICE_AGENT_CHANNELS_URL"], tokens)
    memory = MemorySink()
    calls = RecordingCallControl()
    line = SimLine(sample_rate=8000, speed=1.0)
    deps = Deps(brain=brain, recognizer=SimRecognizer(line.bus), synthesizer=ToneSynthesizer(),
                events=memory, calls=calls, tools=runner, surveys=surveys)
    call_id = str(uuid.uuid4())
    info = SessionInfo(f"p2k-{call_id[:8]}", tenant, call_id, "support", caller_number=phone)
    session = VoiceSession(info, agent, profile, line.transport, deps)
    caller = line.caller
    steps: list[str] = []
    t0 = time.monotonic()

    def step(s: str) -> None:
        steps.append(f"{time.monotonic() - t0:5.1f}s {s}")

    def asked() -> bool:
        return any(e.get("survey") for e in session.transcript if e["role"] == "agent")

    caller.start()
    task = asyncio.ensure_future(session.run())
    try:
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        step("greeting heard")
        await caller.say("end_call resolved")
        await caller.wait_until(lambda: asked() or task.done(), timeout=20)
        step("survey question asked" if asked() else "call ended without a question")
        if asked():
            await caller.wait_agent_spoke_then_quiet(400, timeout=20)
            await caller.say(answer)
            step(f"caller answered: {answer}")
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
        await surveys.close()
        await runner.close()
        await brain.close()

    r = session.result
    ended = [e for e in memory.events if e["type"].rsplit(".", 1)[-1] == "ended"]
    return {
        "call_id": call_id,
        "steps": steps,
        "asked": asked(),
        "result": None if r is None else {"outcome": r.outcome, "flow_outcome": r.flow_outcome},
        "ended": ended[0]["data"] if ended else None,
        "hangup": calls.commands[-1].get("target") if calls.commands else None,
        "transcript": [f"{e['role']}: {e['text']}" for e in session.transcript][:20],
    }


if __name__ == "__main__":
    print(json.dumps(asyncio.run(run(sys.argv[1], sys.argv[2], sys.argv[3])), ensure_ascii=False))
