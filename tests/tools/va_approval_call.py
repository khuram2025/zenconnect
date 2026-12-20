"""AI agent conversations that need a supervisor's approval (build plan P3-04, ADR 0023 section 4).

Runs inside the voice-agent container (tests/phase2c_test.sh pipes it to `python -`), like va_action_call.py:
the real AI gateway (mock model, the shipped policy) decides; only the phone line and the supervisor are
simulated. The caller is identified by the IVR (facts identity.verified and otp_verified), and asks for
issue_refund with an amount over 100, which the policy sends to a supervisor (effect approve).

    python - <tenant_id> <caller_phone>   -> one JSON line on stdout

Three conversations:
  approve  the supervisor approves after about a second; the refund runs; time from request to result
  refuse   the supervisor refuses; the refund does not run and the agent says so
  expire   nobody answers (timeout shortened to 3 s); the refund does not run and the caller goes to a person
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid

from voice_agent import session as session_mod
from voice_agent.agents import AgentCatalog
from voice_agent.auth import Ed25519Minter
from voice_agent.brain import GatewayBrain
from voice_agent.events import MemorySink, RecordingCallControl
from voice_agent.providers.sim import SimRecognizer, ToneSynthesizer
from voice_agent.session import Deps, SessionInfo, VoiceSession
from voice_agent.simcall import SimLine
from voice_agent.tools import ToolRunner

FACTS = {"identity": {"verified": True, "otp_verified": True}}


async def one(tenant: str, phone: str, amount: int, decide: bool | None) -> dict:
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
    calls = RecordingCallControl()
    deps = Deps(brain=brain, recognizer=SimRecognizer(line.bus), synthesizer=ToneSynthesizer(), events=events,
                calls=calls, tools=runner)
    call_id = str(uuid.uuid4())
    info = SessionInfo(f"p2c-{call_id[:8]}", tenant, call_id, "support", caller_number=phone, facts=FACTS)
    session = VoiceSession(info, agent, profile, line.transport, deps)
    caller = line.caller
    steps: list[str] = []
    t0 = time.monotonic()
    requested_at = decided_at = done_at = None

    def step(s: str) -> None:
        steps.append(f"{time.monotonic() - t0:5.1f}s {s}")

    def of(kind: str) -> list[dict]:
        return [e for e in events.events if e["type"].rsplit(".", 1)[-1] == kind]

    caller.start()
    task = asyncio.ensure_future(session.run())
    try:
        await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        step("greeting heard")
        await caller.say(f"issue_refund {amount}")
        await caller.wait_until(lambda: bool(of("approval_requested")) or bool(of("tool_denied")), timeout=20)
        requested_at = time.monotonic()
        step("approval requested" if of("approval_requested") else "denied before approval")
        pending = session.snapshot()["pending_approvals"]
        if decide is not None and pending:
            await asyncio.sleep(1.0)  # the supervisor reads the card
            decided_at = time.monotonic()
            r = session.approve(pending[0]["approval_id"], decide, by="p2c-supervisor", role="supervisor")
            step(f"supervisor {'approved' if decide else 'refused'}: {r}")
            await caller.wait_until(lambda: bool(of("tool_called")) or bool(of("approval_decided")) and not decide,
                                    timeout=20)
            done_at = time.monotonic()
            step("refund ran" if of("tool_called") else "refund not run")
            await caller.wait_agent_spoke_then_quiet(400, timeout=20)
        elif decide is None:
            await asyncio.wait_for(task, 30)
            step("session ended")
    except TimeoutError:
        step("timed out")
    finally:
        if not task.done():
            caller.hangup()
        try:
            await asyncio.wait_for(task, 15)
        except (TimeoutError, Exception) as e:
            step(f"session end: {type(e).__name__}")
        await caller.stop()
        await runner.close()
        await brain.close()

    r = session.result
    keep = ("tool_called", "tool_failed", "tool_denied", "approval_requested", "approval_decided", "approval_expired",
            "handoff_requested")
    return {
        "call_id": call_id,
        "steps": steps,
        "approval_to_result_ms": int((done_at - decided_at) * 1000) if done_at and decided_at else None,
        "request_to_result_ms": int((done_at - requested_at) * 1000) if done_at and requested_at else None,
        "events": [{"type": e["type"].rsplit(".", 1)[-1], "data": e["data"]} for e in events.events
                   if e["type"].rsplit(".", 1)[-1] in keep],
        "tool_results": [{"name": m.get("name"), "content": json.loads(m["content"])} for m in session.history
                         if m.get("role") == "tool"],
        "result": None if r is None else {"outcome": r.outcome, "handoff_reason": r.handoff_reason,
                                          "handoff_queue": r.handoff_queue},
        "transfers": [c.get("target") for c in calls.commands],
        "transcript": [f"{e['role']}: {e['text']}" for e in session.transcript][:20],
    }


async def run(tenant: str, phone: str) -> dict:
    out = {"approve": await one(tenant, phone, 250, True), "refuse": await one(tenant, phone, 300, False)}
    session_mod.APPROVAL_TIMEOUT_S = 3.0
    out["expire"] = await one(tenant, phone, 400, None)
    return out


if __name__ == "__main__":
    print(json.dumps(asyncio.run(run(sys.argv[1], sys.argv[2])), ensure_ascii=False))
