"""Test calls from the console (build plan P2-04).

A company admin or supervisor talks to an AI agent (a draft or any published version) by typing; the line,
speech recognition and speech are simulated (the same simulator the tests use), while the model, the AI
gateway's policy and the tools are the real ones. Nothing a test call does reaches the outside world:

  - its events stay in memory (no NATS: no reports, no wallboard, no recordings);
  - transfers and hang-ups are recorded, not sent to the phone system;
  - tools run as dry runs (integrations check the arguments and change nothing) unless the agent's tool is
    marked safe_for_tests; plain HTTP tools are not called at all.

The debug view gets every step: what was heard, the replies, each tool proposal with the gateway's decision,
the binding check, the dry run's result, and the delay of each stage of each turn.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import time
import uuid
from collections.abc import Callable
from typing import Any

from .agents import Agent, AgentCatalog, ConfigError, Profile, build_agent
from .brain import Brain
from .events import MemorySink, RecordingCallControl, now_iso
from .providers.sim import SimRecognizer, ToneSynthesizer
from .session import Deps, SessionInfo, VoiceSession
from .simcall import SimLine
from .tools import ToolRunner

MAX_PER_TENANT = 3
IDLE_S = 600.0  # a test call nobody types into for 10 minutes ends
TURN_TIMEOUT_S = 45.0


class TestCallError(Exception):
    __test__ = False  # not a pytest class
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


@dataclasses.dataclass
class TestCall:
    __test__ = False
    id: str
    tenant_id: str
    agent: Agent
    version: str
    by: str
    line: SimLine
    session: VoiceSession
    sink: MemorySink
    calls: RecordingCallControl
    task: asyncio.Task[Any]
    started_at: str
    last_used: float
    lock: asyncio.Lock = dataclasses.field(default_factory=asyncio.Lock)

    @property
    def ended(self) -> bool:
        return self.task.done()

    def debug(self, since: dict[str, int] | None = None) -> dict[str, Any]:
        """Everything so far, or only what is new since the counts in `since`."""
        s = self.session
        since = since or {}
        events = [{"type": e["type"].rsplit(".", 1)[-1], "at": e.get("time"), "data": e.get("data")}
                  for e in self.sink.events[since.get("events", 0):]]
        return {
            "test_call_id": self.id,
            "agent": {"id": self.agent.id, "name": self.agent.name, "version": self.version},
            "state": "ended" if self.ended else s.state,
            "language": s.lang,
            "started_at": self.started_at,
            "turns": s.turns,
            "transcript": s.transcript[since.get("transcript", 0):],
            "trace": s.trace[since.get("trace", 0):],
            "latency": s.latencies[since.get("latency", 0):],
            "events": events,
            "pending_approvals": list(s.pending_approvals.values()),
            "call_control": self.calls.commands[since.get("call_control", 0):],
            "result": None if s.result is None else s.result.__dict__,
            "simulated": ["phone line", "speech recognition", "speech"],
        }

    def marks(self) -> dict[str, int]:
        s = self.session
        return {"events": len(self.sink.events), "transcript": len(s.transcript), "trace": len(s.trace),
                "latency": len(s.latencies), "call_control": len(self.calls.commands)}


class TestCalls:
    __test__ = False
    def __init__(self, catalog: AgentCatalog, brain: Brain, tools: ToolRunner, *,
                 prepare: Callable[[str, dict[str, Any]], dict[str, Any]] | None = None, speed: float = 3.0,
                 max_per_tenant: int = MAX_PER_TENANT, idle_s: float = IDLE_S):
        self.catalog = catalog
        self.brain = brain
        self.tools = tools
        self.prepare = prepare or (lambda _aid, d: d)
        self.speed = speed
        self.max_per_tenant = max_per_tenant
        self.idle_s = idle_s
        self.calls: dict[str, TestCall] = {}

    # ---- lifecycle ----
    def _reap(self) -> None:
        now = time.monotonic()
        for cid, c in list(self.calls.items()):
            if c.ended and now - c.last_used > 60:
                del self.calls[cid]
            elif not c.ended and now - c.last_used > self.idle_s:
                c.line.caller.hangup()

    def _profile(self, agent: Agent) -> Profile:
        # Same routes and timings as the agent's own profile; speech is always the simulator here.
        try:
            base = self.catalog.profile(agent.profile)
        except ConfigError:
            base = Profile(name=agent.profile)
        return dataclasses.replace(base, name=f"{base.name}+test", mode="cascade", stt="sim", tts="tone", s2s=None)

    async def start(self, tenant_id: str, *, by: str, agent_id: str, definition: dict[str, Any] | None = None,
                    version: str = "", facts: dict[str, Any] | None = None, caller_number: str | None = None) -> dict[str, Any]:
        self._reap()
        if sum(1 for c in self.calls.values() if c.tenant_id == tenant_id and not c.ended) >= self.max_per_tenant:
            raise TestCallError("too_many_test_calls", f"At most {self.max_per_tenant} test calls at a time", 429)
        if definition is not None:
            try:
                agent = build_agent(agent_id, self.prepare(agent_id, definition), self.catalog.profiles)
            except (ConfigError, ValueError, TypeError, KeyError) as e:
                raise TestCallError("invalid_definition", str(e)[:300], 422) from e
            version = version or "draft"
        else:
            agent = self.catalog.agent(tenant_id, agent_id)
            if agent is None:
                raise TestCallError("unknown_agent", f"No AI agent {agent_id!r} in this company", 404)
            version = version or "live"
        line = SimLine(sample_rate=8000, speed=self.speed)
        sink, calls = MemorySink(), RecordingCallControl()
        deps = Deps(brain=self.brain, recognizer=SimRecognizer(line.bus), synthesizer=ToneSynthesizer(), events=sink,
                    calls=calls, tools=self.tools, speed=self.speed)
        cid = str(uuid.uuid4())
        info = SessionInfo(f"test-{cid[:8]}", tenant_id, f"test:{cid}", agent.id, caller_number=caller_number or "+10000000000",
                           facts=dict(facts or {}), test=True)
        session = VoiceSession(info, agent, self._profile(agent), line.transport, deps)
        line.caller.start()
        task = asyncio.ensure_future(session.run())
        call = TestCall(cid, tenant_id, agent, version, by, line, session, sink, calls, task, now_iso(), time.monotonic())
        self.calls[cid] = call
        # The greeting: wait until the agent has spoken and gone quiet (or the session ended at once).
        with contextlib.suppress(TimeoutError):
            await self._wait_reply(call, TURN_TIMEOUT_S)
        return call.debug()

    def get(self, tenant_id: str, cid: str) -> TestCall:
        c = self.calls.get(cid)
        if c is None or c.tenant_id != tenant_id:
            raise TestCallError("unknown_test_call", "No test call with that id", 404)
        c.last_used = time.monotonic()
        return c

    async def _wait_reply(self, c: TestCall, timeout: float) -> None:
        caller = c.line.caller
        before = caller.agent_audio_ms()
        approvals = len(c.session.pending_approvals)

        def done() -> bool:
            if c.ended or len(c.session.pending_approvals) > approvals:
                return True
            last = caller.last_agent_audio_t()
            return caller.agent_audio_ms() > before and last >= 0 and caller.t_ms - last >= 600

        await caller.wait_until(done, timeout)

    async def say(self, tenant_id: str, cid: str, text: str) -> dict[str, Any]:
        c = self.get(tenant_id, cid)
        text = " ".join(str(text or "").split())[:500]
        if not text:
            raise TestCallError("invalid", "Type what the caller says", 400)
        if c.ended:
            raise TestCallError("ended", "The test call has ended", 409)
        async with c.lock:
            mark = c.marks()
            t0 = time.monotonic()
            await c.line.caller.say(text, lang="")  # no recognizer label: the words decide (P5-07)
            timed_out = False
            try:
                await self._wait_reply(c, TURN_TIMEOUT_S)
            except TimeoutError:
                timed_out = True
            out = c.debug(mark)
            out["turn_ms"] = round((time.monotonic() - t0) * 1000)
            out["timed_out"] = timed_out
            return out

    async def press(self, tenant_id: str, cid: str, digits: str) -> dict[str, Any]:
        c = self.get(tenant_id, cid)
        digits = "".join(ch for ch in str(digits or "") if ch in "0123456789*#")[:20]
        if not digits:
            raise TestCallError("invalid", "Digits 0-9, * or #", 400)
        async with c.lock:
            mark = c.marks()
            c.line.caller.press(digits)
            with contextlib.suppress(TimeoutError):
                await self._wait_reply(c, 10)
            return c.debug(mark)

    async def approve(self, tenant_id: str, cid: str, approval_id: str, approved: bool, *, by: str) -> dict[str, Any]:
        c = self.get(tenant_id, cid)
        mark = c.marks()
        r = c.session.approve(approval_id, approved, by=by, role="supervisor")
        if not r.get("ok"):
            raise TestCallError(r.get("code", "unknown_approval"), r.get("message", "No such approval"), 404)
        with contextlib.suppress(TimeoutError):
            await self._wait_reply(c, TURN_TIMEOUT_S)
        return c.debug(mark)

    async def end(self, tenant_id: str, cid: str) -> dict[str, Any]:
        c = self.get(tenant_id, cid)
        if not c.ended:
            c.line.caller.hangup()
            with contextlib.suppress(asyncio.TimeoutError, Exception):
                await asyncio.wait_for(asyncio.shield(c.task), 10)
        await c.line.caller.stop()
        return c.debug()

    async def close(self) -> None:
        for c in list(self.calls.values()):
            if not c.ended:
                c.line.caller.hangup()
            await c.line.caller.stop()
            c.task.cancel()
