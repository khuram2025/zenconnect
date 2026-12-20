"""One AI-handled call: listen, decide when the caller has finished, think, speak, act.

Pipeline per profile mode:
- cascade:        transport -> VAD + STT -> end-of-turn -> ai-gateway (stream) -> sentences ->
                  spoken-form normalisation -> TTS -> paced playback -> transport
- dual_brain:     cascade, plus a fast route that speaks a short acknowledgement when the deep
                  route has not started talking after `fast_after_ms`
- speech_to_speech: a realtime speech model does listening, turn-taking and speaking; the runtime
                  keeps playback, barge-in, tool authorisation, handoff, takeover and events

Rules that hold in every mode:
- the caller can interrupt (barge-in) unless a sentence is marked non-interruptible (disclosures);
  "uh-huh" / "تمام" does not interrupt;
- every tool runs only after ai-gateway's binding authorisation, with trusted context (verified
  facts from the IVR or tool results, the caller's keypad or spoken "yes", a supervisor's approval);
- when anything fails (model, speech, tool), the caller is handed to a human, never left in silence;
- a supervisor can whisper guidance to the AI, approve a tool, or take the call over.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any

from .agents import Agent, Profile, handoff_target
from .brain import Brain, BrainUnavailable, ToolCall
from .chunker import SentenceChunker
from .events import CallControl, CallControlError, EventSink, now_iso
from .language import LanguageTracker
from .normalize import speakable
from .providers.base import (
    ProviderError,
    Recognizer,
    RecognizerStream,
    SpeechToSpeech,
    SttResult,
    Synthesizer,
)
from .speaker import PlayResult, Segment, Speaker
from .surveys import SpokenAnswer, parse_spoken
from .tools import (
    COLLECT_DTMF,
    END_CALL,
    TRANSFER,
    ToolExecutionError,
    ToolRunner,
    control_tool_specs,
    facts_from_result,
    merge_facts,
)
from .transport import AudioIn, AudioTransport, Dtmf, MarkPlayed, Paused, Resumed, Stopped
from .turns import EndOfTurnPolicy, asks_for_human, fold, is_backchannel, is_emergency, yes_no
from .vad import VAD, EnergyVAD, VadEvent

# How long the AI keeps the caller waiting for a supervisor's approval before a person takes over (P3-04).
APPROVAL_TIMEOUT_S = 90.0

log = logging.getLogger("voice_agent.session")

LANG_NAMES = {"en": "English", "ar": "Arabic"}

NEGATIVE = {fold(w) for w in (
    "angry", "terrible", "awful", "worst", "ridiculous", "unacceptable", "complaint", "useless", "frustrated",
    "fed up", "disappointed", "cancel my account", "غاضب", "سيء", "سيئ", "زفت", "شكوى", "مستاء", "غير مقبول",
    "تعبت", "أسوأ", "اسوأ", "مزعج")}
POSITIVE = {fold(w) for w in ("thank you", "thanks", "great", "perfect", "excellent", "شكرا", "ممتاز", "رائع",
                              "مشكور", "يعطيك العافية")}


# Tool errors -> the outcome the human agent reads in the handover brief (P2-06).
ACTION_OUTCOMES = {"denied": "not allowed", "caller_declined": "caller said no", "not_approved": "not approved",
                   "tool_failed": "failed"}


@dataclass
class SessionInfo:
    session_id: str
    tenant_id: str
    call_id: str
    agent_id: str
    language: str | None = None
    caller_number: str | None = None
    called_number: str | None = None
    contact_id: str | None = None
    flow_id: str | None = None
    inputs: dict[str, Any] = field(default_factory=dict)
    facts: dict[str, Any] = field(default_factory=dict)  # verified facts established before the AI (IVR)
    # A test call from the console (P2-04): tools run as dry runs unless marked safe_for_tests, and each
    # step is kept in trace (in memory only) for the debug view.
    test: bool = False


@dataclass
class SessionResult:
    outcome: str  # contained | handoff | abandoned | error (reporting)
    flow_outcome: str  # the ai_agent node outcome name ("resolved", "payment", "emergency", "handoff", ...)
    handoff_reason: str | None = None
    handoff_queue: str | None = None
    summary: str = ""
    outputs: dict[str, Any] = field(default_factory=dict)


@dataclass
class Deps:
    brain: Brain
    recognizer: Recognizer | None
    synthesizer: Synthesizer | None
    events: EventSink
    calls: CallControl
    tools: ToolRunner
    s2s: SpeechToSpeech | None = None
    speed: float = 1.0  # >1 only in simulations
    # The channels service's voice survey API (P1-03); None = agents never ask for a score.
    surveys: Any = None


@dataclass
class _Barge:
    start_ms: float
    confirmed: bool = False


@dataclass
class _Awaiting:
    kind: str  # "confirm"
    fut: asyncio.Future[tuple[str, str]]


@dataclass
class _DigitCollector:
    max_digits: int
    fut: asyncio.Future[str]
    digits: str = ""


class VoiceSession:
    def __init__(self, info: SessionInfo, agent: Agent, profile: Profile, transport: AudioTransport, deps: Deps,
                 *, vad: VAD | None = None, eot: EndOfTurnPolicy | None = None):
        self.info = info
        self.agent = agent
        self.profile = profile
        self.t = transport
        self.d = deps
        self.vad = vad or EnergyVAD()
        self.eot = eot or EndOfTurnPolicy()
        self.lang = info.language if info.language in agent.languages else agent.default_language
        self.languages_used = [self.lang]
        # P5-07: follows the caller's language from the words and the recognizer's label, per finished turn.
        self.language = LanguageTracker(agent.languages, self.lang, known=info.language in agent.languages)
        self._turn_labels: list[str] = []
        self.history: list[dict[str, Any]] = []
        self.transcript: list[dict[str, Any]] = []
        self.trace: list[dict[str, Any]] = []  # test calls only (P2-04): tool steps with arguments and results
        self.facts: dict[str, Any] = json.loads(json.dumps(info.facts))
        self.guidance: list[str] = []
        self.state = "starting"
        self.result: SessionResult | None = None
        self.started_at = now_iso()
        self._t0 = time.monotonic()
        self.ended_at: str | None = None
        self.turns = 0
        self.tools_called = 0
        self.tool_denials = 0
        # What the AI did with each action it tried (P2-06 handover brief): tool name + outcome only.
        self.actions: list[dict[str, str]] = []
        self.barge_ins = 0
        self.disclosed = False  # the AI disclosure was said (outbound campaign rules, P4-08)
        self.rev = 0  # bumped on every change a checkpoint holds (P2-07)
        self.intent = agent.intent
        self.taken_over_by: str | None = None
        self.pending_approvals: dict[str, dict[str, Any]] = {}
        # audio clock (ms of caller audio received) and turn state
        self.audio_ms = 0.0
        self.user_speaking = False
        self.turn_open = False
        self.turn_text = ""
        self.partial = ""
        self.last_speech_end_ms = 0.0
        self.idle_ms = 0.0
        self.reprompts = 0
        self._barge: _Barge | None = None
        self._drop_backchannel_final = False
        self._turn_ending = False
        self._finals = asyncio.Event()
        self._responder: asyncio.Task[None] | None = None
        self._tool_phase = False
        self._stop_after_tools = False
        self._cur_segments: list[Segment] = []
        self._awaiting: _Awaiting | None = None
        self._collector: _DigitCollector | None = None
        self._loose_digits = ""
        self._loose_digit_task: asyncio.Task[None] | None = None
        # stage timings for each caller turn (ms): end of speech -> final text -> model's first text -> first audio
        self._eot_at: float | None = None
        self._endpoint_ms: float | None = None  # caller silence before the turn was judged finished
        self._turn_t: dict[str, float] = {}
        self._turn_endpoint: int | None = None
        self.latencies: list[dict[str, Any]] = []
        self._approval_futs: dict[str, asyncio.Future[tuple[bool, dict[str, Any]]]] = {}
        self._pending_end: tuple[str, str] | None = None
        # The end-of-call satisfaction question is out (P1-03): (outcome, summary) to finish with.
        self._survey: tuple[str, str] | None = None
        self.survey_result: str | None = None  # answered | declined | opted_out | not_stored
        self.survey_score: int | None = None
        self._pending_handoff: tuple[str, str] | None = None
        self._pci = False
        self._finished = asyncio.Event()
        self._tasks: list[asyncio.Task[Any]] = []
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._hold_idx = 0
        self._fast_prefix = ""
        self._turn_spoke = False
        self.stt: RecognizerStream | None = None
        self.speaker = Speaker(transport, speed=deps.speed)
        self._s2s_stream: Any = None
        self._s2s_seg_q: asyncio.Queue[bytes | None] | None = None

    # ------------------------------------------------------------------ helpers
    @property
    def mode(self) -> str:
        return self.profile.mode

    def _scaled(self, seconds: float) -> float:
        return seconds / self.d.speed

    def _spawn(self, coro: Any) -> asyncio.Task[Any]:
        task = asyncio.ensure_future(coro)
        self._tasks.append(task)
        task.add_done_callback(self._task_done)
        return task

    def _bg(self, coro: Any) -> None:
        """Fire-and-forget work that must not be cancelled at cleanup (event publishing, side requests)."""
        task = asyncio.ensure_future(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    def _task_done(self, task: asyncio.Task[Any]) -> None:
        with contextlib.suppress(ValueError):
            self._tasks.remove(task)
        if not task.cancelled() and task.exception() is not None:
            log.error("session %s task failed", self.info.session_id, exc_info=task.exception())
            if self.result is None and not self._finished.is_set():
                self._bg(self._on_failure("internal"))

    async def _publish(self, event: str, data: dict[str, Any]) -> None:
        base = {"session_id": self.info.session_id, "call_id": self.info.call_id}
        await self.d.events.publish(self.info.tenant_id, event, {**base, **data}, correlation_id=self.info.call_id,
                                    subject=f"call/{self.info.call_id}")

    def _context(self, *, confirmed: bool = False, approvals: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        # agent_id: the company's per-agent AI action permissions (P3-03) apply to this agent.
        ctx: dict[str, Any] = {"facts": self.facts, "agent_id": self.agent.id}
        if confirmed:
            ctx["caller_confirmed"] = True
        if approvals:
            ctx["approvals"] = approvals
        return ctx

    def _trace(self, kind: str, **data: Any) -> None:
        if self.info.test:
            self.trace.append({"kind": kind, "turn": self.turns, "at": now_iso(), **data})

    def _lexicon(self, lang: str) -> dict[str, str]:
        return self.agent.lexicon.get(lang) or self.agent.lexicon.get(lang.split("-")[0]) or {}

    def _speech_lang(self, text: str) -> str:
        """The language a sentence is written in: the model may answer in Arabic while the session is
        in English (or quote an English name inside Arabic). Mostly-Arabic letters -> "ar"."""
        letters = [c for c in text if c.isalpha()]
        if not letters:
            return self.lang
        arabic = sum(1 for c in letters if "\u0600" <= c <= "\u06ff" or "\u0750" <= c <= "\u077f")
        guess = "ar" if arabic * 2 > len(letters) else ("en" if arabic == 0 else self.lang)
        return guess if guess in self.agent.languages else self.lang

    def _say(self, text: str, *, interruptible: bool = True) -> Segment | None:
        """Queue one sentence for speaking; returns its segment (await seg.done for the PlayResult)."""
        if not text.strip() or self.d.synthesizer is None:
            return None
        lang = self._speech_lang(text)
        spoken = speakable(text, lang, self._lexicon(lang), self.agent.date_order)
        voice = self.agent.voices.get(lang)
        audio = self.d.synthesizer.synthesize(spoken, lang=lang, voice=voice, sample_rate=self.t.sample_rate)
        if self._turn_t and "audio" not in self._turn_t:
            self._turn_t["audio"] = time.monotonic()
            self._log_latency()
        return self.speaker.enqueue(text, audio, interruptible=interruptible)

    def _log_latency(self) -> None:
        """Record how long each stage of the current turn took, once its first reply audio is queued."""
        t = self._turn_t

        def ms(a: str, b: str) -> int | None:
            return round((t[b] - t[a]) * 1000) if a in t and b in t else None
        lat = {"turn": self.turns, "endpoint_ms": self._turn_endpoint, "stt_final_ms": ms("eot", "text"),
               "model_first_text_ms": ms("text", "model"), "tts_ms": ms("model", "audio"),
               "eot_to_first_audio_ms": ms("eot", "audio")}
        self.latencies.append(lat)
        log.info("session %s turn %d latency: endpoint=%sms stt_final=%sms model_first_text=%sms tts=%sms "
                 "after_endpoint=%sms", self.info.session_id, self.turns, lat["endpoint_ms"], lat["stt_final_ms"],
                 lat["model_first_text_ms"], lat["tts_ms"], lat["eot_to_first_audio_ms"])
        self._bg(self._publish("turn_latency", lat))

    async def _say_and_wait(self, text: str, *, interruptible: bool = True) -> PlayResult | None:
        seg = self._say(text, interruptible=interruptible)
        if seg is None:
            return None
        res = await asyncio.shield(seg.done)
        if seg.error is not None:
            await self._on_failure("tts")
        return res

    def _record(self, role: str, text: str, **extra: Any) -> None:
        entry = {"role": role, "text": text, "lang": self.lang, "at": now_iso(), **extra}
        self.transcript.append(entry)
        self.rev += 1
        if role in ("caller", "agent"):
            self._bg(self._publish("utterance", {"role": role, "text": text, "language": self.lang,
                                                              "interrupted": bool(extra.get("interrupted"))}))

    def _system_prompt(self) -> str:
        a = self.agent
        outcomes = ", ".join(sorted(o for o in a.outcomes if o != "handoff")) or "resolved"
        outbound = self.info.inputs.get("direction") == "outbound"
        lines = [
            f"You are {a.name}, an AI voice agent "
            + ("calling a customer on behalf of the company (an outbound campaign call): say who you are and "
               "why you call, and respect a no at once." if outbound else "answering a phone call."),
            a.instructions.strip(),
            "This is a live phone call: answer in one to three short spoken sentences, no lists, markdown, "
            "emojis or URLs. Ask one question at a time.",
            f"The caller is speaking {LANG_NAMES.get(self.lang, self.lang)}; reply in that language.",
            f"Use {TRANSFER} when the caller asks for a person, when you cannot help, or when policy requires it.",
            f"When the caller's need is met, say a short goodbye and call {END_CALL} with one of: {outcomes}.",
            "Never ask for card numbers, PINs or passwords; payments go through the secure payment step.",
        ]
        if self.info.caller_number:
            lines.append(f"Caller number: {self.info.caller_number}.")
        safe_inputs = {k: v for k, v in self.info.inputs.items() if isinstance(v, str | int | float | bool)}
        if safe_inputs:
            what = "Details about this customer from the campaign list" if outbound else "Details from the phone menu"
            lines.append(f"{what}: {json.dumps(safe_inputs, ensure_ascii=False)}.")
        if self.facts:
            lines.append(f"Verified facts: {json.dumps(self.facts, ensure_ascii=False)}.")
        for g in self.guidance:
            lines.append(f"Supervisor guidance (not heard by the caller; follow it): {g}")
        return "\n".join(x for x in lines if x)

    def _tool_wires(self) -> list[dict[str, Any]]:
        return [t.wire() for t in self.agent.tools] + control_tool_specs(self.agent)

    # ------------------------------------------------------------------ lifecycle
    async def run(self) -> SessionResult:
        self.state = "opening"
        self.speaker.start()
        await self._publish("started", {"agent_id": self.agent.id, "agent_name": self.agent.name,
                                        "language": self.lang, "ai_profile": self.profile.name,
                                        "mode": self.mode, "contact_id": self.info.contact_id,
                                        "flow_id": self.info.flow_id,
                                        "direction": "outbound" if self.info.inputs.get("direction") == "outbound"
                                        else "inbound"})
        reader = self._spawn(self._read_transport())
        watchdog = self._spawn(self._watchdog())
        # The opening runs beside the end wait: a caller who hangs up while the greeting is paused for a possible
        # barge-in leaves that greeting unfinished, and the session must still end (cleanup cancels the opening).
        self._spawn(self._run_s2s() if self.mode == "speech_to_speech" else self._run_cascade())
        try:
            await self._finished.wait()
        finally:
            reader.cancel()
            watchdog.cancel()
            await self._cleanup()
        assert self.result is not None
        return self.result

    async def _run_cascade(self) -> None:
        assert self.d.recognizer is not None
        try:
            self.stt = await self.d.recognizer.open(tenant_id=self.info.tenant_id, call_id=self.info.call_id,
                                                    language_hints=self._lang_hints(), sample_rate=self.t.sample_rate)
        except Exception as e:
            log.warning("STT open failed: %s", e)
            await self._on_failure("stt")
            return
        self._spawn(self._read_stt())
        await self._opening()

    async def _opening(self) -> None:
        if self.agent.disclosure:
            self._say(self.agent.text(self.agent.disclosure, self.lang), interruptible=False)
            self.disclosed = True
        greeting = self.agent.text(self.agent.greeting, self.lang) if self.agent.greeting else ""
        if greeting:
            seg = self._say(greeting)
            self.history.append({"role": "assistant", "content": greeting})
            self._record("agent", greeting)
            if seg is not None:
                self.state = "listening"
                await asyncio.shield(seg.done)
                if seg.error is not None:
                    await self._on_failure("tts")
                    return
        self.state = "listening"

    def _lang_hints(self) -> list[str]:
        return [self.lang] + [x for x in self.agent.languages if x != self.lang]

    async def _cleanup(self) -> None:
        for task in list(self._tasks):
            task.cancel()
        if self._responder and not self._responder.done():
            self._responder.cancel()
        await self.speaker.stop()
        if self.stt is not None:
            with contextlib.suppress(Exception):
                await self.stt.close()
        if self._s2s_stream is not None:
            with contextlib.suppress(Exception):
                await self._s2s_stream.close()
        r = self.result
        assert r is not None
        with contextlib.suppress(Exception):
            await self.t.close("ended", r.flow_outcome)
        self.ended_at = now_iso()
        await self._publish("ended", self.ended_payload())

    def ended_payload(self) -> dict[str, Any]:
        r = self.result
        assert r is not None
        return {
            "channel": "voice",
            "agent_id": self.agent.id,
            "agent_name": self.agent.name,
            "flow_id": self.info.flow_id,
            "language": self.lang,
            "languages_used": self.languages_used,
            "intent": self.intent,
            "started_at": self.started_at,
            "ended_at": self.ended_at or now_iso(),
            "duration_sec": round(time.monotonic() - self._t0, 1),
            "turns": self.turns,
            "outcome": r.outcome,
            "flow_outcome": r.flow_outcome,
            "handoff_reason": r.handoff_reason,
            "handoff_queue": r.handoff_queue,
            "contact_id": self.info.contact_id,
            "tools_called": self.tools_called,
            "barge_ins": self.barge_ins,
            "ai_profile": self.profile.name,
            "outputs": r.outputs,
            "latency_ms": self.latencies,
            "survey": self.survey_result,
            "csat": self.survey_score,
            "summary": (r.summary or "")[:2000],
            "disclosed": self.disclosed,
        }

    async def _finish(self, outcome: str, flow_outcome: str, *, reason: str | None = None, queue: str | None = None,
                      summary: str = "", outputs: dict[str, Any] | None = None,
                      action: dict[str, Any] | None = None) -> None:
        if self.result is not None:
            return
        self.state = "ending"
        self.result = SessionResult(outcome, flow_outcome, reason, queue, summary, outputs or {})
        if action:
            try:
                await self.d.calls.transfer(self.info.tenant_id, self.info.call_id, action,
                                            contact_id=self.info.contact_id)
            except CallControlError as e:
                log.warning("outcome action %s failed: %s", action, e)
        self.state = "ended"
        self._finished.set()

    async def _watchdog(self) -> None:
        deadline = self._t0 + self._scaled(self.agent.timeout_s)
        while not self._finished.is_set():
            await asyncio.sleep(0.05)
            if time.monotonic() >= deadline and self.state not in ("ending", "ended"):
                log.info("session %s reached its time limit", self.info.session_id)
                await self._handoff("other", "The AI conversation reached its time limit.", from_responder=False)
                return

    # ------------------------------------------------------------------ input side
    async def _read_transport(self) -> None:
        async for ev in self.t.events():
            if isinstance(ev, AudioIn):
                await self._on_audio(ev.pcm)
            elif isinstance(ev, Dtmf):
                self._on_dtmf(ev.digit)
            elif isinstance(ev, MarkPlayed):
                self.speaker.on_mark(ev.name)
            elif isinstance(ev, Paused):
                self._pci = True
                if self._responder and not self._responder.done() and not self._tool_phase:
                    self._responder.cancel()
                await self.speaker.interrupt(force=True)
            elif isinstance(ev, Resumed):
                self._pci = False
                self.vad.reset()
            elif isinstance(ev, Stopped):
                await self._on_stopped(ev.reason)
                return
        await self._on_stopped("transport_closed")

    async def _on_stopped(self, reason: str) -> None:
        if self.result is None:
            if self._responder and not self._responder.done():
                self._responder.cancel()
            await self._finish("abandoned", "hangup" if reason == "hangup" else reason)

    async def _on_audio(self, pcm: bytes) -> None:
        if self._pci or self.state in ("ended",):
            return
        if self.mode == "speech_to_speech":
            if self._s2s_stream is not None:
                await self._s2s_stream.write(pcm)
            return
        if self.stt is not None:
            try:
                await self.stt.write(pcm)
            except Exception as e:
                log.warning("STT write failed: %s", e)
                self.stt = None
                self._spawn(self._on_failure("stt"))
                return
        self.audio_ms += 20
        ev = self.vad.process(pcm)
        if ev is VadEvent.SPEECH_START:
            self._on_speech_start()
        elif ev is VadEvent.SPEECH_END:
            self._on_speech_end()
        self._tick()

    def _on_speech_start(self) -> None:
        self.user_speaking = True
        self.idle_ms = 0.0
        self.reprompts = 0
        if self.state in ("ending", "ended", "opening"):
            return
        if self.speaker.active:
            if self.agent.barge_in and self.speaker.pause():
                self._barge = _Barge(self.audio_ms)
            elif not self.speaker.interruptible:
                return  # a must-hear sentence (disclosure): the caller's words now are not a turn
        elif self._responder and not self._responder.done() and not self._tool_phase and not self._awaiting:
            # The caller kept talking while the model was thinking: they had not finished. Merge turns.
            self._responder.cancel()
            if self.history and self.history[-1]["role"] == "user":
                prev = self.history.pop()["content"]
                self.turn_text = (prev + " " + self.turn_text).strip()
                self.turns = max(0, self.turns - 1)
        self.turn_open = True

    def _on_speech_end(self) -> None:
        self.user_speaking = False
        self.last_speech_end_ms = self.audio_ms
        b = self._barge
        if b and not b.confirmed:
            heard = (self.turn_text + " " + self.partial).strip()
            if self.audio_ms - b.start_ms < self.agent.barge_confirm_ms + 200 and is_backchannel(heard, self.lang):
                self._resume_after_backchannel()

    def _resume_after_backchannel(self) -> None:
        self._barge = None
        self.speaker.resume()
        self.turn_open = False
        self.turn_text = ""
        self.partial = ""
        self._drop_backchannel_final = True

    def _tick(self) -> None:
        b = self._barge
        if b and not b.confirmed:
            elapsed = self.audio_ms - b.start_ms
            heard = (self.turn_text + " " + self.partial).strip()
            real_words = bool(heard) and not is_backchannel(heard, self.lang)
            if self.user_speaking and (elapsed >= self.agent.barge_confirm_ms or (real_words and len(heard.split()) >= 2)):
                b.confirmed = True
                self._spawn(self._confirm_barge())
            elif not self.user_speaking and self.audio_ms - self.last_speech_end_ms >= 300:
                if real_words:
                    b.confirmed = True
                    self._spawn(self._confirm_barge())
                else:
                    self._resume_after_backchannel()
            return
        if self.turn_open and not self.user_speaking and not self._turn_ending and self.state == "listening":
            silence = self.audio_ms - self.last_speech_end_ms
            if silence >= self.eot.silence_needed_ms((self.turn_text + " " + self.partial).strip(), self.lang):
                self._turn_ending = True
                self._spawn(self._end_of_turn())
            return
        busy = (self.turn_open or self.speaker.active or (self._responder and not self._responder.done())
                or self._awaiting or self._collector or self.state != "listening")
        if busy:
            self.idle_ms = 0.0
            return
        self.idle_ms += 20
        if self.idle_ms >= self.agent.no_input_s * 1000:
            self.idle_ms = 0.0
            self._spawn(self._on_no_input())

    async def _on_no_input(self) -> None:
        if self._survey is not None:
            await self._survey_done(SpokenAnswer(declined=True))
            return
        if self.reprompts >= self.agent.max_reprompts:
            await self._say_and_wait(self.agent.text(self.agent.goodbye, self.lang), interruptible=False)
            await self._finish("abandoned", "no_input", action=self.agent.outcomes.get("no_input"))
            return
        self.reprompts += 1
        self._say(self.agent.text(self.agent.reprompt, self.lang))

    # ------------------------------------------------------------------ satisfaction survey (P1-03)
    async def _maybe_survey(self, outcome: str, summary: str) -> bool:
        """Ask for a 1-5 score before hanging up a call the agent resolved, when the agent has the survey on
        and channels says this caller may be asked. Test calls from the console never ask."""
        sv = self.agent.survey
        if (not sv.enabled or self.d.surveys is None or self.info.test
                or outcome in ("emergency", "payment") or self.agent.outcomes.get(outcome, {}) not in (None, {"type": "hangup"})):
            return False
        if not await self.d.surveys.may_ask(self.info.tenant_id, self.info.call_id, self.info.caller_number):
            return False
        self._pending_end = None
        self._survey = (outcome, summary)
        q = self.agent.text(sv.question, self.lang)
        self.history.append({"role": "assistant", "content": q})
        self._record("agent", q, survey=True)
        self.idle_ms = 0.0
        self._say(q)
        return True

    async def _survey_done(self, ans: SpokenAnswer) -> None:
        if self._survey is None:
            return
        outcome, summary = self._survey
        self._survey = None
        body: dict[str, Any] = {"call_id": self.info.call_id, "caller": self.info.caller_number or "",
                                "ai_agent_id": self.agent.id, "language": self.lang}
        if ans.score is not None:
            body["score"], self.survey_result = ans.score, "answered"
        elif ans.opt_out:
            body["opt_out"], self.survey_result = True, "opted_out"
        else:
            body["declined"], self.survey_result = True, "declined"
        self.survey_score = ans.score
        if not await self.d.surveys.record(self.info.tenant_id, body):
            self.survey_result = "not_stored"
        await self._say_and_wait(self.agent.text(self.agent.survey.thanks, self.lang), interruptible=False)
        await self._finish("contained", outcome, summary=summary, action=self.agent.outcomes.get(outcome))

    async def _confirm_barge(self) -> None:
        self.barge_ins += 1
        self._barge = None
        responder = self._responder
        cancel = responder is not None and not responder.done() and not self._tool_phase and not self._awaiting
        if cancel and responder is not None:
            responder.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await responder
        segs = list(self._cur_segments)
        await self.speaker.interrupt()
        if cancel:
            done = [s.done.result() for s in segs if s.done.done() and not s.done.cancelled()]
            heard = " ".join(r.heard_text for r in done if r.heard_text)
            if heard:
                self.history.append({"role": "assistant", "content": heard + " …"})
                self._record("agent", heard, interrupted=True)
        self._cur_segments = []

    async def _read_stt(self) -> None:
        assert self.stt is not None
        try:
            async for r in self.stt.results():
                self._on_stt(r)
        except ProviderError as e:
            log.warning("STT stream failed: %s", e)
            await self._on_failure("stt")
        except Exception as e:
            log.warning("STT stream error: %s", e)
            await self._on_failure("stt")

    def _on_stt(self, r: SttResult) -> None:
        if r.kind == "partial":
            self.partial = r.text
            return
        text = r.text.strip()
        self.partial = ""
        if self._drop_backchannel_final and (not text or is_backchannel(text, r.lang or self.lang)):
            self._drop_backchannel_final = False
            self._finals.set()
            return
        self._drop_backchannel_final = False
        if not self.turn_open and not self._turn_ending:
            self._finals.set()
            return  # words outside a caller turn (over a disclosure, or a late duplicate final)
        if text:
            self.turn_text = (self.turn_text + " " + text).strip()
            if r.lang:
                self._turn_labels.append(r.lang)
        self._finals.set()

    def _follow_language(self, text: str, label: str | None) -> None:
        """One finished caller turn: switch before replying when the caller changed language (P5-07)."""
        before = self.lang
        new = self.language.observe(text, label)
        if new:
            self._maybe_switch_language(new)
            self._trace("language", **{"from": before, "to": self.lang, **self.language.last})

    def _maybe_switch_language(self, lang: str) -> None:
        base = lang.split("-")[0].lower()
        if base == self.lang or base not in self.agent.languages:
            return
        self.lang = base
        self.language.lang = base
        if base not in self.languages_used:
            self.languages_used.append(base)
        if self.stt is not None:
            self._bg(self.stt.set_languages(self._lang_hints()))

    async def _end_of_turn(self) -> None:
        self._eot_at = time.monotonic()
        self._endpoint_ms = self.audio_ms - self.last_speech_end_ms
        try:
            if self.stt is not None and (self.partial or not self.turn_text):
                self._finals.clear()
                await self.stt.finalize()
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._finals.wait(), self._scaled(0.8))
            text = (self.turn_text or self.partial).strip()
            self.turn_text, self.partial = "", ""
            self.turn_open = False
            if self.user_speaking:  # they started again while we were finalising: keep the turn open
                self.turn_text = text
                self.turn_open = True
                return
            labels, self._turn_labels = self._turn_labels, []
            if text:
                self._follow_language(text, labels[-1] if labels else None)
                await self._dispatch(text)
        finally:
            self._turn_ending = False

    def _on_dtmf(self, digit: str) -> None:
        self.idle_ms = 0.0
        if self._collector is not None:
            c = self._collector
            if digit == "#":
                if not c.fut.done():
                    c.fut.set_result(c.digits)
                return
            c.digits += digit
            if len(c.digits) >= c.max_digits and not c.fut.done():
                c.fut.set_result(c.digits)
            return
        if self._awaiting is not None and not self._awaiting.fut.done():
            self._awaiting.fut.set_result(("dtmf", digit))
            self._bg(self.speaker.interrupt())
            return
        # Keypad input in the middle of the conversation ("press 1 for ...") becomes a caller turn.
        self._loose_digits += digit
        if self._loose_digit_task:
            self._loose_digit_task.cancel()
        self._loose_digit_task = self._spawn(self._flush_loose_digits())

    async def _flush_loose_digits(self) -> None:
        await asyncio.sleep(self._scaled(1.5))
        digits, self._loose_digits = self._loose_digits, ""
        if digits and self.state == "listening":
            await self._dispatch(f"(The caller pressed {' '.join(digits)} on the keypad.)", keypad=True)

    # ------------------------------------------------------------------ turns
    async def _dispatch(self, text: str, keypad: bool = False) -> None:
        if self.state != "listening":
            return
        if self._awaiting is not None and not self._awaiting.fut.done():
            self._record("caller", text)
            self._awaiting.fut.set_result(("text", text))
            return
        self._record("caller", text, keypad=keypad)
        if is_emergency(text):
            await self._emergency()
            return
        if self._survey is not None:
            self._responder = self._spawn(self._survey_done(parse_spoken(text)))
            return
        if self.agent.handoff.on_caller_request and not keypad and asks_for_human(text):
            self.history.append({"role": "user", "content": text})
            await self._handoff("caller_request", f"Caller asked for a person: {text}", from_responder=False)
            return
        if self._responder and not self._responder.done():
            if self._tool_phase:
                self._stop_after_tools = True
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await self._responder
            else:
                self._responder.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await self._responder
        self._stop_after_tools = False
        self.turns += 1
        now = time.monotonic()
        eot = self._eot_at if self._eot_at is not None and not keypad else now
        self._eot_at = None
        self._turn_t = {"eot": eot, "text": now}
        self._turn_endpoint = None if keypad or self._endpoint_ms is None else round(self._endpoint_ms)
        self._endpoint_ms = None
        if self.turns > self.agent.max_turns:
            await self._handoff("other", "The AI conversation reached its turn limit.", from_responder=False)
            return
        self.history.append({"role": "user", "content": text})
        self._responder = self._spawn(self._respond())

    async def _respond(self) -> None:
        try:
            self._turn_spoke = False
            done = False
            for _ in range(self.agent.max_tool_rounds + 1):
                done = await self._one_round()
                if done or self._stop_after_tools or self.state != "listening":
                    break
            if not done and not self._stop_after_tools and self.state == "listening" and not (
                    self._pending_end or self._pending_handoff):
                # The model kept calling tools without answering: don't leave the caller waiting.
                await self._handoff("low_confidence", "The AI could not complete the request.", from_responder=True)
                return
            if (done and not self._turn_spoke and self.state == "listening"
                    and not (self._pending_end or self._pending_handoff)):
                sorry = {"en": "Sorry, could you say that again?", "ar": "عذراً، هل يمكنك أن تعيد ذلك؟"}
                self._say(self.agent.text(sorry, self.lang))
            if self._pending_end:
                outcome, summary = self._pending_end
                await self.speaker.drain()
                if await self._maybe_survey(outcome, summary):
                    return
                await self._finish("contained" if outcome not in ("emergency", "payment") else "handoff", outcome,
                                   reason="policy" if outcome in ("emergency", "payment") else None,
                                   summary=summary, action=self.agent.outcomes.get(outcome))
            elif self._pending_handoff:
                reason, summary = self._pending_handoff
                await self._handoff(reason, summary, from_responder=True)
        except BrainUnavailable as e:
            await self._on_brain_unavailable(e)

    async def _one_round(self) -> bool:
        """One model call; returns True when the turn is complete (no tool calls)."""
        segs: list[Segment] = []
        self._cur_segments = segs
        chunker = SentenceChunker()
        parts: list[str] = []
        spoke = asyncio.Event()
        fast_task = None
        if self.mode == "dual_brain":
            fast_task = asyncio.ensure_future(self._fast_ack(spoke))
        calls: list[ToolCall] = []
        provider_state = None
        try:
            async for ev in self.d.brain.respond(
                    self.info.tenant_id, self.info.call_id, system=self._system_prompt(), messages=self.history,
                    tools=self._tool_wires(), context=self._context(), route=self.profile.route,
                    deny_topics=self.agent.handoff.topics or None):
                if ev.kind == "delta":
                    self._turn_t.setdefault("model", time.monotonic())
                    parts.append(ev.text)
                    for s in chunker.push(ev.text):
                        seg = self._say(s)
                        if seg:
                            segs.append(seg)
                            spoke.set()
                            self._turn_spoke = True
                else:
                    calls = ev.tool_calls
                    provider_state = ev.provider_state
                    if ev.stop_reason == "blocked":
                        # A topic that always goes to a person (the company's or this agent's): hand over now.
                        self._trace("topic_blocked", topic=ev.blocked_topic)
                        self._pending_handoff = ("policy", f"The caller raised a topic that always goes to a person: "
                                                           f"{ev.blocked_topic or 'not named'}.")
        finally:
            if fast_task:
                fast_task.cancel()
        for s in chunker.flush():
            seg = self._say(s)
            if seg:
                segs.append(seg)
                self._turn_spoke = True
        text = "".join(parts).strip()
        prefix, self._fast_prefix = self._fast_prefix, ""
        if not calls:
            results = [await asyncio.shield(s.done) for s in segs]
            if any(s.error is not None for s in segs):
                await self._on_failure("tts")
                return True
            heard = " ".join(r.heard_text for r in results if r.heard_text) if results else text
            msg: dict[str, Any] = {"role": "assistant", "content": f"{prefix} {heard or text}".strip()}
            if provider_state:
                msg["provider_state"] = provider_state
            self.history.append(msg)
            if text:
                self._record("agent", text)
            self._cur_segments = []
            return True
        assistant: dict[str, Any] = {"role": "assistant", "content": f"{prefix} {text}".strip(),
                                     "tool_calls": [c.wire() for c in calls]}
        if provider_state:
            assistant["provider_state"] = provider_state
        if text:
            self._record("agent", text)
        self._tool_phase = True
        task = asyncio.ensure_future(self._execute_tools(calls))
        try:
            results_msgs = await asyncio.shield(task)
        except asyncio.CancelledError:
            results_msgs = await task  # a tool that started must finish and be recorded
            self.history += [assistant, *results_msgs]
            raise
        finally:
            self._tool_phase = False
        self.history += [assistant, *results_msgs]
        self._cur_segments = []
        return bool(self._pending_end or self._pending_handoff)

    async def _fast_ack(self, spoke: asyncio.Event) -> None:
        """dual_brain: if the deep route is still silent after fast_after_ms, a fast route says a short acknowledgement."""
        try:
            await asyncio.wait_for(spoke.wait(), self._scaled(self.profile.fast_after_ms / 1000))
            return
        except TimeoutError:
            pass
        system = (f"You are {self.agent.name} on a phone call. Another assistant is working out the full answer. "
                  f"Say one short, natural acknowledgement (at most 8 words) in "
                  f"{LANG_NAMES.get(self.lang, self.lang)} that does not answer or promise anything.")
        recent = [{"role": m["role"], "content": m.get("content", "")} for m in self.history
                  if m["role"] in ("user", "assistant") and not m.get("tool_calls")][-4:]
        try:
            parts = []
            async for ev in self.d.brain.respond(self.info.tenant_id, self.info.call_id + ":fast", system=system,
                                                 messages=recent, tools=[], context={},
                                                 route=self.profile.fast_route, max_output_tokens=40):
                if ev.kind == "delta":
                    self._turn_t.setdefault("model", time.monotonic())
                    parts.append(ev.text)
            text = " ".join("".join(parts).split()[:10])
        except BrainUnavailable:
            text = ""
        if text and not spoke.is_set():
            self._say(text)
            self._fast_prefix = text  # merged into the deep answer's history entry
            self._record("agent", text, fast=True)

    # ------------------------------------------------------------------ tools
    async def _execute_tools(self, calls: list[ToolCall]) -> list[dict[str, Any]]:
        msgs = []
        for call in calls:
            if self._pending_end or self._pending_handoff:
                result: Any = {"skipped": "the call is ending"}
            else:
                result = await self._authorize_and_run(call)
                self._note_action(call.name, result)
            msgs.append({"role": "tool", "tool_call_id": call.id, "name": call.name,
                         "content": json.dumps(result, ensure_ascii=False)})
        return msgs

    def _note_action(self, name: str, result: Any) -> None:
        if name in (END_CALL, TRANSFER, COLLECT_DTMF) or self.agent.tool(name) is None:
            return
        self.rev += 1
        err = result.get("error") if isinstance(result, dict) else None
        if err:
            outcome = ACTION_OUTCOMES.get(str(err), "failed")
        elif isinstance(result, dict) and result.get("test_call"):
            outcome = "simulated"
        else:
            outcome = "done"
        spec = self.agent.tool(name)
        label = (spec.description.split(".")[0].strip() if spec and spec.description else "") or name
        self.actions.append({"tool": name, "label": label[:80], "outcome": outcome})

    async def _authorize_and_run(self, call: ToolCall) -> Any:
        decision = (call.policy or {}).get("decision", "allow" if call.policy is None else "deny")
        confirmed = False
        approvals: list[dict[str, Any]] = []
        policy = call.policy or {}
        self._trace("proposed", tool=call.name, arguments=call.arguments, decision=decision, reasons=policy.get("reasons", []))
        for _ in range(4):
            if decision == "deny":
                self.tool_denials += 1
                await self._publish("tool_denied", {"tool": call.name, "reasons": policy.get("reasons", [])})
                return {"error": "denied", "reasons": policy.get("reasons", [])}
            if decision == "needs_confirmation" and not confirmed:
                confirmed = await self._confirm_with_caller(call)
                if not confirmed:
                    return {"error": "caller_declined"}
            elif decision == "needs_approval" and not approvals:
                ok, approval = await self._supervisor_approval(call, policy)
                if not ok:
                    if approval.get("expired"):
                        return {"error": "not_approved", "reasons": ["no supervisor answered in time"], "status": "transferring"}
                    return {"error": "not_approved", "reasons": policy.get("reasons", [])}
                approvals = [approval]
            # Binding check with the current, trusted context.
            policy = await self.d.brain.authorize(self.info.tenant_id, self.info.call_id, call,
                                                  self._context(confirmed=confirmed, approvals=approvals))
            decision = policy.get("decision", "deny")
            self._trace("checked", tool=call.name, decision=decision, reasons=policy.get("reasons", []),
                        confirmed=confirmed, approvals=len(approvals))
            if decision == "allow":
                return await self._run_tool(call.name, policy.get("arguments") or call.arguments,
                                            grant=policy.get("grant"), tool_call_id=call.id)
        return {"error": "denied", "reasons": ["authorization did not converge"]}

    async def _run_tool(self, name: str, args: dict[str, Any], *, grant: str | None = None,
                        tool_call_id: str = "") -> Any:
        if name == END_CALL:
            self._pending_end = (str(args.get("outcome") or "resolved"), str(args.get("summary") or ""))
            return {"ok": True}
        if name == TRANSFER:
            self._pending_handoff = (str(args.get("reason") or "other"), str(args.get("summary") or ""))
            return {"ok": True, "status": "transferring"}
        if name == COLLECT_DTMF:
            digits = await self._collect_digits(int(args.get("max_digits") or 4))
            return {"digits": digits} if digits else {"timeout": True}
        spec = self.agent.tool(name)
        if spec is None:
            return {"error": "unknown_tool"}
        self.tools_called += 1
        t0 = time.monotonic()
        dry = self.info.test and not spec.safe_for_tests
        task = asyncio.ensure_future(self.d.tools.run(spec, args, tenant_id=self.info.tenant_id,
                                                      call_id=self.info.call_id, grant=grant,
                                                      tool_call_id=tool_call_id, dry_run=dry))
        try:
            await asyncio.wait_for(asyncio.shield(task), self._scaled(self.agent.hold_after_ms / 1000))
        except TimeoutError:
            if not spec.slow_ok:
                # Natural waiting: once the agent has finished what it was saying, fill the silence.
                drained = asyncio.ensure_future(self.speaker.drain())
                await asyncio.wait({task, drained}, return_when=asyncio.FIRST_COMPLETED)
                drained.cancel()
                if not task.done():
                    self._say(self._holding_phrase())
        try:
            result = await task
        except ToolExecutionError as e:
            self._trace("failed", tool=name, arguments=args, dry_run=dry, error=str(e)[:200],
                        ms=round((time.monotonic() - t0) * 1000))
            await self._publish("tool_failed", {"tool": name, "error": str(e)[:200]})
            return {"error": "tool_failed"}
        ms = round((time.monotonic() - t0) * 1000)
        self._trace("ran", tool=name, arguments=args, dry_run=dry, result=result, ms=ms)
        log.info("session %s tool %s done in %dms", self.info.session_id, name, ms)
        # names and timing only: arguments and results can hold customer data
        self._bg(self._publish("tool_called", {"tool": name, "ms": ms, "turn": self.turns}))
        merge_facts(self.facts, facts_from_result(spec, result))
        if spec.name.startswith("classify") and isinstance(result, dict) and result.get("intent"):
            self.intent = str(result["intent"])
        return result

    def _holding_phrase(self) -> str:
        phrases = self.agent.holding_phrases.get(self.lang) or self.agent.holding_phrases.get("en") or ["One moment."]
        p = phrases[self._hold_idx % len(phrases)]
        self._hold_idx += 1
        return p

    async def _confirm_with_caller(self, call: ToolCall) -> bool:
        spec = self.agent.tool(call.name)
        prompt = ""
        if spec and spec.confirm_prompt:
            try:
                prompt = self.agent.text(spec.confirm_prompt, self.lang).format(**call.arguments)
            except (KeyError, IndexError, ValueError):
                prompt = self.agent.text(spec.confirm_prompt, self.lang)
        tail = {"en": "Press 1 or say yes to confirm, or press 2 or say no to cancel.",
                "ar": "اضغط ١ أو قل نعم للتأكيد، أو اضغط ٢ أو قل لا للإلغاء."}
        prompt = (prompt + " " + self.agent.text(tail, self.lang)).strip()
        for _attempt in range(2):
            loop = asyncio.get_running_loop()
            self._awaiting = _Awaiting("confirm", loop.create_future())
            # In the transcript too: supervisors and the test call's debug view see what the caller was asked.
            self._record("agent", prompt, confirm=True)
            try:
                await self._say_and_wait(prompt)
                kind, value = await asyncio.wait_for(self._awaiting.fut, self._scaled(12.0))
            except TimeoutError:
                kind, value = "timeout", ""
            finally:
                self._awaiting = None
            if kind == "dtmf":
                if value in ("1", "2"):
                    return value == "1"
            elif kind == "text":
                yn = yes_no(value, self.lang)
                if yn is not None:
                    return yn
            prompt = self.agent.text(tail, self.lang)
        return False

    async def _supervisor_approval(self, call: ToolCall, policy: dict[str, Any]) -> tuple[bool, dict[str, Any]]:
        """Asks a supervisor (P3-04). The request shows in the console's approvals list (GET /sessions and
        the approval_requested event); a decision is published as approval_decided. With no decision in
        APPROVAL_TIMEOUT_S the action does not run and a person takes the conversation (approval_expired)."""
        approval_id = call.id
        fut: asyncio.Future[tuple[bool, dict[str, Any]]] = asyncio.get_running_loop().create_future()
        self._approval_futs[approval_id] = fut
        req = {"approval_id": approval_id, "tool": call.name, "arguments": call.arguments,
               "approver_roles": policy.get("approver_roles") or ["supervisor"], "reasons": policy.get("reasons", []),
               "requested_at": now_iso(), "timeout_s": APPROVAL_TIMEOUT_S}
        self.pending_approvals[approval_id] = req
        t0 = time.monotonic()
        await self._publish("approval_requested", req)
        wait = {"en": "I need a supervisor to approve this. Please hold for a moment.",
                "ar": "أحتاج إلى موافقة المشرف على ذلك. يرجى الانتظار لحظة."}
        self._say(self.agent.text(wait, self.lang))
        try:
            ok, approval = await asyncio.wait_for(fut, self._scaled(APPROVAL_TIMEOUT_S))
        except TimeoutError:
            waited = int((time.monotonic() - t0) * 1000 * self.d.speed)
            await self._publish("approval_expired", {"approval_id": approval_id, "tool": call.name, "waited_ms": waited})
            self._pending_handoff = ("policy", f"No supervisor approved {call.name} in time; the caller is waiting for it.")
            return False, {"expired": True}
        finally:
            self._approval_futs.pop(approval_id, None)
            self.pending_approvals.pop(approval_id, None)
        waited = int((time.monotonic() - t0) * 1000 * self.d.speed)
        await self._publish("approval_decided", {"approval_id": approval_id, "tool": call.name, "approved": ok,
                                                 "by": approval.get("by"), "role": approval.get("role"), "waited_ms": waited})
        return ok, approval

    async def _collect_digits(self, max_digits: int) -> str:
        fut: asyncio.Future[str] = asyncio.get_running_loop().create_future()
        self._collector = _DigitCollector(max_digits, fut)
        try:
            return await asyncio.wait_for(fut, self._scaled(15.0))
        except TimeoutError:
            return self._collector.digits if self._collector else ""
        finally:
            self._collector = None

    # ------------------------------------------------------------------ endings
    async def _on_brain_unavailable(self, e: BrainUnavailable) -> None:
        log.warning("session %s: AI unavailable (%s %s), fallback %s", self.info.session_id, e.status, e.code,
                    e.fallback)
        fb = e.fallback or {}
        if fb.get("action") == "dtmf_menu":
            sorry = {"en": "Sorry, I can't continue right now. Let me take you back to the menu.",
                     "ar": "عذراً، لا أستطيع المتابعة الآن. سأعيدك إلى القائمة."}
            await self._say_and_wait(self.agent.text(sorry, self.lang), interruptible=False)
            await self._finish("error", "dtmf_menu", reason="error", outputs={"menu": fb.get("target")})
            return
        await self._handoff("error", f"The AI could not answer ({e.code}).", from_responder=True,
                            queue=fb.get("target") if fb.get("action") == "human_queue" else None)

    async def _on_failure(self, what: str) -> None:
        if self.result is not None or self.state == "ending":
            return
        log.warning("session %s: %s failed, handing to a human", self.info.session_id, what)
        await self._publish("provider_failed", {"component": what})
        await self._handoff("error", f"The {what} component failed during the AI conversation.",
                            from_responder=False, speak=what != "tts")

    async def _emergency(self) -> None:
        self.state = "ending"
        if self._responder and not self._responder.done():
            self._responder.cancel()
        await self.speaker.interrupt(force=True)
        msg = {"en": "Connecting you to emergency help now.", "ar": "أقوم بتحويلك إلى الطوارئ الآن."}
        await self._say_and_wait(self.agent.text(msg, self.lang), interruptible=False)
        await self._finish("handoff", "emergency", reason="policy",
                           action=self.agent.outcomes.get("emergency"))

    def _sentiment(self) -> str:
        score = 0
        for e in self.transcript:
            if e["role"] != "caller":
                continue
            t = f" {fold(e['text'])} "
            score -= sum(1 for w in NEGATIVE if f" {w} " in t)
            score += sum(1 for w in POSITIVE if f" {w} " in t)
        return "negative" if score < 0 else "positive" if score > 0 else "neutral"

    def _identity(self) -> dict[str, Any]:
        ident = self.facts.get("identity")
        return ident if isinstance(ident, dict) else {"verified": False}

    @staticmethod
    def _rule_summary(hint: str, caller_lines: list[str]) -> str:
        """The written summary when the model gives none: the reason for the handover, then what the caller
        said before it (the last line is usually the request for a person, which the hint already holds)."""
        earlier = [x for x in caller_lines if x not in hint][-2:]
        if not hint:
            return " / ".join(caller_lines[-3:])[:600]
        return (hint + (" Before that the caller said: " + " / ".join(earlier) if earlier else ""))[:600]

    async def build_brief(self, reason: str, hint: str) -> dict[str, Any]:
        """The handoff brief for the human agent: a ~3 second spoken line plus a written summary."""
        caller_lines = [e["text"] for e in self.transcript if e["role"] == "caller"]
        tried = []
        for m in self.history:
            for c in m.get("tool_calls") or []:
                tried.append(c["name"])
        ident = self._identity()
        lang_name = LANG_NAMES.get(self.lang, self.lang)
        topic = self.intent or (" ".join(caller_lines[0].split()[:8]) if caller_lines else "an enquiry")
        brief = {
            "brief": f"{lang_name}-speaking caller, {'verified' if ident.get('verified') else 'not verified'}, "
                     f"about {topic}.",
            "summary": self._rule_summary(hint, caller_lines),
            "sentiment": self._sentiment(),
            "intent": self.intent,
        }
        try:
            convo = "\n".join(f"{e['role']}: {e['text']}" for e in self.transcript[-20:])
            raw = await self.d.brain.complete(
                self.info.tenant_id, self.info.call_id + ":brief",
                system="Summarise this phone call for the human agent taking it over. Answer JSON with keys "
                       "brief (at most 12 words, said to the agent before the call connects), summary (at most "
                       "60 words), sentiment (negative, neutral or positive, from the caller's words only) and "
                       "intent (snake_case).",
                messages=[{"role": "user", "content": convo or hint or "(no conversation)"}],
                route=self.profile.summary_route, json_object=True, timeout_s=self._scaled(2.5))
            data = json.loads(raw)
            for k in ("brief", "summary", "sentiment", "intent"):
                if isinstance(data.get(k), str) and data[k].strip():
                    brief[k] = data[k].strip()
            if brief["sentiment"] not in ("negative", "neutral", "positive"):
                brief["sentiment"] = self._sentiment()
        except (BrainUnavailable, ValueError, TypeError) as e:
            log.info("brief from rules (AI summary unavailable: %s)", e)
        brief.update({"identity": ident, "tried": tried, "actions": list(self.actions[-10:]), "reason": reason,
                      "language": self.lang, "agent": {"id": self.agent.id, "name": self.agent.name},
                      "turns": self.turns, "handed_over_at": now_iso()})
        if brief.get("intent"):
            self.intent = brief["intent"]
        return brief

    async def _handoff(self, reason: str, hint: str, *, from_responder: bool, queue: str | None = None,
                       speak: bool = True) -> None:
        if self.result is not None or (self.state == "ending" and not from_responder):
            return
        self.state = "ending"
        current = asyncio.current_task()
        if self._responder and not self._responder.done() and self._responder is not current:
            self._responder.cancel()
        if from_responder:
            await self.speaker.drain()
        else:
            await self.speaker.interrupt(force=True)
        h = self.agent.handoff
        brief_task = asyncio.ensure_future(self.build_brief(reason, hint))
        if speak:
            await self._say_and_wait(self.agent.text(h.say, self.lang), interruptible=False)
        brief = await brief_task
        queue_name = queue or h.queue
        target, enqueue = handoff_target(self.agent, self.lang, queue=queue, intent=self.intent)
        await self._publish("handoff_requested", {"queue": queue_name, "target": target, **brief})
        try:
            await self.d.calls.transfer(self.info.tenant_id, self.info.call_id, target, enqueue=enqueue,
                                        contact_id=self.info.contact_id)
        except CallControlError as e:
            log.warning("handoff transfer failed: %s", e)
            if h.fallback:
                try:
                    await self.d.calls.transfer(self.info.tenant_id, self.info.call_id, h.fallback,
                                                contact_id=self.info.contact_id)
                    await self._finish("handoff", "handoff", reason=reason, queue=None, summary=brief["summary"])
                    return
                except CallControlError as e2:
                    log.warning("handoff fallback failed: %s", e2)
            await self._finish("error", "handoff_failed", reason=reason, queue=queue_name, summary=brief["summary"])
            return
        await self._finish("handoff", "handoff", reason=reason, queue=queue_name, summary=brief["summary"])

    # ------------------------------------------------------------------ supervisor commands
    async def takeover(self, extension: str, by: str) -> dict[str, Any]:
        if self.result is not None or self.state == "ending":
            return {"ok": False, "code": "session_ending", "message": "the session is already ending"}
        self.state = "ending"
        self.taken_over_by = by
        if self._responder and not self._responder.done():
            self._responder.cancel()
        await self.speaker.interrupt(force=True)
        brief = await self.build_brief("supervisor", f"Taken over by a supervisor ({by}).")
        await self._publish("taken_over", {"by": by, "extension": extension, **brief})
        try:
            await self.d.calls.transfer(self.info.tenant_id, self.info.call_id,
                                        {"type": "extension", "value": extension}, contact_id=self.info.contact_id)
        except CallControlError as e:
            self.state = "listening"
            return {"ok": False, "code": e.code, "message": str(e)}
        await self._finish("handoff", "handoff", reason="supervisor", summary=brief["summary"])
        return {"ok": True}

    def whisper(self, text: str, by: str) -> dict[str, Any]:
        if self.result is not None:
            return {"ok": False, "code": "session_ended", "message": "the session has ended"}
        self.guidance.append(text.strip()[:500])
        self.transcript.append({"role": "supervisor", "text": text, "by": by, "at": now_iso(), "lang": self.lang})
        if self.mode == "speech_to_speech":
            return {"ok": True, "applies": "next model turn may ignore guidance in speech_to_speech mode"}
        return {"ok": True}

    def approve(self, approval_id: str, approved: bool, by: str, role: str) -> dict[str, Any]:
        fut = self._approval_futs.get(approval_id)
        if fut is None or fut.done():
            return {"ok": False, "code": "unknown_approval", "message": "no pending approval with that id"}
        fut.set_result((approved, {"role": role, "by": by}))
        return {"ok": True}

    async def end(self, by: str) -> dict[str, Any]:
        if self.result is not None or self.state == "ending":
            return {"ok": False, "code": "session_ending", "message": "the session is already ending"}
        self.state = "ending"
        if self._responder and not self._responder.done():
            self._responder.cancel()
        await self.speaker.interrupt(force=True)
        await self._say_and_wait(self.agent.text(self.agent.goodbye, self.lang), interruptible=False)
        await self._finish("contained", "ended_by_supervisor", action={"type": "hangup"})
        return {"ok": True}

    async def hand_over(self, reason: str = "other") -> None:
        """Shutdown drain: the runtime is going away, so give the caller to a human now."""
        await self._handoff(reason, "The AI service is restarting; continue the call.", from_responder=False)

    def checkpoint(self) -> dict[str, Any]:
        """What another runtime needs to hand this caller over if this process dies (P2-07, ADR 0011 s.9):
        who, which agent and queue, and enough of the conversation for a rule-made brief. While a card
        number may be spoken (payment step) the conversation is left out."""
        caller = [] if self._pci else [e["text"][:300] for e in self.transcript if e["role"] == "caller"][-5:]
        tried = [c["name"] for m in self.history for c in (m.get("tool_calls") or [])][-10:]
        target, enqueue = handoff_target(self.agent, self.lang, intent=self.intent)
        ident = self._identity()
        return {
            "v": 1, "session_id": self.info.session_id, "tenant_id": self.info.tenant_id, "call_id": self.info.call_id,
            "agent_id": self.agent.id, "agent_name": self.agent.name, "language": self.lang, "intent": self.intent,
            "contact_id": self.info.contact_id, "flow_id": self.info.flow_id, "started_at": self.started_at,
            "turns": self.turns, "state": self.state, "caller_lines": caller, "tried": tried,
            "actions": list(self.actions[-10:]), "identity_verified": bool(ident.get("verified")),
            "sentiment": self._sentiment(), "disclosed": self.disclosed, "queue": self.agent.handoff.queue,
            "target": target, "enqueue": enqueue, "ai_profile": self.profile.name,
        }

    def snapshot(self) -> dict[str, Any]:
        return {
            "session_id": self.info.session_id,
            "call_id": self.info.call_id,
            "agent_id": self.agent.id,
            "agent_name": self.agent.name,
            "state": self.state,
            "language": self.lang,
            "ai_profile": self.profile.name,
            "mode": self.mode,
            "started_at": self.started_at,
            "turns": self.turns,
            "barge_ins": self.barge_ins,
            "caller_number": self.info.caller_number,
            "pending_approvals": list(self.pending_approvals.values()),
            "sentiment": self._sentiment(),
            "result": None if self.result is None else self.result.__dict__,
        }

    # ------------------------------------------------------------------ speech-to-speech mode
    async def _run_s2s(self) -> None:
        assert self.d.s2s is not None
        try:
            self._s2s_stream = await self.d.s2s.open(
                tenant_id=self.info.tenant_id, call_id=self.info.call_id, instructions=self._system_prompt(),
                tools=self._tool_wires(), language=self.lang, sample_rate=self.t.sample_rate)
        except Exception as e:
            log.warning("speech-to-speech open failed: %s", e)
            await self._on_failure("speech_to_speech")
            return
        self.state = "listening"
        self._spawn(self._read_s2s())
        if self.agent.disclosure:
            await self._s2s_stream.say(self.agent.text(self.agent.disclosure, self.lang))
            self.disclosed = True

    def _s2s_segment(self, text: str) -> None:
        q: asyncio.Queue[bytes | None] = asyncio.Queue()
        self._s2s_seg_q = q

        async def audio() -> AsyncIterator[bytes]:
            while True:
                chunk = await q.get()
                if chunk is None:
                    return
                yield chunk

        self._cur_segments = [self.speaker.enqueue(text, audio())]

    async def _read_s2s(self) -> None:
        assert self._s2s_stream is not None
        async for ev in self._s2s_stream.events():
            if ev.kind == "audio":
                if self._s2s_seg_q is None:
                    self._s2s_segment("")
                assert self._s2s_seg_q is not None
                self._s2s_seg_q.put_nowait(ev.pcm)
            elif ev.kind == "agent_text":
                if ev.lang:
                    self._maybe_switch_language(ev.lang)
                if self._s2s_seg_q is not None:
                    self._s2s_seg_q.put_nowait(None)
                self._s2s_segment(ev.text)
                self.history.append({"role": "assistant", "content": ev.text})
                self._record("agent", ev.text)
            elif ev.kind == "turn_done":
                if self._s2s_seg_q is not None:
                    self._s2s_seg_q.put_nowait(None)
                    self._s2s_seg_q = None
            elif ev.kind == "interrupted":
                if self._s2s_seg_q is not None:
                    self._s2s_seg_q.put_nowait(None)
                    self._s2s_seg_q = None
                if self.speaker.active and self.speaker.interruptible:
                    self.barge_ins += 1
                    await self.speaker.interrupt()
            elif ev.kind == "caller_text":
                self._follow_language(ev.text, ev.lang)
                self.turns += 1
                self._record("caller", ev.text)
                self.history.append({"role": "user", "content": ev.text})
                if is_emergency(ev.text):
                    await self._emergency()
                    return
                if self.agent.handoff.on_caller_request and asks_for_human(ev.text):
                    await self._handoff("caller_request", f"Caller asked for a person: {ev.text}",
                                        from_responder=False)
                    return
            elif ev.kind == "tool_call":
                tc = ev.tool_call
                call = ToolCall(str(tc.get("id") or f"s2s_{self.tools_called}"), str(tc.get("name")),
                                dict(tc.get("arguments") or {}))
                result = await self._authorize_and_run(call)
                if self._pending_handoff:
                    reason, summary = self._pending_handoff
                    await self._handoff(reason, summary, from_responder=False)
                    return
                if self._pending_end:
                    outcome, summary = self._pending_end
                    await self.speaker.drain()
                    await self._finish("contained", outcome, summary=summary, action=self.agent.outcomes.get(outcome))
                    return
                await self._s2s_stream.send_tool_result(call.id, result)
