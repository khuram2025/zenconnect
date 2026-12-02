"""Agent speech playback: real-time pacing, pause/resume for possible barge-in, and hard interrupt.

The runtime keeps the audio, not the media engine: frames go out at real-time pace with at most
`lead_frames` (default 3 = 60 ms) sent ahead. Stopping the voice is therefore "stop sending + clear
the engine's small buffer", which is what makes a sub-200 ms barge-in possible. Because we know how
many frames were actually played, we also know how much of a sentence the caller heard, so the
conversation history keeps only that part (the model is not told it said things nobody heard).
"""

from __future__ import annotations

import asyncio
import contextlib
import math
from collections import deque
from collections.abc import AsyncIterator
from dataclasses import dataclass

from .audio import FRAME_MS, frame_bytes
from .transport import AudioTransport


@dataclass
class PlayResult:
    completed: bool
    played_ms: float
    total_ms: float
    heard_text: str


class Segment:
    """One sentence of agent speech, synthesised ahead while earlier sentences play."""

    def __init__(self, text: str, audio: AsyncIterator[bytes], sample_rate: int, *, interruptible: bool = True,
                 seg_id: str = ""):
        self.text = text
        self.id = seg_id
        self.interruptible = interruptible
        self._audio = audio
        self._fb = frame_bytes(sample_rate)
        self.frames: list[bytes] = []
        self._pending = b""
        self.complete = False
        self.error: BaseException | None = None
        self._more = asyncio.Event()
        self.done: asyncio.Future[PlayResult] = asyncio.get_running_loop().create_future()
        self._task: asyncio.Task[None] | None = None

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.ensure_future(self._prefetch())

    async def _prefetch(self) -> None:
        try:
            async for chunk in self._audio:
                self._pending += chunk
                while len(self._pending) >= self._fb:
                    self.frames.append(self._pending[: self._fb])
                    self._pending = self._pending[self._fb :]
                self._more.set()
            if self._pending:
                self.frames.append(self._pending + b"\x00" * (self._fb - len(self._pending)))
        except asyncio.CancelledError:
            raise
        except Exception as e:  # provider failure: surfaced to the session through `error`
            self.error = e
        finally:
            self.complete = True
            self._more.set()

    async def frame(self, idx: int) -> bytes | None:
        while idx >= len(self.frames):
            if self.complete:
                return None
            self._more.clear()
            await self._more.wait()
        return self.frames[idx]

    def heard(self, played_frames: int) -> str:
        total = len(self.frames)
        if not self.complete or total == 0:
            total = max(total, 1)
        words = self.text.split()
        frac = min(1.0, played_frames / total)
        return " ".join(words[: math.floor(len(words) * frac + 1e-9)])

    def cancel(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()

    def resolve(self, res: PlayResult) -> None:
        if not self.done.done():
            self.done.set_result(res)


class Speaker:
    def __init__(self, transport: AudioTransport, *, speed: float = 1.0, lead_frames: int = 3,
                 mark_timeout_s: float = 1.0):
        self.t = transport
        self.sample_rate = transport.sample_rate
        self.interval = FRAME_MS / 1000 / speed
        self.lead = lead_frames
        self.mark_timeout_s = mark_timeout_s
        self._q: deque[Segment] = deque()
        self.current: Segment | None = None
        self._wake = asyncio.Event()
        self._paused = False
        self._interrupt = False
        self._marks: dict[str, asyncio.Future[None]] = {}
        self._idle = asyncio.Event()
        self._idle.set()
        self._seg_end = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._seq = 0
        self.frames_sent = 0

    def start(self) -> None:
        self._task = asyncio.ensure_future(self._run())

    async def stop(self) -> None:
        await self.interrupt(force=True)
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task

    # --- queueing ---
    def enqueue(self, text: str, audio: AsyncIterator[bytes], *, interruptible: bool = True) -> Segment:
        self._seq += 1
        seg = Segment(text, audio, self.sample_rate, interruptible=interruptible, seg_id=f"s{self._seq}")
        seg.start()
        self._q.append(seg)
        self._idle.clear()
        self._wake.set()
        return seg

    @property
    def active(self) -> bool:
        return self.current is not None or bool(self._q)

    @property
    def interruptible(self) -> bool:
        cur = self.current or (self._q[0] if self._q else None)
        return cur is None or cur.interruptible

    @property
    def paused(self) -> bool:
        return self._paused

    async def drain(self) -> None:
        await self._idle.wait()

    # --- barge-in controls ---
    def pause(self) -> bool:
        """Stop the voice at once (a caller may be interrupting). Returns False if not interruptible."""
        if not self.active or not self.interruptible:
            return False
        self._paused = True
        self._wake.set()
        return True

    def resume(self) -> None:
        if self._paused:
            self._paused = False
            self._wake.set()

    async def interrupt(self, force: bool = False) -> list[PlayResult]:
        """Drop the current and queued speech. Returns what each dropped segment got to play."""
        if not self.active:
            self._paused = False
            return []
        if not force and not self.interruptible:
            return []
        cur = self.current
        self._seg_end.clear()
        self._interrupt = True
        self._wake.set()
        results = []
        if cur is not None:
            while self.current is cur:  # wait until the play loop has stopped it and cleared the engine
                await self._seg_end.wait()
                self._seg_end.clear()
            if cur.done.done() and not cur.done.cancelled():
                results.append(cur.done.result())
        while self._q:
            seg = self._q.popleft()
            seg.cancel()
            r = PlayResult(False, 0.0, FRAME_MS * len(seg.frames), "")
            seg.resolve(r)
            results.append(r)
        self._interrupt = False
        self._paused = False
        self._idle.set()
        return results

    def on_mark(self, name: str) -> None:
        f = self._marks.pop(name, None)
        if f and not f.done():
            f.set_result(None)

    # --- playback loop ---
    async def _sleep(self, seconds: float) -> None:
        if seconds <= 0:
            return
        self._wake.clear()
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self._wake.wait(), seconds)

    async def _run(self) -> None:
        while True:
            if not self._q:
                self._idle.set()
                self._wake.clear()
                await self._wake.wait()
                continue
            seg = self._q.popleft()
            self.current = seg
            try:
                res = await self._play(seg)
            except asyncio.CancelledError:
                seg.resolve(PlayResult(False, 0.0, 0.0, ""))
                raise
            finally:
                self.current = None
                self._seg_end.set()
            seg.resolve(res)
            if not self._q:
                self._idle.set()

    async def _play(self, seg: Segment) -> PlayResult:
        loop = asyncio.get_running_loop()
        idx = 0
        next_time = loop.time()

        def ahead() -> int:
            return max(0, min(idx, math.ceil((next_time - loop.time()) / self.interval)))

        def result(completed: bool) -> PlayResult:
            played = idx if completed else idx - ahead()
            return PlayResult(completed, played * FRAME_MS, len(seg.frames) * FRAME_MS,
                              seg.text if completed else seg.heard(played))

        while True:
            if self._interrupt:
                res = result(False)
                await self.t.clear()
                seg.cancel()
                return res
            if self._paused and seg.interruptible:
                idx -= ahead()  # those frames were flushed, replay them on resume
                await self.t.clear()
                while self._paused and not self._interrupt:
                    self._wake.clear()
                    await self._wake.wait()
                next_time = loop.time()
                continue
            frame = await seg.frame(idx)
            if frame is None:
                if seg.error is not None and idx == 0:
                    return PlayResult(False, 0.0, 0.0, "")
                if await self._await_played(seg, next_time):
                    return result(True)
                continue  # paused or interrupted while the tail was playing: handled above
            wait = next_time - self.lead * self.interval - loop.time()
            if wait > 0:
                await self._sleep(wait)
                continue  # re-check pause/interrupt before sending
            await self.t.send_audio(frame)
            self.frames_sent += 1
            idx += 1
            next_time = max(next_time + self.interval, loop.time())

    async def _await_played(self, seg: Segment, next_time: float) -> bool:
        """Wait until the sent audio has played. False if a pause or interrupt came first."""
        loop = asyncio.get_running_loop()
        self._seq += 1
        name = f"{seg.id}.{self._seq}"
        fut: asyncio.Future[None] = loop.create_future()
        if self.t.supports_marks:
            self._marks[name] = fut
            await self.t.mark(name)
            end = loop.time() + max(0.0, next_time - loop.time()) + self.mark_timeout_s
        else:
            end = next_time
        try:
            while not fut.done():
                if self._interrupt or self._paused:
                    return False
                left = end - loop.time()
                if left <= 0:
                    break
                self._wake.clear()
                waiter = asyncio.ensure_future(self._wake.wait())
                await asyncio.wait({fut, waiter}, timeout=left, return_when=asyncio.FIRST_COMPLETED)
                waiter.cancel()
            return not (self._interrupt or self._paused)
        finally:
            self._marks.pop(name, None)
