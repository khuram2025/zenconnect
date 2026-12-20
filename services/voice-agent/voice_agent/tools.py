"""Tools the agent can call.

Control tools (end the call, hand to a human, collect keypad digits) are run by the runtime itself.
Business tools (look up an order, issue a refund) run through an executor named in the agent's
config: `mock` returns a configured result, `http` POSTs the checked arguments to a URL.

Whatever the tool, the runtime only runs it after ai-gateway's binding authorisation says `allow`,
and then with the gateway's canonical arguments. Control tools therefore also need an entry in the
tenant's gateway policy (see services/ai-gateway/config/policy.dev.json).
"""

from __future__ import annotations

import asyncio
from typing import Any

import aiohttp

from .agents import Agent, ToolSpec

END_CALL = "end_call"
TRANSFER = "transfer_to_human"
COLLECT_DTMF = "collect_dtmf"
CONTROL_TOOLS = (END_CALL, TRANSFER, COLLECT_DTMF)

HANDOFF_REASONS = ["caller_request", "policy", "low_confidence", "other"]
DTMF_PURPOSES = ["account_number", "menu_choice", "date_of_birth", "confirmation", "reference_number", "other"]


def control_tool_specs(agent: Agent) -> list[dict[str, Any]]:
    outcomes = sorted(o for o in agent.outcomes if o not in ("handoff",)) or ["resolved"]
    return [
        {
            "name": END_CALL,
            "description": "End the conversation once the caller's need is met or they say goodbye. "
                           "Say your closing sentence before calling this.",
            "parameters": {
                "type": "object",
                "properties": {
                    "outcome": {"enum": outcomes},
                    "summary": {"type": "string", "maxLength": 500},
                },
                "required": ["outcome"],
                "additionalProperties": False,
            },
        },
        {
            "name": TRANSFER,
            "description": "Hand the call to a human colleague when the caller asks for one, when policy "
                           "requires it, or when you cannot help.",
            "parameters": {
                "type": "object",
                "properties": {
                    "reason": {"enum": HANDOFF_REASONS},
                    "summary": {"type": "string", "maxLength": 1000},
                },
                "required": ["reason"],
                "additionalProperties": False,
            },
        },
        {
            "name": COLLECT_DTMF,
            "description": "Ask the caller to type digits on their keypad (account or reference numbers, "
                           "menu choices). Never use it for card numbers or PINs: those use the secure payment flow.",
            "parameters": {
                "type": "object",
                "properties": {
                    "max_digits": {"type": "integer", "minimum": 1, "maximum": 20},
                    "purpose": {"enum": DTMF_PURPOSES},
                },
                "required": ["max_digits", "purpose"],
                "additionalProperties": False,
            },
        },
    ]


class ToolExecutionError(Exception):
    pass


