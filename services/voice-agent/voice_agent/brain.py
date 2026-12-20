"""The agent's reasoning, always through services/ai-gateway.

The runtime never calls a model provider directly: the gateway applies routing and failover,
redaction, injection filters, topic limits, budgets and the deterministic tool policy. This module
is the gateway client (`GatewayBrain`) plus `ScriptedBrain`, a stand-in with the same interface
for tests and demos without a gateway.
"""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

import aiohttp


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any]
    policy: dict[str, Any] | None = None

    def wire(self) -> dict[str, Any]:
        return {"id": self.id, "name": self.name, "arguments": self.arguments}


@dataclass
class BrainEvent:
    kind: Literal["delta", "done"]
    text: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    stop_reason: str = ""
    provider_state: dict[str, Any] | None = None
    output_text: str = ""
    # stop_reason "blocked": the topic that always goes to a person (P2-05).
    blocked_topic: str = ""


class BrainUnavailable(Exception):
    """The gateway could not answer. `fallback` is its deterministic next step (human_queue, dtmf_menu)."""

    def __init__(self, message: str, *, code: str = "unavailable", status: int = 0,
                 fallback: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.fallback = fallback


class Brain(Protocol):
    def respond(self, tenant_id: str, conversation_id: str, *, system: str, messages: list[dict[str, Any]],
                tools: list[dict[str, Any]], context: dict[str, Any], route: str,
                max_output_tokens: int = 400, deny_topics: list[str] | None = None) -> AsyncIterator[BrainEvent]: ...

    async def authorize(self, tenant_id: str, conversation_id: str, call: ToolCall,
                        context: dict[str, Any]) -> dict[str, Any]: ...

    async def complete(self, tenant_id: str, conversation_id: str, *, system: str, messages: list[dict[str, Any]],
                       route: str, json_object: bool = False, timeout_s: float = 3.0) -> str: ...


def _tool_calls(raw: list[dict[str, Any]] | None) -> list[ToolCall]:
    return [ToolCall(str(c.get("id") or ""), str(c.get("name")), dict(c.get("arguments") or {}), c.get("policy"))
            for c in raw or []]


class GatewayBrain:
    def __init__(self, base_url: str, tokens: Any, *, timeout_s: float = 20.0,
                 session: aiohttp.ClientSession | None = None):
        self.base = base_url.rstrip("/")
        self.tokens = tokens
        self.timeout = aiohttp.ClientTimeout(total=timeout_s, sock_read=timeout_s)
        self._session = session

    async def _http(self) -> aiohttp.ClientSession:
        if self._session is None or self._session.closed:
            self._session = aiohttp.ClientSession()
        return self._session

    async def close(self) -> None:
        if self._session and not self._session.closed:
            await self._session.close()

    def _headers(self, tenant_id: str, conversation_id: str) -> dict[str, str]:
        h = {"Content-Type": "application/json", "X-Correlation-Id": conversation_id}
        tok = self.tokens.get("ai-gateway", tenant_id)
        if tok:
            h["Authorization"] = f"Bearer {tok}"
        return h

    @staticmethod
    async def _problem(resp: aiohttp.ClientResponse) -> BrainUnavailable:
        try:
            p = await resp.json(content_type=None)
        except Exception:
            p = {}
        return BrainUnavailable(p.get("detail") or p.get("title") or f"gateway HTTP {resp.status}",
                                code=p.get("code") or "http_error", status=resp.status, fallback=p.get("fallback"))

    async def respond(self, tenant_id: str, conversation_id: str, *, system: str, messages: list[dict[str, Any]],
                      tools: list[dict[str, Any]], context: dict[str, Any], route: str,
                      max_output_tokens: int = 400, deny_topics: list[str] | None = None) -> AsyncIterator[BrainEvent]:
        body = {"conversation_id": conversation_id, "route": route, "system": system, "messages": messages,
                "tools": tools, "context": context, "stream": True, "max_output_tokens": max_output_tokens,
                # A blocked topic (the company's or this agent's) comes back empty: the session hands over.
                "topic_action": "handover"}
        if deny_topics:
            body["deny_topics"] = deny_topics
        url = f"{self.base}/api/v1/tenants/{tenant_id}/ai/chat"
        try:
            http = await self._http()
            async with http.post(url, json=body, headers=self._headers(tenant_id, conversation_id),
                                 timeout=self.timeout) as resp:
                if resp.status != 200:
                    raise await self._problem(resp)
                if "text/event-stream" not in resp.headers.get("Content-Type", ""):
                    data = await resp.json()
                    if data.get("output_text"):
                        yield BrainEvent("delta", text=data["output_text"])
                    yield self._done(data)
                    return
                event, buf = "", []
                async for raw in resp.content:
                    line = raw.decode("utf-8").rstrip("\r\n")
                    if line.startswith("event:"):
                        event = line[6:].strip()
                    elif line.startswith("data:"):
                        buf.append(line[5:].lstrip())
                    elif line == "" and event:
                        data = json.loads("\n".join(buf)) if buf else {}
                        if event == "delta":
                            yield BrainEvent("delta", text=data.get("text", ""))
                        elif event == "completion":
                            yield self._done(data)
                            return
                        elif event == "error":
                            raise BrainUnavailable(data.get("detail") or "stream error", code=data.get("code", "error"),
                                                   status=data.get("status", 503), fallback=data.get("fallback"))
                        event, buf = "", []
                raise BrainUnavailable("stream ended without completion", code="stream_interrupted", status=503)
        except BrainUnavailable:
            raise
        except (aiohttp.ClientError, TimeoutError) as e:
            raise BrainUnavailable(f"gateway unreachable: {e}", code="gateway_unreachable") from e

    @staticmethod
    def _done(data: dict[str, Any]) -> BrainEvent:
        return BrainEvent("done", tool_calls=_tool_calls(data.get("tool_calls")), stop_reason=data.get("stop_reason", ""),
                          provider_state=data.get("provider_state"), output_text=data.get("output_text", ""),
                          blocked_topic=(data.get("guardrails") or {}).get("topic_blocked") or "")

    async def authorize(self, tenant_id: str, conversation_id: str, call: ToolCall,
                        context: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.base}/api/v1/tenants/{tenant_id}/ai/tool_authorizations"
        body = {"conversation_id": conversation_id, "tool_call": call.wire(), "context": context}
        try:
            http = await self._http()
            async with http.post(url, json=body, headers=self._headers(tenant_id, conversation_id),
                                 timeout=aiohttp.ClientTimeout(total=3)) as resp:
                if resp.status != 200:
                    raise await self._problem(resp)
                body = await resp.json()
                policy = body.get("policy") or {"decision": "deny", "reasons": ["no policy in reply"]}
                if body.get("grant") and policy.get("decision") == "allow":
                    # ADR 0023: the single-use action grant goes with the call to the service that runs it.
                    policy = {**policy, "grant": body["grant"], "grant_id": body.get("grant_id")}
                return policy
        except (aiohttp.ClientError, TimeoutError) as e:
            # Fail closed: a tool never runs without a positive decision.
            return {"decision": "deny", "reasons": [f"authorization unavailable: {e}"]}

    async def complete(self, tenant_id: str, conversation_id: str, *, system: str, messages: list[dict[str, Any]],
                       route: str, json_object: bool = False, timeout_s: float = 3.0) -> str:
        url = f"{self.base}/api/v1/tenants/{tenant_id}/ai/chat"
        body: dict[str, Any] = {"conversation_id": conversation_id, "route": route, "system": system,
                                "messages": messages, "max_output_tokens": 400}
        if json_object:
            body["response_format"] = {"type": "json_object"}
        try:
            http = await self._http()
            async with http.post(url, json=body, headers=self._headers(tenant_id, conversation_id),
                                 timeout=aiohttp.ClientTimeout(total=timeout_s)) as resp:
                if resp.status != 200:
                    raise await self._problem(resp)
                return (await resp.json()).get("output_text", "")
        except (aiohttp.ClientError, TimeoutError) as e:
            raise BrainUnavailable(f"gateway unreachable: {e}", code="gateway_unreachable") from e


# --- stand-in -----------------------------------------------------------------------------------


@dataclass
class Reply:
    text: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)


