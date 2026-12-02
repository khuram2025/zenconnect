"""The WebSocket media stream from services/media-gateway (media-streams ADR).

Wire format, per stream:
- gateway -> runtime, first text frame: {"type":"start", "stream_id", "call_id", "tenant_id",
  "sample_rate", "channels", "legs"}; then binary 20 ms L16 little-endian frames (channels=2 is
  interleaved, ch0 = caller); text frames {"type":"dtmf","digit"}, {"type":"mark","name"} (echo of
  a mark once the audio before it has played), {"type":"pause","reason":"pci"}, {"type":"resume"},
  {"type":"stop","reason"}.
- runtime -> gateway: binary L16 mono frames at the same rate, paced in real time;
  {"type":"clear"} to drop queued playback at once; {"type":"mark","name"}; and, when the session
  ends, {"type":"end","reason","outcome"} before closing.
"""

from __future__ import annotations

import json
import logging
from collections.abc import AsyncIterator
from typing import Any

from aiohttp import WSMsgType, web

from .audio import deinterleave_first, frame_bytes
from .transport import AudioIn, Dtmf, MarkPlayed, Paused, Resumed, Stopped, TransportEvent

log = logging.getLogger("voice_agent.ws")


class WebSocketTransport:
    supports_marks = True

    def __init__(self, ws: web.WebSocketResponse, start: dict[str, Any]):
        self.ws = ws
        self.start = start
        self.sample_rate = int(start.get("sample_rate") or 8000)
        self.channels = int(start.get("channels") or 1)
        self._fb = frame_bytes(self.sample_rate)
        self._buf = b""
        self.closed = False

    async def events(self) -> AsyncIterator[TransportEvent]:
        async for msg in self.ws:
            if msg.type == WSMsgType.BINARY:
                pcm = msg.data
                if self.channels == 2:
                    pcm = deinterleave_first(pcm)
                self._buf += pcm
                while len(self._buf) >= self._fb:
                    frame, self._buf = self._buf[: self._fb], self._buf[self._fb :]
                    yield AudioIn(frame)
            elif msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except ValueError:
                    log.warning("ignoring non-JSON text frame")
                    continue
                t = data.get("type")
                digit = str(data.get("digit", ""))
                if t == "dtmf" and len(digit) == 1 and digit in "0123456789*#ABCD":
                    yield Dtmf(digit)
                elif t == "mark":
                    yield MarkPlayed(str(data.get("name", "")))
                elif t == "pause":
                    yield Paused(str(data.get("reason", "pci")))
                elif t == "resume":
                    yield Resumed()
                elif t == "stop":
                    yield Stopped(str(data.get("reason", "stop")))
                    return
            elif msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED, WSMsgType.ERROR):
                break
        yield Stopped("transport_closed")

    async def send_audio(self, pcm: bytes) -> None:
        if not self.closed and not self.ws.closed:
            await self.ws.send_bytes(pcm)

    async def clear(self) -> None:
        if not self.closed and not self.ws.closed:
            await self.ws.send_str('{"type":"clear"}')

    async def mark(self, name: str) -> None:
        if not self.closed and not self.ws.closed:
            await self.ws.send_str(json.dumps({"type": "mark", "name": name}))

    async def close(self, reason: str, outcome: str | None = None) -> None:
        if self.closed:
            return
        self.closed = True
        if not self.ws.closed:
            try:
                await self.ws.send_str(json.dumps({"type": "end", "reason": reason, "outcome": outcome}))
                await self.ws.close()
            except ConnectionError:
                pass
