"""Text-to-speech over the OpenAI-compatible `/v1/audio/speech` API.

One adapter covers OpenAI's cloud TTS and the common on-site servers that copy its API
(Kokoro-FastAPI, Speaches/Piper, openedai-speech), so the appliance can switch between cloud and
local speech with configuration only. `response_format: "pcm"` streams raw 16-bit mono at
`source_rate` (24 kHz for OpenAI and Kokoro), which is resampled to the call's rate as it arrives;
servers that can only return WAV use `response_format: "wav"` (not streamed).

Unverified against real servers (no keys or GPU yet); covered by a contract test with a fake server.
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator
from typing import Any

import aiohttp

from ..audio import from_wav, resample
from .base import ProviderError


class OpenAITTS:
    def __init__(self, name: str, *, base_url: str, model: str, voices: dict[str, str] | None = None,
                 default_voice: str = "alloy", api_key_env: str | None = None, locality: str = "cloud",
                 response_format: str = "pcm", source_rate: int = 24000, timeout_s: float = 10.0,
                 extra: dict[str, Any] | None = None):
        self.name = name
        self.base = base_url.rstrip("/")
        self.model = model
        self.voices = voices or {}
        self.default_voice = default_voice
        self.api_key_env = api_key_env
        self.locality = locality
        self.response_format = response_format
        self.source_rate = source_rate
        self.timeout = aiohttp.ClientTimeout(total=timeout_s, sock_read=timeout_s)
        self.extra = extra or {}
        self._http: aiohttp.ClientSession | None = None

    def available(self) -> bool:
        return not self.api_key_env or bool(os.environ.get(self.api_key_env))

    async def _session(self) -> aiohttp.ClientSession:
        if self._http is None or self._http.closed:
            self._http = aiohttp.ClientSession()
        return self._http

    async def close(self) -> None:
        if self._http and not self._http.closed:
            await self._http.close()

    async def synthesize(self, text: str, *, lang: str, voice: str | None, sample_rate: int) -> AsyncIterator[bytes]:
        headers = {"Content-Type": "application/json"}
        if self.api_key_env:
            key = os.environ.get(self.api_key_env)
            if not key:
                raise ProviderError(f"{self.name}: {self.api_key_env} is not set")
            headers["Authorization"] = f"Bearer {key}"
        body = {"model": self.model, "input": text, "response_format": self.response_format,
                "voice": voice or self.voices.get(lang) or self.voices.get(lang.split("-")[0]) or self.default_voice,
                **self.extra}
        try:
            http = await self._session()
            async with http.post(f"{self.base}/audio/speech", json=body, headers=headers, timeout=self.timeout) as r:
                if r.status != 200:
                    raise ProviderError(f"{self.name}: HTTP {r.status}: {(await r.text())[:200]}")
                if self.response_format == "wav":
                    pcm, rate = from_wav(await r.read())
                    yield resample(pcm, rate, sample_rate)
                    return
                carry = b""
                async for chunk in r.content.iter_chunked(4800):
                    data = carry + chunk
                    cut = len(data) - (len(data) % 2)
                    carry = data[cut:]
                    if cut:
                        yield resample(data[:cut], self.source_rate, sample_rate)
        except (aiohttp.ClientError, TimeoutError) as e:
            raise ProviderError(f"{self.name}: {e}") from e
