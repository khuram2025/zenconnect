"""Speech provider registry: builds providers from the `speech_providers` section of the agents file.

    "speech_providers": {
      "conv-intel": {"type": "zc-speech", "url": "ws://127.0.0.1:8102", "locality": "local"},
      "openai-tts": {"type": "openai-tts", "base_url": "https://api.openai.com/v1", "model": "gpt-4o-mini-tts",
                     "api_key_env": "OPENAI_API_KEY", "locality": "cloud"},
      "kokoro":     {"type": "openai-tts", "base_url": "http://127.0.0.1:8880/v1", "model": "kokoro",
                     "locality": "local", "voices": {"en": "af_heart"}},
      "tone":       {"type": "tone"}
    }
"""

from __future__ import annotations

from typing import Any

from .base import ProviderError
from .openai_tts import OpenAITTS
from .sim import SimRecognizer, SimSpeechBus, SimSpeechToSpeech, ToneSynthesizer
from .zc_speech import ZcSpeechRecognizer

BUILTIN = {"sim": {"type": "sim"}, "tone": {"type": "tone"}, "sim-s2s": {"type": "sim-s2s"}}


class ProviderRegistry:
    def __init__(self, specs: dict[str, dict[str, Any]], tokens: Any):
        self.specs = {**BUILTIN, **specs}
        self.tokens = tokens
        self._cache: dict[str, Any] = {}

    def get(self, name: str) -> Any:
        if name in self._cache:
            return self._cache[name]
        spec = self.specs.get(name)
        if spec is None:
            raise ProviderError(f"unknown speech provider {name!r}")
        kind = spec.get("type")
        kw = {k: v for k, v in spec.items() if k not in ("type", "$comment")}
        if kind == "sim":
            p: Any = SimRecognizer(SimSpeechBus())
        elif kind == "sim-s2s":
            p = SimSpeechToSpeech(SimSpeechBus())
        elif kind == "tone":
            p = ToneSynthesizer(**kw)
        elif kind == "zc-speech":
            p = ZcSpeechRecognizer(kw.pop("url"), self.tokens, **kw)
        elif kind == "openai-tts":
            p = OpenAITTS(name, **kw)
        else:
            raise ProviderError(f"provider {name!r}: unknown type {kind!r}")
        self._cache[name] = p
        return p

    async def close(self) -> None:
        for p in self._cache.values():
            close = getattr(p, "close", None)
            if close:
                await close()
