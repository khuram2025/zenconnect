"""One AI agent conversation that runs a read action and a write action (build plan P0-07, ADR 0023).

Runs inside the voice-agent container (tests/phase1m_test.sh pipes it to `python -`), so it uses that
container's agents file, service key and network: the real AI gateway (mock model), the real integrations
service and whatever it reaches. Only the phone line is simulated (voice_agent.simcall): the caller's words
go to the session through the simulated recogniser, the agent speaks test tones.

    python - <tenant_id> <caller_phone>   -> one JSON line on stdout

The caller asks for crm_lookup_contact (read, allowed), then create_ticket (write, needs confirmation) and
presses 1 when the agent asks to confirm.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid

from voice_agent.agents import AgentCatalog
from voice_agent.auth import Ed25519Minter
from voice_agent.brain import GatewayBrain
from voice_agent.events import MemorySink, RecordingCallControl
from voice_agent.providers.sim import SimRecognizer, ToneSynthesizer
from voice_agent.session import Deps, SessionInfo, VoiceSession
from voice_agent.simcall import SimLine
from voice_agent.tools import ToolRunner


async def run(tenant: str, phone: str) -> dict:
    catalog = AgentCatalog.load(os.environ["VOICE_AGENT_AGENTS_FILE"])
    agent = catalog.agent(tenant, "support")
    assert agent is not None, "no support agent"
    profile = catalog.profile("dev_sim")
    tokens = Ed25519Minter.from_file(os.environ["SERVICE_SIGNING_KEY_FILE"],
                                     kid=os.environ.get("SERVICE_SIGNING_KEY_ID", "voice-agent"))
    brain = GatewayBrain(os.environ["AI_GATEWAY_URL"], tokens)
    runner = ToolRunner(tokens=tokens)
    line = SimLine(sample_rate=8000, speed=1.0)
    events = MemorySink()
    deps = Deps(brain=brain, recognizer=SimRecognizer(line.bus), synthesizer=ToneSynthesizer(), events=events,
                calls=RecordingCallControl(), tools=runner)
    call_id = str(uuid.uuid4())
    info = SessionInfo(f"p1m-{call_id[:8]}", tenant, call_id, "support", caller_number=phone)
    session = VoiceSession(info, agent, profile, line.transport, deps)
    caller = line.caller
    steps: list[str] = []
    t0 = time.monotonic()

    def step(s: str) -> None:
        steps.append(f"{time.monotonic() - t0:5.1f}s {s}")

    caller.start()
    task = asyncio.ensure_future(session.run())
    confirm_asked = False
    try:
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        step("greeting heard")
        await caller.say(f"crm_lookup_contact {phone}")
        await caller.wait_until(lambda: bool(events.of("tool_called")) or bool(events.of("tool_failed")), timeout=20)
        step("read action done")
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        await caller.say("create_ticket printer")
        await caller.wait_until(lambda: session._awaiting is not None and session._awaiting.kind == "confirm",
                                timeout=20)
        confirm_asked = True
        step("agent asked to confirm")
        await caller.wait_agent_spoke_then_quiet(300, timeout=20)
        caller.press("1")
        step("caller pressed 1")
        await caller.wait_until(lambda: len(events.of("tool_called")) + len(events.of("tool_failed")) >= 2, timeout=20)
        step("write action done")
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
    except TimeoutError:
        step("timed out")
    finally:
        caller.hangup()
        try:
            await asyncio.wait_for(task, 15)
        except (TimeoutError, Exception) as e:  # report, don't hide, a session that did not end
            step(f"session end: {type(e).__name__}")
        await caller.stop()
        await runner.close()
        await brain.close()

    tool_msgs = [{"name": m.get("name"), "content": json.loads(m["content"])} for m in session.history
                 if m.get("role") == "tool"]
    keep = ("tool_called", "tool_failed", "tool_denied", "approval_requested")
    return {
        "call_id": call_id,
        "confirm_asked": confirm_asked,
        "steps": steps,
        "events": [{"type": e["type"], "data": e["data"]} for e in events.events
                   if e["type"].rsplit(".", 1)[-1] in keep],
        "tool_results": tool_msgs,
        "transcript": [f"{e['role']}: {e['text']}" for e in session.transcript][:20],
    }


if __name__ == "__main__":
    out = asyncio.run(run(sys.argv[1], sys.argv[2]))
    print(json.dumps(out, ensure_ascii=False))
