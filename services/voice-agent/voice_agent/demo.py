"""A simulated bilingual call, printed as a transcript with timings. No keys, GPU or other services.

    python -m voice_agent.demo            # stand-in model
    AI_GATEWAY_URL=http://127.0.0.1:8091 SERVICE_SIGNING_KEY_FILE=... python -m voice_agent.demo   # real gateway
"""

from __future__ import annotations

import asyncio
import os
import time

from .agents import AgentCatalog
from .auth import Ed25519Minter
from .brain import GatewayBrain, Reply, ScriptedBrain, ToolCall
from .events import MemorySink, RecordingCallControl
from .providers.sim import SimRecognizer, ToneSynthesizer
from .session import Deps, SessionInfo, VoiceSession
from .simcall import SimLine
from .tools import ToolRunner

DEV_AGENTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config", "agents.dev.json")
TENANT = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"


def stand_in_brain() -> ScriptedBrain:
    return ScriptedBrain(
        [
            (r"order", Reply("Let me look that up.", [ToolCall("", "lookup_order", {"order_id": "A-1001"})])),
            (r"رصيد|balance", Reply("رصيدك الحالي 1250.50 درهم، ويستحق الدفع في 2026-12-15.")),
            (r"bye|شكرا", Reply("Thank you for calling. Goodbye!", [ToolCall("", "end_call", {"outcome": "resolved"})])),
        ],
        after_tool=lambda msgs: Reply("Your order A-1001 has shipped and arrives on 2026-12-05. The total was "
                                      "AED 1,250.50. You can track it any time, and the courier will call ahead."),
    )


async def run() -> None:
    catalog = AgentCatalog.load(DEV_AGENTS)
    agent = catalog.agent(TENANT, "support")
    assert agent is not None
    profile = catalog.profile("dev_sim")
    if os.environ.get("AI_GATEWAY_URL") and os.environ.get("SERVICE_SIGNING_KEY_FILE"):
        brain = GatewayBrain(os.environ["AI_GATEWAY_URL"], Ed25519Minter.from_file(os.environ["SERVICE_SIGNING_KEY_FILE"]))
    else:
        brain = stand_in_brain()
    line = SimLine(sample_rate=8000, speed=1.0)
    events = MemorySink()
    calls = RecordingCallControl()
    deps = Deps(brain=brain, recognizer=SimRecognizer(line.bus), synthesizer=ToneSynthesizer(), events=events,
                calls=calls, tools=ToolRunner())
    info = SessionInfo("demo-session", TENANT, "demo-call", "support", caller_number="+971501234567")
    session = VoiceSession(info, agent, profile, line.transport, deps)
    caller = line.caller
    t0 = time.monotonic()

    def say(who: str, text: str) -> None:
        print(f"{time.monotonic() - t0:6.2f}s  {who:<7} {text}")

    caller.start()
    task = asyncio.ensure_future(session.run())
    await caller.wait_agent_spoke_then_quiet(400)
    say("caller", "Where is my order?")
    await caller.say("Where is my order?")
    await caller.wait_until(lambda: caller.agent_audio_ms(since=caller.speech_starts[-1]) > 4000, timeout=20)
    onset = await caller.say("wait, what is my balance", lang="en", wait=False)
    say("caller", "wait, what is my balance   (interrupting)")
    await caller.wait_until(lambda: session.barge_ins >= 1, timeout=10)
    heard_after = sum(20 for r in caller.received if r.loud and onset <= r.t_ms < onset + 1000)
    say("runtime", f"barge-in: agent audio heard after the caller started = {heard_after} ms")
    await caller.wait_agent_spoke_then_quiet(400, timeout=20)
    say("caller", "شكرا، مع السلامة (thanks, bye)")
    await caller.say("شكرا مع السلامة", lang="ar")
    result = await asyncio.wait_for(task, 30)
    await caller.stop()
    print()
    for e in session.transcript:
        print(f"  [{e['lang']}] {e['role']:<10} {e['text']}")
    print("\nspoken (after spoken-form normalisation):")
    for s in deps.synthesizer.spoken:  # type: ignore[union-attr]
        print(f"  [{s.lang}] {s.text}")
    print(f"\nresult: {result}")
    print(f"pbx commands: {calls.commands}")
    print(f"events: {[e['type'] for e in events.events]}")
    if isinstance(brain, GatewayBrain):
        await brain.close()


def main() -> None:
    asyncio.run(run())


if __name__ == "__main__":
    main()
