"""Build a simulated AI call: scripted caller <-> runtime, stand-in STT/TTS/model, recorded events."""

from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass, field
from typing import Any

from voice_agent.agents import Agent, Handoff, Profile, ToolSpec
from voice_agent.brain import ScriptedBrain
from voice_agent.events import MemorySink, RecordingCallControl
from voice_agent.providers.sim import SimRecognizer, SimSpeechToSpeech, ToneSynthesizer
from voice_agent.session import Deps, SessionInfo, VoiceSession
from voice_agent.simcall import SimLine
from voice_agent.tools import ToolRunner

TENANT = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"
SPEED = 4.0


def make_agent(**kw: Any) -> Agent:
    base: dict[str, Any] = dict(
        id="support", name="Zen Support", profile="cascade_cloud",
        instructions="Help callers with orders and refunds.",
        greeting={"en": "Hello, how can I help?", "ar": "مرحباً، كيف أساعدك؟"},
        disclosure={},
        outcomes={"resolved": {"type": "hangup"}, "payment": None, "emergency": {"type": "extension", "value": "999"}},
        handoff=Handoff(queue="support", skills_by_language={"ar": ["lang_ar"]}, priority=5),
        no_input_s=30.0, timeout_s=600, hold_after_ms=600,
    )
    base.update(kw)
    return Agent(**base)


REFUND_TOOL = ToolSpec(
    name="issue_refund", description="Refund an order",
    parameters={"type": "object", "properties": {"amount": {"type": "number"}, "currency": {"type": "string"}},
                "required": ["amount"]},
    executor={"type": "mock", "result": {"ok": True, "refund_id": "R-1"}},
    confirm_prompt={"en": "I'll refund {amount} {currency}.", "ar": "سأسترد {amount} {currency}."},
)


@dataclass
class Call:
    line: SimLine
    session: VoiceSession
    brain: ScriptedBrain
    tts: ToneSynthesizer
    stt: SimRecognizer
    events: MemorySink
    calls: RecordingCallControl
    task: asyncio.Task[Any] | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def caller(self):
        return self.line.caller

    def start(self) -> None:
        self.line.caller.start()
        self.task = asyncio.ensure_future(self.session.run())

    async def result(self, timeout: float = 20.0):
        assert self.task is not None
        return await asyncio.wait_for(asyncio.shield(self.task), timeout)

    async def close(self) -> None:
        await self.line.caller.stop()
        if self.task and not self.task.done():
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self.task

    def spoken(self) -> list[str]:
        return [s.text for s in self.tts.spoken]


def make_call(*, agent: Agent | None = None, brain: ScriptedBrain | None = None, mode: str = "cascade",
              language: str | None = None, facts: dict[str, Any] | None = None, calls: RecordingCallControl | None = None,
              tts: ToneSynthesizer | None = None, stt_fail_after_ms: float | None = None, s2s_responder=None,
              speed: float = SPEED) -> Call:
    line = SimLine(sample_rate=8000, speed=speed)
    stt = SimRecognizer(line.bus, fail_after_ms=stt_fail_after_ms)
    tts = tts or ToneSynthesizer(ms_per_char=40.0)
    brain = brain or ScriptedBrain()
    events = MemorySink()
    calls = calls or RecordingCallControl()
    profile = Profile(name={"cascade": "cascade_cloud", "dual_brain": "dual_brain",
                            "speech_to_speech": "speech_to_speech"}[mode], mode=mode, s2s="sim-s2s",
                      route="default" if mode == "dual_brain" else "voice-fast", fast_after_ms=300)
    s2s = SimSpeechToSpeech(line.bus, s2s_responder) if mode == "speech_to_speech" else None
    deps = Deps(brain=brain, recognizer=stt, synthesizer=tts, events=events, calls=calls, tools=ToolRunner(),
                s2s=s2s, speed=speed)
    info = SessionInfo(session_id="sess-1", tenant_id=TENANT, call_id="call-1", agent_id="support",
                       language=language, caller_number="+971501234567", facts=facts or {})
    session = VoiceSession(info, agent or make_agent(), profile, line.transport, deps)
    c = Call(line, session, brain, tts, stt, events, calls)
    if s2s:
        c.extra["s2s"] = s2s
    return c
