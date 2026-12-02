"""Stand-in speech providers for tests, demos and development without API keys or a GPU.

They work on real audio frames, so the runtime's VAD, end-of-turn, barge-in and pacing logic is
exercised exactly as on a call; only the words are scripted:

- `SimSpeechBus` carries what the simulated caller is saying (text + language) to the recognizer.
- `SimRecognizer` "hears" loud frames and reveals the scripted words in proportion to the audio it
  has received, with partials, endpointing and `finalize` like a streaming STT service.
- `ToneSynthesizer` turns text into a tone whose length follows the text, and logs what was said.
- `SimSpeechToSpeech` imitates a realtime speech-to-speech model.
"""

from __future__ import annotations

import asyncio
import math
from collections import deque
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any

from ..audio import FRAME_MS, rms, tone
from .base import ProviderError, S2SEvent, SttResult

LOUD_RMS = 400.0


@dataclass
class SimUtterance:
    text: str
    lang: str = "en"
    audio_ms: float = 0.0
    heard_ms: float = 0.0

    def revealed(self) -> str:
        words = self.text.split()
        if not words:
            return ""
        if self.audio_ms <= 0:
            return self.text
        n = min(len(words), math.ceil(len(words) * self.heard_ms / self.audio_ms))
        return " ".join(words[:n])


class SimSpeechBus:
    def __init__(self) -> None:
        self._q: deque[SimUtterance] = deque()

    def say(self, text: str, lang: str = "en", audio_ms: float = 0.0) -> None:
        self._q.append(SimUtterance(text, lang, audio_ms))

    def next(self) -> SimUtterance:
        return self._q.popleft() if self._q else SimUtterance("", "en")


class SimRecognizerStream:
    def __init__(self, bus: SimSpeechBus, *, partial_every_ms: int, endpoint_ms: int, fail_after_ms: float | None):
        self.bus = bus
        self.partial_every_ms = partial_every_ms
        self.endpoint_ms = endpoint_ms
        self.fail_after_ms = fail_after_ms
        self.languages: list[str] = []
        self._q: asyncio.Queue[SttResult | None] = asyncio.Queue()
        self._cur: SimUtterance | None = None
        self._since_partial = 0.0
        self._silence = 0.0
        self._total_ms = 0.0
        self.closed = False
        self.frames = 0

    async def write(self, pcm: bytes) -> None:
        self.frames += 1
        self._total_ms += FRAME_MS
        if self.fail_after_ms is not None and self._total_ms >= self.fail_after_ms:
            raise ProviderError("simulated STT failure")
        if rms(pcm) > LOUD_RMS:
            if self._cur is None:
                self._cur = self.bus.next()
                self._since_partial = 0.0
            self._cur.heard_ms += FRAME_MS
            self._since_partial += FRAME_MS
            self._silence = 0.0
            if self._since_partial >= self.partial_every_ms:
                self._since_partial = 0.0
                self._q.put_nowait(SttResult("partial", self._cur.revealed(), self._cur.lang))
        elif self._cur is not None:
            self._silence += FRAME_MS
            if self._silence >= self.endpoint_ms:
                self._emit_final(False)

    def _emit_final(self, from_finalize: bool) -> None:
        cur, self._cur = self._cur, None
        if cur is None:
            self._q.put_nowait(SttResult("final", "", None, from_finalize=from_finalize))
            return
        cur.heard_ms = max(cur.heard_ms, cur.audio_ms)  # the recogniser has all the audio by now
        self._q.put_nowait(SttResult("final", cur.revealed(), cur.lang, confidence=0.95, from_finalize=from_finalize))

    async def finalize(self) -> None:
        self._emit_final(True)

    async def set_languages(self, hints: list[str]) -> None:
        self.languages = list(hints)

    async def results(self) -> AsyncIterator[SttResult]:
        while True:
            r = await self._q.get()
            if r is None:
                return
            yield r

    async def close(self) -> None:
        self.closed = True
        self._q.put_nowait(None)


class SimRecognizer:
    name = "sim"
    locality = "local"

    def __init__(self, bus: SimSpeechBus, *, partial_every_ms: int = 200, endpoint_ms: int = 700,
                 fail_after_ms: float | None = None):
        self.bus = bus
        self.partial_every_ms = partial_every_ms
        self.endpoint_ms = endpoint_ms
        self.fail_after_ms = fail_after_ms
        self.streams: list[SimRecognizerStream] = []

    async def open(self, *, tenant_id: str, call_id: str, language_hints: list[str], sample_rate: int):
        s = SimRecognizerStream(self.bus, partial_every_ms=self.partial_every_ms, endpoint_ms=self.endpoint_ms,
                                fail_after_ms=self.fail_after_ms)
        s.languages = list(language_hints)
        self.streams.append(s)
        return s