Rule = tuple[str, "Reply | Callable[[str, list[dict[str, Any]]], Reply]"]
PolicyFn = Callable[[ToolCall, dict[str, Any]], dict[str, Any]]


class ScriptedBrain:
    """Rule-based stand-in for the gateway. `rules` are (regex over the last caller turn, Reply);
    `after_tool` answers once tool results are in. `policy` decides tool calls like the gateway would."""

    def __init__(self, rules: list[Rule] | None = None, *, default: str = "Okay.",
                 after_tool: Callable[[list[dict[str, Any]]], Reply] | None = None,
                 policy: dict[str, PolicyFn] | None = None, first_token_s: float = 0.0, word_s: float = 0.0,
                 fail: BrainUnavailable | None = None):
        self.rules = rules or []
        self.default = default
        self.after_tool = after_tool
        self.policy = policy or {}
        self.first_token_s = first_token_s
        self.word_s = word_s
        self.fail = fail
        self.requests: list[dict[str, Any]] = []
        self.authorizations: list[tuple[ToolCall, dict[str, Any], dict[str, Any]]] = []
        self._n = 0

    def _decide(self, call: ToolCall, context: dict[str, Any]) -> dict[str, Any]:
        fn = self.policy.get(call.name)
        if fn is None:
            return {"tool": call.name, "call_id": call.id, "decision": "allow", "arguments": call.arguments}
        d = fn(call, context)
        d.setdefault("tool", call.name)
        d.setdefault("call_id", call.id)
        d.setdefault("arguments", call.arguments)
        return d

    async def respond(self, tenant_id: str, conversation_id: str, *, system: str, messages: list[dict[str, Any]],
                      tools: list[dict[str, Any]], context: dict[str, Any], route: str,
                      max_output_tokens: int = 400, deny_topics: list[str] | None = None) -> AsyncIterator[BrainEvent]:
        self.requests.append({"system": system, "messages": [dict(m) for m in messages], "tools": tools,
                              "context": context, "route": route, "deny_topics": list(deny_topics or [])})
        if self.fail:
            raise self.fail
        said = next((m.get("content", "") for m in reversed(messages) if m.get("role") == "user"), "").lower()
        hit = next((t for t in deny_topics or [] if t.lower() in said), None)
        if hit:
            # Like the gateway with topic_action handover: no model call, an empty blocked answer.
            yield BrainEvent("done", stop_reason="blocked", blocked_topic=hit)
            return
        if self.first_token_s:
            await asyncio.sleep(self.first_token_s)
        last = messages[-1] if messages else {}
        if last.get("role") == "tool" and self.after_tool:
            reply = self.after_tool(messages)
        else:
            text = next((m.get("content", "") for m in reversed(messages) if m.get("role") == "user"), "")
            reply = Reply(self.default)
            for pattern, r in self.rules:
                if re.search(pattern, text, re.IGNORECASE):
                    reply = r(text, messages) if callable(r) else r
                    break
        for i, w in enumerate(reply.text.split(" ")):
            if self.word_s:
                await asyncio.sleep(self.word_s)
            yield BrainEvent("delta", text=(" " if i else "") + w)
        calls = []
        for c in reply.tool_calls:
            self._n += 1
            call = ToolCall(c.id or f"call_{self._n}", c.name, dict(c.arguments))
            call.policy = self._decide(call, context)
            calls.append(call)
        yield BrainEvent("done", tool_calls=calls, stop_reason="tool_use" if calls else "end_turn",
                         output_text=reply.text)

    async def authorize(self, tenant_id: str, conversation_id: str, call: ToolCall,
                        context: dict[str, Any]) -> dict[str, Any]:
        d = self._decide(call, context)
        self.authorizations.append((call, dict(context), d))
        return d

    async def complete(self, tenant_id: str, conversation_id: str, *, system: str, messages: list[dict[str, Any]],
                       route: str, json_object: bool = False, timeout_s: float = 3.0) -> str:
        if self.fail:
            raise self.fail
        raise BrainUnavailable("scripted brain has no summariser", code="not_supported")