class ToolRunner:
    def __init__(self, http: aiohttp.ClientSession | None = None, tokens: Any = None):
        self._http = http
        self.tokens = tokens

    async def _session(self) -> aiohttp.ClientSession:
        if self._http is None or self._http.closed:
            self._http = aiohttp.ClientSession()
        return self._http

    async def close(self) -> None:
        if self._http and not self._http.closed:
            await self._http.close()

    async def run(self, spec: ToolSpec, arguments: dict[str, Any], *, tenant_id: str, call_id: str,
                  grant: str | None = None, tool_call_id: str = "", dry_run: bool = False) -> Any:
        """dry_run (test calls, P2-04): integration actions are checked but change nothing; plain HTTP
        tools are not called at all, since nothing tells them it is a test."""
        ex = spec.executor or {}
        kind = ex.get("type", "mock")
        if dry_run and kind == "http":
            return {"test_call": True, "not_run": f"{spec.name} calls an outside address; a test call does not run it"}
        if kind == "mock":
            delay = float(ex.get("delay_ms", 0)) / 1000
            if delay:
                await asyncio.sleep(delay)
            if ex.get("error"):
                raise ToolExecutionError(str(ex["error"]))
            result = ex.get("result", {"ok": True})
            by_arg = ex.get("results_by_argument")
            if isinstance(by_arg, dict):
                key = str(arguments.get(by_arg.get("argument", ""), ""))
                result = by_arg.get("values", {}).get(key, result)
            return result
        if kind == "http":
            http = await self._session()
            timeout = aiohttp.ClientTimeout(total=float(ex.get("timeout_ms", 5000)) / 1000)
            body = {"tenant_id": tenant_id, "call_id": call_id, "tool": spec.name, "arguments": arguments}
            try:
                async with http.request(ex.get("method", "POST"), ex["url"], json=body, timeout=timeout) as r:
                    if r.status >= 300:
                        raise ToolExecutionError(f"HTTP {r.status}")
                    return await r.json(content_type=None)
            except (aiohttp.ClientError, TimeoutError) as e:
                raise ToolExecutionError(str(e)) from e
        if kind == "integration":
            # An action run by services/integrations (ADR 0023): the runtime's service token plus the AI
            # gateway's single-use grant for exactly these arguments. Write actions are refused without it.
            http = await self._session()
            tool = str(ex.get("tool") or spec.name)
            url = f"{ex['url'].rstrip('/')}/api/v1/tenants/{tenant_id}/integrations/tools/{tool}/invoke"
            headers = {"X-Correlation-Id": call_id}
            tok = self.tokens.get("integrations", tenant_id) if self.tokens else None
            if tok:
                headers["Authorization"] = f"Bearer {tok}"
            body = {"arguments": arguments, "conversation_id": call_id, "tool_call_id": tool_call_id}
            if dry_run:
                body["dry_run"] = True
            elif grant:
                body["grant"] = grant
            try:
                async with http.post(url, json=body, headers=headers,
                                     timeout=aiohttp.ClientTimeout(total=float(ex.get("timeout_ms", 8000)) / 1000)) as r:
                    payload = await r.json(content_type=None)
                    if r.status >= 300:
                        code = payload.get("code") if isinstance(payload, dict) else None
                        raise ToolExecutionError(f"{tool}: HTTP {r.status} {code or ''}".strip())
                    return payload.get("result") if isinstance(payload, dict) else payload
            except (aiohttp.ClientError, TimeoutError, ValueError) as e:
                raise ToolExecutionError(str(e)) from e
        if kind == "knowledge":
            # Knowledge search of services/conv-intel (shared with the agent copilot, ADR 0010).
            http = await self._session()
            q = str(arguments.get("query") or arguments.get("q") or "")[:300]
            params = {"q": q, "limit": str(ex.get("limit", 3))}
            if arguments.get("lang"):
                params["lang"] = str(arguments["lang"])
            headers = {}
            tok = self.tokens.get("conv-intel", tenant_id) if self.tokens else None
            if tok:
                headers["Authorization"] = f"Bearer {tok}"
            url = f"{ex['url'].rstrip('/')}/api/v1/tenants/{tenant_id}/knowledge/search"
            try:
                async with http.get(url, params=params, headers=headers,
                                    timeout=aiohttp.ClientTimeout(total=float(ex.get("timeout_ms", 3000)) / 1000)) as r:
                    if r.status >= 300:
                        raise ToolExecutionError(f"knowledge search HTTP {r.status}")
                    items = (await r.json()).get("items") or []
            except (aiohttp.ClientError, TimeoutError) as e:
                raise ToolExecutionError(str(e)) from e
            return {"results": [{"title": i.get("title"), "snippet": i.get("snippet"), "source": i.get("source_url")}
                                for i in items]}
        raise ToolExecutionError(f"unknown executor type {kind!r}")


def facts_from_result(spec: ToolSpec, result: Any) -> dict[str, Any]:
    """Facts a trusted tool result establishes, e.g. {"identity.verified": "verified"} -> facts.identity.verified."""
    out: dict[str, Any] = {}
    if not isinstance(result, dict):
        return out
    for path, key in spec.facts.items():
        if key in result:
            node = out
            parts = path.split(".")
            for p in parts[:-1]:
                node = node.setdefault(p, {})
            node[parts[-1]] = result[key]
    return out


def merge_facts(base: dict[str, Any], add: dict[str, Any]) -> dict[str, Any]:
    for k, v in add.items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            merge_facts(base[k], v)
        else:
            base[k] = v
    return base
