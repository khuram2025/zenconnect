"""AI off switches (ADR 0024): before an AI session takes a call, ask the AI gateway whether the voice agent
feature is on for this company. When it is off, or the gateway does not answer, the session is refused with the
agent's handover queue as the fallback, so pbx-control sends the caller straight to people instead of to an AI
that cannot think."""

from __future__ import annotations

import logging
import time
from typing import Any

import aiohttp

log = logging.getLogger("voice_agent.features")

FEATURE = "voice_agent"


class FeatureGate:
    """`await gate(tenant_id)` -> None when the voice agent may run, else (code, message).

    code is "ai_off" (a switch is off) or "ai_unavailable" (the gateway did not answer in time or failed).
    An older gateway without the switches endpoint (404) counts as on. Answers are cached for `ttl_s`
    seconds, failures for `fail_ttl_s`, so a burst of calls does not wait on a dead gateway one by one."""

    def __init__(self, base_url: str, tokens: Any, *, timeout_s: float = 1.5, ttl_s: float = 5.0,
                 fail_ttl_s: float = 2.0, session: aiohttp.ClientSession | None = None):
        self.base = base_url.rstrip("/")
        self.tokens = tokens
        self.timeout = aiohttp.ClientTimeout(total=timeout_s)
        self.ttl_s = ttl_s
        self.fail_ttl_s = fail_ttl_s
        self._session = session
        self._cache: dict[str, tuple[float, tuple[str, str] | None]] = {}

    async def close(self) -> None:
        if self._session and not self._session.closed:
            await self._session.close()

    async def __call__(self, tenant_id: str) -> tuple[str, str] | None:
        hit = self._cache.get(tenant_id)
        now = time.monotonic()
        if hit and hit[0] > now:
            return hit[1]
        verdict, ok = await self._ask(tenant_id)
        self._cache[tenant_id] = (now + (self.ttl_s if ok else self.fail_ttl_s), verdict)
        if verdict:
            log.warning("voice agent not available for tenant %s: %s (%s)", tenant_id, verdict[0], verdict[1])
        return verdict

    async def _ask(self, tenant_id: str) -> tuple[tuple[str, str] | None, bool]:
        headers = {}
        tok = self.tokens.get("ai-gateway", tenant_id)
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        url = f"{self.base}/api/v1/tenants/{tenant_id}/ai/features"
        try:
            if self._session is None or self._session.closed:
                self._session = aiohttp.ClientSession()
            async with self._session.get(url, headers=headers, timeout=self.timeout) as resp:
                if resp.status == 404:
                    return None, True
                if resp.status != 200:
                    return ("ai_unavailable", f"the AI gateway answered HTTP {resp.status}"), False
                body = await resp.json(content_type=None)
        except Exception as e:
            return ("ai_unavailable", f"the AI gateway did not answer ({type(e).__name__})"), False
        for f in body.get("features") or []:
            if isinstance(f, dict) and f.get("id") == FEATURE and f.get("enabled") is False:
                return ("ai_off", f"AI voice agents are turned off by the {f.get('off_by') or 'company'} admin"), True
        return None, True
