"""Sessions on this runtime: open (reserve + media token), attach the media stream, supervise."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import Any

from .agents import Agent, AgentCatalog, NodeOverrides, Profile, apply_overrides, handoff_target
from .auth import AuthError, MediaTokens
from .events import uuid7
from .session import Deps, SessionInfo, VoiceSession
from .transport import AudioTransport

log = logging.getLogger("voice_agent.manager")

SAMPLE_RATES = (8000, 16000)


@dataclass
class Pending:
    info: SessionInfo
    agent: Agent
    profile: Profile
    sample_rate: int
    expires: float


class OpenError(Exception):
    def __init__(self, code: str, message: str, fallback: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.fallback = fallback  # where pbx-control sends the caller instead (the agent's handover queue)

    def reply(self) -> dict[str, Any]:
        out: dict[str, Any] = {"ok": False, "code": self.code, "message": self.message}
        if self.fallback:
            out["fallback"] = self.fallback
        return out


# gate(tenant_id) -> None when AI sessions may run, else (code, message). See features.FeatureGate.
Gate = Callable[[str], Awaitable[tuple[str, str] | None]]


class SessionManager:
    def __init__(self, catalog: AgentCatalog, deps_for: Callable[[Profile], Deps], tokens: MediaTokens, *,
                 media_url: str, max_sessions: int = 50, default_sample_rate: int = 8000, gate: Gate | None = None):
        self.catalog = catalog
        self.gate = gate
        self.deps_for = deps_for
        self.tokens = tokens
        self.media_url = media_url
        self.max_sessions = max_sessions
        self.default_sample_rate = default_sample_rate
        self.pending: dict[str, Pending] = {}
        self.live: dict[str, VoiceSession] = {}
        self.tenant_of: dict[str, str] = {}
        self.durable: Any = None  # durable.Durable: checkpoints for a handover if this process dies (P2-07)

    def _expire(self) -> None:
        now = time.monotonic()
        for sid in [s for s, p in self.pending.items() if p.expires < now]:
            self.pending.pop(sid, None)

    @property
    def load(self) -> int:
        return len(self.live) + len(self.pending)

    async def open_gated(self, tenant_id: str, req: dict[str, Any]) -> dict[str, Any]:
        """open(), after the AI off switch (ADR 0024). When the voice agent is off for the company or the AI
        gateway does not answer, refuse with the agent's handover queue as the fallback, so the caller goes
        straight to people. A call this runtime already holds keeps its session (pbx-control retries)."""
        agent_id = req.get("agent_id")
        agent = self.catalog.agent(tenant_id, agent_id) if isinstance(agent_id, str) and agent_id else None
        if self.gate is not None and agent is not None and not self._holds(tenant_id, req.get("call_id")):
            verdict = await self.gate(tenant_id)
            if verdict:
                lang = req.get("language") if req.get("language") in agent.languages else agent.default_language
                target, enqueue = handoff_target(agent, lang)
                raise OpenError(verdict[0], verdict[1], fallback={**target, "enqueue": enqueue})
        return self.open(tenant_id, req)

    def _holds(self, tenant_id: str, call_id: Any) -> bool:
        infos = [p.info for p in self.pending.values()] + [s.info for s in self.live.values()]
        return any(i.call_id == call_id and i.tenant_id == tenant_id for i in infos)

    def open(self, tenant_id: str, req: dict[str, Any]) -> dict[str, Any]:
        """voice.cmd.session_open: check the agent and capacity, reserve a session, mint the media token."""
        self._expire()
        call_id = req.get("call_id")
        agent_id = req.get("agent_id")
        if not isinstance(call_id, str) or not call_id or not isinstance(agent_id, str) or not agent_id:
            raise OpenError("invalid", "call_id and agent_id are required")
        for p in list(self.pending.values()) + [s.info for s in self.live.values()]:  # idempotent per call
            info = p.info if isinstance(p, Pending) else p
            if info.call_id == call_id and info.tenant_id == tenant_id:
                if isinstance(p, Pending):
                    return self._reply(p)
                raise OpenError("already_active", "an AI session is already running for this call")
        if self.load >= self.max_sessions:
            raise OpenError("at_capacity", "no AI voice capacity left on this runtime")
        agent = self.catalog.agent(tenant_id, agent_id)
        if agent is None:
            raise OpenError("unknown_agent", f"no agent {agent_id!r} for this tenant")
        node = req.get("node") or {}
        if not isinstance(node, dict):
            raise OpenError("invalid", "node must be an object")
        try:
            overrides = NodeOverrides(**{k: node[k] for k in NodeOverrides.__dataclass_fields__ if k in node})
        except TypeError as e:
            raise OpenError("invalid", str(e)) from e
        agent = apply_overrides(agent, overrides)
        from .care import PROFILE, configure
        if agent.profile == PROFILE and not configure(agent, tenant_id, req):
            raise OpenError("unknown_agent", "restricted test profile")
        profile = self.catalog.profile(agent.profile)
        rate = int(req.get("sample_rate") or self.default_sample_rate)
        if rate not in SAMPLE_RATES:
            raise OpenError("invalid", f"sample_rate must be one of {SAMPLE_RATES}")
        inputs = req.get("inputs") or {}
        facts = req.get("facts") or {}
        if not isinstance(inputs, dict) or not isinstance(facts, dict):
            raise OpenError("invalid", "inputs and facts must be objects")
        info = SessionInfo(
            session_id=uuid7(), tenant_id=tenant_id, call_id=call_id, agent_id=agent_id,
            language=req.get("language") or overrides.language, caller_number=req.get("caller_number"),
            called_number=req.get("called_number"), contact_id=req.get("contact_id"), flow_id=req.get("flow_id"),
            inputs=inputs, facts=facts,
        )
        p = Pending(info, agent, profile, rate, time.monotonic() + self.tokens.ttl_s)
        self.pending[info.session_id] = p
        return self._reply(p)

    def _reply(self, p: Pending) -> dict[str, Any]:
        token = self.tokens.mint(p.info.session_id, p.info.call_id, p.info.tenant_id)
        lang = p.info.language if p.info.language in p.agent.languages else p.agent.default_language
        target, enqueue = handoff_target(p.agent, lang)
        # Where the media side sends the caller if the stream closes without an "end" frame (ADR 0011 s.3).
        return {"ok": True, "session_id": p.info.session_id, "url": self.media_url, "token": token,
                "sample_rate": p.sample_rate, "fallback": {**target, "enqueue": enqueue},
                "last_resort": p.agent.handoff.fallback}

    def claim(self, token: str, start: dict[str, Any]) -> Pending:
        claims = self.tokens.verify(token)
        p = self.pending.get(claims["session_id"])
        if p is None:
            raise AuthError("no pending session for this token")
        if start.get("call_id") != claims["call_id"] or start.get("tenant_id") != claims["tenant_id"]:
            raise AuthError("start frame does not match the session")
        return self.pending.pop(claims["session_id"])

    async def run(self, p: Pending, transport: AudioTransport) -> None:
        deps = self.deps_for(p.profile)
        from .care import PROFILE, CareSession
        cls = CareSession if p.profile.name == PROFILE else VoiceSession
        session = cls(p.info, p.agent, p.profile, transport, deps)
        sid = p.info.session_id
        self.live[sid] = session
        self.tenant_of[sid] = p.info.tenant_id
        if self.durable is not None:
            try:
                await self.durable.save(session)  # before the caller hears anything
            except Exception as e:
                log.warning("checkpoint of %s not written: %s", sid, e)
        direction = "outbound" if p.info.inputs.get("direction") == "outbound" else "inbound"
        log.info("session %s started: call %s agent %s %s", sid, p.info.call_id, p.info.agent_id, direction)
        result = None
        try:
            result = await session.run()
        finally:
            log.info("session %s ended: call %s outcome %s", sid, p.info.call_id,
                     result.outcome if result else "interrupted")
            self.live.pop(sid, None)
            self.tenant_of.pop(sid, None)
            if self.durable is not None:
                await self.durable.forget(p.info.tenant_id, sid)

    def find(self, tenant_id: str, session_or_call_id: str) -> VoiceSession | None:
        for s in self.live.values():
            if s.info.tenant_id == tenant_id and session_or_call_id in (s.info.session_id, s.info.call_id):
                return s
        return None

    def list(self, tenant_id: str) -> list[dict[str, Any]]:
        return [s.snapshot() for s in self.sessions(tenant_id)]

    def sessions(self, tenant_id: str) -> Iterable[VoiceSession]:
        return [s for s in self.live.values() if s.info.tenant_id == tenant_id]

    async def command(self, tenant_id: str, action: str, req: dict[str, Any], *, by: str,
                      role: str = "supervisor") -> dict[str, Any]:
        """Supervisor commands: takeover, whisper, approve, end. `by` is who asked (user id)."""
        target = req.get("session_id") or req.get("call_id")
        if not isinstance(target, str) or not target:
            return {"ok": False, "code": "invalid", "message": "session_id or call_id is required"}
        s = self.find(tenant_id, target)
        if s is None:
            return {"ok": False, "code": "unknown_session", "message": "no live AI session with that id"}
        if action == "takeover":
            ext = req.get("extension")
            if not isinstance(ext, str) or not ext.isdigit() or not 2 <= len(ext) <= 6:
                return {"ok": False, "code": "invalid", "message": "extension (2-6 digits) is required"}
            return await s.takeover(ext, by)
        if action == "whisper":
            text = req.get("text")
            if not isinstance(text, str) or not text.strip() or len(text) > 1000:
                return {"ok": False, "code": "invalid", "message": "text (1-1000 characters) is required"}
            return s.whisper(text, by)
        if action == "approve":
            aid = req.get("approval_id")
            if not isinstance(aid, str) or not isinstance(req.get("approved"), bool):
                return {"ok": False, "code": "invalid", "message": "approval_id and approved (bool) are required"}
            return s.approve(aid, req["approved"], by, role)
        if action == "end":
            return await s.end(by)
        return {"ok": False, "code": "invalid", "message": f"unknown action {action!r}"}

    async def drain(self, timeout_s: float = 5.0) -> None:
        """On shutdown: stop taking sessions, let live ones finish for timeout_s, then hand the rest to people.
        Keep timeout_s plus a few seconds for the handover under the container's stop grace period (10 s by
        default): a process killed before it hands over leaves its callers to the media fallback (P2-07)."""
        self.max_sessions = 0
        end = time.monotonic() + timeout_s
        while self.live and time.monotonic() < end:
            await asyncio.sleep(0.2)
        if self.live:
            await asyncio.gather(*(s.hand_over() for s in list(self.live.values())), return_exceptions=True)