@dataclass
class SpokenLine:
    text: str
    lang: str
    voice: str | None


class ToneSynthesizer:
    """Text -> tone. Duration follows text length (default 45 ms per character, at least 300 ms)."""

    name = "tone"
    locality = "local"

    def __init__(self, ms_per_char: float = 45.0, first_chunk_ms: float = 0.0, chunk_ms: int = 100,
                 fail: bool = False):
        self.ms_per_char = ms_per_char
        self.first_chunk_ms = first_chunk_ms
        self.chunk_ms = chunk_ms
        self.fail = fail
        self.spoken: list[SpokenLine] = []

    async def synthesize(self, text: str, *, lang: str, voice: str | None, sample_rate: int) -> AsyncIterator[bytes]:
        if self.fail:
            raise ProviderError("simulated TTS failure")
        self.spoken.append(SpokenLine(text, lang, voice))
        total = max(300.0, len(text) * self.ms_per_char)
        if self.first_chunk_ms:
            await asyncio.sleep(self.first_chunk_ms / 1000)
        freq = 330.0 if lang.startswith("ar") else 220.0
        done = 0.0
        while done < total:
            n = min(self.chunk_ms, total - done)
            yield tone(n, sample_rate, freq, 0.25)
            done += n
            await asyncio.sleep(0)


# --- speech-to-speech stand-in ----------------------------------------------------------------

Responder = Callable[[str, str], "str | dict[str, Any]"]


@dataclass
class SimS2SStream:
    bus: SimSpeechBus
    responder: Responder
    sample_rate: int
    ms_per_char: float = 45.0
    endpoint_ms: int = 500
    events_q: asyncio.Queue[S2SEvent | None] = field(default_factory=asyncio.Queue)
    _cur: SimUtterance | None = None
    _silence: float = 0.0
    _speaking_task: asyncio.Task[None] | None = None
    said: list[str] = field(default_factory=list)
    _agent_spoke: bool = False

    async def write(self, pcm: bytes) -> None:
        if rms(pcm) > LOUD_RMS:
            if self._cur is None:
                self._cur = self.bus.next()
                if self._speaking_task and not self._speaking_task.done():
                    self._speaking_task.cancel()
                if self._agent_spoke:  # like a realtime model's "speech started" while it may be talking
                    self._agent_spoke = False
                    self.events_q.put_nowait(S2SEvent("interrupted"))
            self._cur.heard_ms += FRAME_MS
            self._silence = 0.0
        elif self._cur is not None:
            self._silence += FRAME_MS
            if self._silence >= self.endpoint_ms:
                u, self._cur = self._cur, None
                self.events_q.put_nowait(S2SEvent("caller_text", text=u.text, lang=u.lang))
                reply = self.responder(u.text, u.lang)
                if isinstance(reply, dict):
                    self.events_q.put_nowait(S2SEvent("tool_call", tool_call=reply))
                else:
                    self._start_speaking(reply, u.lang)

    def _start_speaking(self, text: str, lang: str) -> None:
        async def run() -> None:
            self._agent_spoke = True
            self.said.append(text)
            self.events_q.put_nowait(S2SEvent("agent_text", text=text, lang=lang))
            total = max(300.0, len(text) * self.ms_per_char)
            done = 0.0
            while done < total:
                n = min(100.0, total - done)
                self.events_q.put_nowait(S2SEvent("audio", pcm=tone(n, self.sample_rate, 260.0, 0.25)))
                done += n
                await asyncio.sleep(0)
            self.events_q.put_nowait(S2SEvent("turn_done"))

        self._speaking_task = asyncio.ensure_future(run())

    async def send_tool_result(self, call_id: str, result: Any) -> None:
        self._start_speaking(f"Done. {result.get('say', '') if isinstance(result, dict) else ''}".strip(), "en")

    async def say(self, text: str) -> None:
        self._start_speaking(text, "en")

    async def events(self) -> AsyncIterator[S2SEvent]:
        while True:
            e = await self.events_q.get()
            if e is None:
                return
            yield e

    async def close(self) -> None:
        if self._speaking_task:
            self._speaking_task.cancel()
        self.events_q.put_nowait(None)


class SimSpeechToSpeech:
    name = "sim-s2s"
    locality = "local"

    def __init__(self, bus: SimSpeechBus, responder: Responder | None = None):
        self.bus = bus
        self.responder = responder or (lambda text, lang: f"You said {text}")
        self.streams: list[SimS2SStream] = []

    async def open(self, *, tenant_id: str, call_id: str, instructions: str, tools: list[dict[str, Any]],
                   language: str, sample_rate: int) -> SimS2SStream:
        s = SimS2SStream(self.bus, self.responder, sample_rate)
        self.streams.append(s)
        return s
