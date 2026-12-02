"""Audio transport: how call audio reaches the runtime and how the agent's voice goes back.

The session sees only this interface. Today's implementation is the WebSocket media stream that
pbx-control opens from FreeSWITCH (see the media-streams ADR and `ws_transport.py`); an RTP/SIP
leg or a LiveKit room can implement the same interface if the Phase 0 media benchmark picks one,
without touching session, handoff or events.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Protocol


@dataclass
class AudioIn:
    pcm: bytes  # one 20 ms frame of caller audio, L16 mono at the transport's sample rate


@dataclass
class Dtmf:
    digit: str


@dataclass
class MarkPlayed:
    name: str


@dataclass
class Paused:
    reason: str  # "pci": a payment step is running; audio and DTMF are withheld


@dataclass
class Resumed:
    pass


@dataclass
class Stopped:
    reason: str  # "hangup", "transfer", "error", ...


TransportEvent = AudioIn | Dtmf | MarkPlayed | Paused | Resumed | Stopped


class AudioTransport(Protocol):
    sample_rate: int
    supports_marks: bool

    def events(self) -> AsyncIterator[TransportEvent]: ...

    async def send_audio(self, pcm: bytes) -> None:
        """Play one frame (or a few) of agent audio. The caller paces; the transport must not buffer much."""

    async def clear(self) -> None:
        """Drop everything queued for playback now (barge-in)."""

    async def mark(self, name: str) -> None:
        """Ask to be told (MarkPlayed) when the audio sent so far has been played."""

    async def close(self, reason: str, outcome: str | None = None) -> None: ...
