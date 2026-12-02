"""A simulated phone line: a transport for the runtime and a scripted caller on the other end.

The caller sends a continuous 20 ms audio stream in (accelerated) real time, like a phone does:
silence, or speech-like noise while it "says" something. Everything it receives is time-stamped in
the caller's own audio clock, so tests can measure barge-in the way a person would hear it: how
much agent audio still arrived after the caller started talking.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections import deque
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field

from .audio import FRAME_MS, frame_bytes, noise, rms, silence
from .providers.sim import SimSpeechBus
from .transport import AudioIn, Dtmf, MarkPlayed, Paused, Resumed, Stopped, TransportEvent


@dataclass
class Received:
    t_ms: float  # caller clock when the frame arrived
    loud: bool


class SimTransport:
    supports_marks = True

    def __init__(self, line: SimLine):
        self.line = line
        self.sample_rate = line.sample_rate
        self.q: asyncio.Queue[TransportEvent | None] = asyncio.Queue()
        self.closed: tuple[str, str | None] | None = None
        self.clears: list[float] = []

    async def events(self) -> AsyncIterator[TransportEvent]:
        while True:
            e = await self.q.get()
            if e is None:
                return
            yield e

    async def send_audio(self, pcm: bytes) -> None:
        if self.closed:
            return
        fb = frame_bytes(self.sample_rate)
        for i in range(0, len(pcm), fb):
            self.line.caller._receive(pcm[i : i + fb])

    async def clear(self) -> None:
        self.clears.append(self.line.caller.t_ms)

    async def mark(self, name: str) -> None:
        if self.line.echo_marks and not self.closed:
            self.q.put_nowait(MarkPlayed(name))

    async def close(self, reason: str, outcome: str | None = None) -> None:
        if not self.closed:
            self.closed = (reason, outcome)
            self.line.caller.closed.set()


class SimCaller:
    def __init__(self, line: SimLine):
        self.line = line
        self.t_ms = 0.0
        self._out: deque[bytes] = deque()
        self._task: asyncio.Task[None] | None = None
        self.received: list[Received] = []
        self.speech_starts: list[float] = []
        self.closed = asyncio.Event()
        self._sent_all = asyncio.Event()
        self._sent_all.set()
        self._seed = 1

    # --- control ---
    def start(self) -> None:
        self._task = asyncio.ensure_future(self._send_loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task

    async def _send_loop(self) -> None:
        rate = self.line.sample_rate
        quiet = silence(FRAME_MS, rate)
        interval = FRAME_MS / 1000 / self.line.speed
        loop = asyncio.get_running_loop()
        start = loop.time()
        n = 0
        while not self.closed.is_set():
            frame = self._out.popleft() if self._out else quiet
            if not self._out:
                self._sent_all.set()
            self.line.transport.q.put_nowait(AudioIn(frame))
            self.t_ms += FRAME_MS
            n += 1
            delay = start + n * interval - loop.time()
            await asyncio.sleep(max(0.0, delay))

    def _receive(self, frame: bytes) -> None:
        self.received.append(Received(self.t_ms, rms(frame) > 400))

    # --- caller actions ---
    async def say(self, text: str, lang: str = "en", ms: float | None = None, wait: bool = True) -> float:
        """Speak `text` for `ms` of audio (default ~55 ms per character). Returns the caller time it started."""
        ms = ms if ms is not None else max(400.0, 55.0 * len(text))
        self.line.bus.say(text, lang, ms)
        self._seed += 1
        pcm = noise(ms, self.line.sample_rate, 0.15, seed=self._seed)
        fb = frame_bytes(self.line.sample_rate)
        self._sent_all.clear()
        started = self.t_ms + FRAME_MS * len(self._out)
        self.speech_starts.append(started)
        for i in range(0, len(pcm) - fb + 1, fb):
            self._out.append(pcm[i : i + fb])
        if wait:
            await self._sent_all.wait()
        return started

    def press(self, digits: str) -> None:
        for d in digits:
            self.line.transport.q.put_nowait(Dtmf(d))

    def hangup(self) -> None:
        self.line.transport.q.put_nowait(Stopped("hangup"))
        self.closed.set()

    def pause(self, reason: str = "pci") -> None:
        self.line.transport.q.put_nowait(Paused(reason))

    def resume(self) -> None:
        self.line.transport.q.put_nowait(Resumed())

    # --- observations ---
    def agent_audio_ms(self, since: float = 0.0) -> float:
        return sum(FRAME_MS for r in self.received if r.loud and r.t_ms >= since)

    def last_agent_audio_t(self) -> float:
        loud = [r.t_ms for r in self.received if r.loud]
        return loud[-1] if loud else -1.0

    async def wait_until(self, pred: Callable[[], bool], timeout: float = 10.0) -> None:
        async def poll() -> None:
            while not pred():
                await asyncio.sleep(0.01)

        await asyncio.wait_for(poll(), timeout)

    async def wait_agent_spoke_then_quiet(self, quiet_ms: float = 400.0, timeout: float = 15.0) -> None:
        """Wait until the agent has said something and then stayed silent for `quiet_ms` (caller clock)."""
        before = self.agent_audio_ms()

        def done() -> bool:
            last = self.last_agent_audio_t()
            return self.agent_audio_ms() > before and last >= 0 and self.t_ms - last >= quiet_ms

        await self.wait_until(done, timeout)


@dataclass
class SimLine:
    sample_rate: int = 8000
    speed: float = 1.0
    echo_marks: bool = True
    bus: SimSpeechBus = field(default_factory=SimSpeechBus)

    def __post_init__(self) -> None:
        self.transport = SimTransport(self)
        self.caller = SimCaller(self)
