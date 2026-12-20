"""Satisfaction survey at the end of an AI-handled call (build plan P1-03).

When an agent with `survey.enabled` resolves a call, it asks for a 1-5 score before hanging up. The
channels service decides whether the caller may be asked (not opted out, call not surveyed yet) and keeps
the answer (POST /api/v1/tenants/{tid}/surveys/voice), next to chat and WhatsApp answers, so reporting can
show satisfaction by agent, AI agent and queue. A failure to reach channels never keeps the caller on the
line: the agent just says goodbye.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from dataclasses import dataclass
from typing import Any

import aiohttp

log = logging.getLogger("voice_agent.surveys")

_WORDS = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5,
    "واحد": 1, "واحده": 1, "اثنين": 2, "اثنان": 2, "ثنين": 2, "ثلاثه": 3, "ثلاث": 3, "اربعه": 4, "اربع": 4,
    "خمسه": 5, "خمس": 5,
}
_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
_OPT_OUT = re.compile(r"\b(stop|don'?t ask me|never ask|no more surveys?|opt ?out)\b|توقف|لا تسألني|لا تتصل")
_DECLINE = re.compile(r"^(no|nope|no thanks?|not now|skip|لا|لا شكرا|ليس الان)$")


def _fold(text: str) -> str:
    t = unicodedata.normalize("NFKC", text).lower().translate(_DIGITS)
    t = "".join(c for c in t if unicodedata.category(c) != "Mn" and c != "ـ")
    t = t.replace("ة", "ه").replace("أ", "ا").replace("إ", "ا").replace("آ", "ا")
    return re.sub(r"[^\w\s']", " ", t).strip()


@dataclass
class SpokenAnswer:
    score: int | None = None
    opt_out: bool = False
    declined: bool = False


def parse_spoken(text: str) -> SpokenAnswer:
    """A spoken answer: one score 1-5 (digit or word, English or Arabic), a refusal, or a stop. Anything else,
    or two different numbers, counts as declined (the caller is not asked twice)."""
    t = _fold(text)
    if _OPT_OUT.search(t):
        return SpokenAnswer(opt_out=True)
    words = t.split()
    found = {int(w) for w in words if w.isdigit() and 1 <= int(w) <= 5}
    found |= {_WORDS[w] for w in words if w in _WORDS}
    found |= {_WORDS[w[1:]] for w in words if w.startswith("و") and w[1:] in _WORDS}
    if len(found) == 1:
        return SpokenAnswer(score=found.pop())
    return SpokenAnswer(declined=True)


class SurveyClient:
    """The channels service's voice survey API, with the runtime's service token."""

    def __init__(self, base_url: str, tokens: Any = None, http: aiohttp.ClientSession | None = None):
        self.base = base_url.rstrip("/")
        self.tokens = tokens
        self._http = http

    async def _session(self) -> aiohttp.ClientSession:
        if self._http is None or self._http.closed:
            self._http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=3))
        return self._http

    def _headers(self, tenant_id: str, call_id: str) -> dict[str, str]:
        h = {"X-Correlation-Id": call_id}
        tok = self.tokens.get("channels", tenant_id) if self.tokens else None
        if tok:
            h["Authorization"] = f"Bearer {tok}"
        return h

    async def may_ask(self, tenant_id: str, call_id: str, caller: str | None) -> bool:
        http = await self._session()
        url = f"{self.base}/api/v1/tenants/{tenant_id}/surveys/voice/check"
        try:
            async with http.get(url, params={"caller": caller or "", "call_id": call_id},
                                headers=self._headers(tenant_id, call_id)) as r:
                if r.status != 200:
                    log.warning("survey check: HTTP %s", r.status)
                    return False
                return bool((await r.json()).get("ask"))
        except (aiohttp.ClientError, TimeoutError) as e:
            log.warning("survey check failed: %s", e)
            return False

    async def record(self, tenant_id: str, body: dict[str, Any]) -> bool:
        http = await self._session()
        url = f"{self.base}/api/v1/tenants/{tenant_id}/surveys/voice"
        try:
            async with http.post(url, json=body, headers=self._headers(tenant_id, str(body.get("call_id", "")))) as r:
                if r.status >= 300:
                    log.warning("survey record: HTTP %s %s", r.status, (await r.text())[:200])
                    return False
                return True
        except (aiohttp.ClientError, TimeoutError) as e:
            log.warning("survey record failed: %s", e)
            return False

    async def close(self) -> None:
        if self._http and not self._http.closed:
            await self._http.close()
