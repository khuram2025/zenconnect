"""Client for the shared speech-to-text service (services/conv-intel, owned by the copilot stream).

Contract agreed between the two streams (2026-12-02):
- WebSocket `ws://<host>:8102/api/v1/tenants/{tid}/speech/stt`, service JWT with aud "conv-intel"
  (Authorization header, or `?token=` for clients that cannot set headers).
- Client: `{type:"config", call_id, language_hints, sample_rate, encoding:"l16", channel_label}`,
  then binary 20 ms L16 mono frames; `{type:"finalize"}` asks for a final for the audio so far;
  `{type:"config", language_hints}` mid-stream switches languages.
- Server: `{type:"ready"}`, `{type:"partial"|"final", text, lang, start_ms, end_ms, confidence,
  from_finalize}`, `{type:"error", code, message}`. Text arrives already redacted.

Unverified until services/conv-intel is running; covered by a contract test against a fake server.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import AsyncIterator
from typing import Any

import aiohttp

from .base import ProviderError, SttResult


class ZcSpeechStream:
    def __init__(self, ws: aiohttp.ClientWebSocketResponse, http: aiohttp.ClientSession | None):
        self.ws = ws
        self._http = http
        self._q: asyncio.Queue[SttResult | Exception | None] = asyncio.Queue()
        self._reader = asyncio.ensure_future(self._read())

    async def _read(self) -> None:
        try:
            async for msg in self.ws:
                if msg.type != aiohttp.WSMsgType.TEXT:
                    continue
                data = json.loads(msg.data)
                t = data.get("type")
                if t in ("partial", "final"):
                    self._q.put_nowait(SttResult(t, data.get("text", ""), data.get("lang"), data.get("confidence"),
                                                 bool(data.get("from_finalize"))))
                elif t == "error":
                    self._q.put_nowait(ProviderError(f"{data.get('code')}: {data.get('message')}"))
                    return
        except Exception as e:
            self._q.put_nowait(ProviderError(str(e)))
            return
        self._q.put_nowait(None)

    async def write(self, pcm: bytes) -> None:
        if self.ws.closed:
            raise ProviderError("speech service connection closed")
        await self.ws.send_bytes(pcm)

    async def finalize(self) -> None:
        await self.ws.send_str(json.dumps({"type": "finalize"}))

    async def set_languages(self, hints: list[str]) -> None:
        await self.ws.send_str(json.dumps({"type": "config", "language_hints": hints}))

    async def results(self) -> AsyncIterator[SttResult]:
        while True:
            r = await self._q.get()
            if r is None:
                return
            if isinstance(r, Exception):
                raise r
            yield r

    async def close(self) -> None:
        self._reader.cancel()
        with contextlib.suppress(Exception):
            await self.ws.close()
        if self._http is not None:
            await self._http.close()


class ZcSpeechRecognizer:
    name = "conv-intel"

    def __init__(self, base_url: str, tokens: Any, *, locality: str = "local", ready_timeout_s: float = 2.0):
        self.base = base_url.rstrip("/")
        self.tokens = tokens
        self.locality = locality
        self.ready_timeout_s = ready_timeout_s

    async def open(self, *, tenant_id: str, call_id: str, language_hints: list[str], sample_rate: int) -> ZcSpeechStream:
        url = f"{self.base}/api/v1/tenants/{tenant_id}/speech/stt"
        headers = {}
        tok = self.tokens.get("conv-intel", tenant_id)
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        http = aiohttp.ClientSession()
        try:
            ws = await http.ws_connect(url, headers=headers, heartbeat=20, timeout=aiohttp.ClientWSTimeout(ws_close=2))
            await ws.send_str(json.dumps({"type": "config", "call_id": call_id, "language_hints": language_hints,
                                          "sample_rate": sample_rate, "encoding": "l16", "channel_label": "caller"}))
            msg = await asyncio.wait_for(ws.receive(), self.ready_timeout_s)
            if msg.type != aiohttp.WSMsgType.TEXT or json.loads(msg.data).get("type") != "ready":
                raise ProviderError(f"speech service did not accept the stream: {msg.data!r}"[:200])
        except (aiohttp.ClientError, TimeoutError) as e:
            await http.close()
            raise ProviderError(f"speech service unreachable: {e}") from e
        except ProviderError:
            await http.close()
            raise
        return ZcSpeechStream(ws, http)
