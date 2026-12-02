"""Speech provider interfaces.

Speech-to-text is owned by the conversation-intelligence service (services/conv-intel, shared with
the agent copilot): the runtime is its client through `ZcSpeechRecognizer`. Text-to-speech and
speech-to-speech adapters live here. Every provider declares where it runs (`local` or `cloud`) so
an on-premises-only agent profile can refuse cloud providers before a call starts.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

Locality = Literal["local", "cloud"]


class ProviderError(Exception):
    """A speech provider failed; the session hands the call to a human rather than going silent."""


@dataclass
class SttResult:
    kind: Literal["partial", "final"]
    text: str
    lang: str | None = None
    confidence: float | None = None
    from_finalize: bool = False


class RecognizerStream(Protocol):
    async def write(self, pcm: bytes) -> None: ...

    async def finalize(self) -> None:
        """Ask for a final result for the audio so far (the runtime decided the turn ended)."""

    async def set_languages(self, hints: list[str]) -> None: ...

    def results(self) -> AsyncIterator[SttResult]: ...

    async def close(self) -> None: ...


class Recognizer(Protocol):
    name: str
    locality: Locality

    async def open(
        self, *, tenant_id: str, call_id: str, language_hints: list[str], sample_rate: int
    ) -> RecognizerStream: ...


class Synthesizer(Protocol):
    name: str
    locality: Locality

    def synthesize(self, text: str, *, lang: str, voice: str | None, sample_rate: int) -> AsyncIterator[bytes]:
        """Yield L16 mono PCM at `sample_rate` as soon as audio is available."""
        ...


# --- speech-to-speech -------------------------------------------------------------------------


@dataclass
class S2SEvent:
    """What a speech-to-speech model reports.

    kind: audio (agent speech), agent_text (transcript of agent speech), caller_text (transcript of
    caller speech), interrupted (the model heard the caller start talking), tool_call, turn_done.
    """

    kind: Literal["audio", "agent_text", "caller_text", "interrupted", "tool_call", "turn_done"]
    pcm: bytes = b""
    text: str = ""
    lang: str | None = None
    tool_call: dict[str, Any] = field(default_factory=dict)


class S2SStream(Protocol):
    async def write(self, pcm: bytes) -> None: ...

    async def send_tool_result(self, call_id: str, result: Any) -> None: ...

    async def say(self, text: str) -> None:
        """Make the model speak a fixed sentence (disclosure, handoff notice)."""

    def events(self) -> AsyncIterator[S2SEvent]: ...

    async def close(self) -> None: ...


class SpeechToSpeech(Protocol):
    name: str
    locality: Locality

    async def open(
        self,
        *,
        tenant_id: str,
        call_id: str,
        instructions: str,
        tools: list[dict[str, Any]],
        language: str,
        sample_rate: int,
    ) -> S2SStream: ...
