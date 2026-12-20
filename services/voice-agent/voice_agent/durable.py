"""Durable voice sessions (build plan P2-07, ADR 0011 section 10).

A voice agent process can die in the middle of a call (crash, out of memory, host restart, `docker kill`).
The caller must then reach a person within 3 seconds, and the person must still get the handover brief.

1. The caller. The media WebSocket closes the moment the process dies (the gateway pings every second, so a
   hung process is noticed within about 2.5 s). pbx-control sees a close without an "end" frame and runs the
   fallback this runtime gave at session_open: the agent's handover queue with its enqueue block. So the
   caller is moved to people by pbx-control, not by us, and does not depend on any runtime being alive.

2. The brief and the record. Each runtime writes a checkpoint of every live session to the NATS key-value
   bucket `zc_voice_sessions` (key `s.<tenant_id>.<session_id>`) when the conversation changes, and a
   heartbeat `i.<instance>` every second. Every runtime follows the bucket. A session whose runtime has not
   beaten for `stale_s` seconds (or that the runtime marked as gone at a clean exit) is claimed by deleting
   its key at the revision seen (only one runtime wins), and the claimer publishes what the dead runtime
   would have: voice.handoff_requested with a brief made from the checkpoint (reason runtime_lost) and
   voice.ended (outcome handoff), so reporting, the agent desktop and the dialer see the call as handed over.
   With one runtime (the appliance), the restarted process claims them at start.

A normal end deletes the checkpoint. The bucket keeps values at most 6 hours. While a card number may be
spoken (payment step) the checkpoint holds no caller words.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

from .events import EventSink, now_iso, uuid7

log = logging.getLogger("voice_agent.durable")

BUCKET = "zc_voice_sessions"
LOST_REASON = "runtime_lost"


@dataclass
class Entry:
    key: str
    value: dict[str, Any] | None  # None: deleted
    revision: int


class CheckpointStore(Protocol):
    async def put(self, key: str, value: dict[str, Any]) -> int: ...

    async def delete(self, key: str, last: int | None = None) -> bool: ...

    async def follow(self, on_entry: Callable[[Entry], None]) -> None: ...

    async def close(self) -> None: ...


class MemoryStore:
    """In-process bucket (tests; several Durable instances may share one, like runtimes share NATS)."""

    def __init__(self) -> None:
        self.data: dict[str, tuple[dict[str, Any], int]] = {}
        self.rev = 0
        self.followers: list[Callable[[Entry], None]] = []

    async def put(self, key: str, value: dict[str, Any]) -> int:
        self.rev += 1
        self.data[key] = (json.loads(json.dumps(value)), self.rev)
        for f in list(self.followers):
            f(Entry(key, self.data[key][0], self.rev))
        return self.rev

    async def delete(self, key: str, last: int | None = None) -> bool:
        cur = self.data.get(key)
        if cur is None or (last is not None and cur[1] != last):
            return False
        del self.data[key]
        self.rev += 1
        for f in list(self.followers):
            f(Entry(key, None, self.rev))
        return True

    async def follow(self, on_entry: Callable[[Entry], None]) -> None:
        for k, (v, r) in list(self.data.items()):
            on_entry(Entry(k, v, r))
        self.followers.append(on_entry)

    async def close(self) -> None:
        self.followers.clear()


class NatsStore:
    """The `zc_voice_sessions` JetStream key-value bucket."""

    def __init__(self, nc: Any, ttl_s: float = 6 * 3600) -> None:
        self.nc = nc
        self.ttl_s = ttl_s
        self.kv: Any = None
        self._watcher: Any = None
        self._task: asyncio.Task[None] | None = None

    async def open(self) -> None:
        js = self.nc.jetstream()
        try:
            self.kv = await js.key_value(BUCKET)
        except Exception:  # not found: the first runtime creates it
            from nats.js.api import KeyValueConfig

            self.kv = await js.create_key_value(KeyValueConfig(bucket=BUCKET, history=1, ttl=self.ttl_s))

    async def put(self, key: str, value: dict[str, Any]) -> int:
        return int(await self.kv.put(key, json.dumps(value, separators=(",", ":")).encode()))

    async def delete(self, key: str, last: int | None = None) -> bool:
        try:
            return bool(await self.kv.delete(key, last=last))
        except Exception as e:  # wrong last sequence: someone else changed or claimed it
            log.debug("delete %s at %s refused: %s", key, last, e)
            return False

    async def follow(self, on_entry: Callable[[Entry], None]) -> None:
        self._watcher = await self.kv.watchall()

        async def run() -> None:
            while True:
                e = await self._watcher.updates(timeout=None)
                if e is None:  # end of the initial values
                    continue
                value = None
                if e.operation not in ("DEL", "PURGE") and e.value:
                    try:
                        value = json.loads(e.value)
                    except ValueError:
                        continue
                on_entry(Entry(e.key, value, int(e.revision)))

        self._task = asyncio.create_task(run())

    async def close(self) -> None:
        if self._watcher is not None:
            with contextlib.suppress(Exception):
                await self._watcher.stop()
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task


def session_key(tenant_id: str, session_id: str) -> str:
    return f"s.{tenant_id}.{session_id}"


def lost_brief(cp: dict[str, Any]) -> dict[str, Any]:
    """The handover brief from a checkpoint alone (no model: the runtime that knew the call is gone)."""
    lines = [str(x) for x in cp.get("caller_lines") or []]
    lang = str(cp.get("language") or "en")
    topic = cp.get("intent") or (" ".join(lines[0].split()[:8]) if lines else "an enquiry")
    said = " / ".join(lines[-3:])
    summary = "The AI agent stopped unexpectedly during the call; please continue it."
    if said:
        summary += " The caller said: " + said
    return {
        "brief": f"{lang}-speaking caller, {'verified' if cp.get('identity_verified') else 'not verified'}, "
                 f"about {topic}. The AI stopped mid-call.",
        "summary": summary[:600], "sentiment": cp.get("sentiment") or "neutral", "intent": cp.get("intent"),
        "identity": {"verified": bool(cp.get("identity_verified"))}, "tried": list(cp.get("tried") or []),
        "actions": list(cp.get("actions") or []), "reason": LOST_REASON, "language": lang,
        "agent": {"id": cp.get("agent_id"), "name": cp.get("agent_name")}, "turns": cp.get("turns", 0),
        "handed_over_at": now_iso(),
    }


class Durable:
    """Checkpoints this runtime's live sessions and hands over the sessions of runtimes that died."""

    def __init__(self, store: CheckpointStore, sink: EventSink, sessions: Callable[[], list[Any]], *,
                 instance: str | None = None, beat_s: float = 1.0, stale_s: float = 3.0) -> None:
        self.store = store
        self.sink = sink
        self.sessions = sessions  # the live VoiceSessions of this runtime
        self.instance = instance or uuid7()
        self.beat_s = beat_s
        self.stale_s = stale_s
        self.seen: dict[str, Entry] = {}  # the bucket, as followed
        self.beats: dict[str, float] = {}  # instance -> monotonic time its beat was last seen
        self.saved: dict[str, int] = {}  # session key -> session.rev written
        self.recovered = 0
        self._task: asyncio.Task[None] | None = None
        self._claiming: set[str] = set()

    def _on_entry(self, e: Entry) -> None:
        if e.key.startswith("i."):
            inst = e.key[2:]
            if e.value is None or e.value.get("gone"):
                self.beats[inst] = float("-inf")  # stopped cleanly: its sessions (if any) are orphans now
            else:
                self.beats[inst] = time.monotonic()
            return
        if e.value is None:
            self.seen.pop(e.key, None)
        else:
            self.seen[e.key] = e
            self.beats.setdefault(str(e.value.get("instance")), time.monotonic())

    async def start(self) -> None:
        await self.store.follow(self._on_entry)
        await self.beat()
        self._task = asyncio.create_task(self._loop())

    async def _loop(self) -> None:
        while True:
            await asyncio.sleep(self.beat_s)
            try:
                await self.beat()
                await self.save_all()
                await self.sweep()
            except Exception as e:  # NATS down for a moment: try again next beat
                log.warning("durable sessions: %s", e)

    async def beat(self) -> None:
        await self.store.put(f"i.{self.instance}", {"instance": self.instance, "at": now_iso()})

    async def save(self, s: Any) -> None:
        key = session_key(s.info.tenant_id, s.info.session_id)
        if s.result is not None or self.saved.get(key) == s.rev:
            return
        self.saved[key] = s.rev
        await self.store.put(key, {**s.checkpoint(), "instance": self.instance, "updated_at": now_iso()})

    async def save_all(self) -> None:
        for s in list(self.sessions()):
            await self.save(s)

    async def forget(self, tenant_id: str, session_id: str) -> None:
        """A session ended normally (its voice.ended is out): drop its checkpoint."""
        key = session_key(tenant_id, session_id)
        self.saved.pop(key, None)
        with contextlib.suppress(Exception):
            await self.store.delete(key)

    def orphans(self) -> list[Entry]:
        now = time.monotonic()
        mine = {session_key(s.info.tenant_id, s.info.session_id) for s in self.sessions()}
        out = []
        for key, e in list(self.seen.items()):
            inst = str((e.value or {}).get("instance"))
            if key in mine or key in self._claiming:
                continue
            if inst == self.instance or now - self.beats.get(inst, now) >= self.stale_s:
                # our own key without a live session: a leftover of a session that ended while NATS was down
                out.append(e)
        return out

    async def sweep(self) -> int:
        n = 0
        for e in self.orphans():
            self._claiming.add(e.key)
            try:
                if not await self.store.delete(e.key, last=e.revision):
                    continue  # another runtime claimed it, or the owner wrote again (it is alive)
                self.seen.pop(e.key, None)
                if (e.value or {}).get("instance") == self.instance:
                    continue
                await self._hand_over(e.value or {})
                n += 1
            finally:
                self._claiming.discard(e.key)
        self.recovered += n
        return n

    async def _hand_over(self, cp: dict[str, Any]) -> None:
        tid, sid, call_id = cp.get("tenant_id"), cp.get("session_id"), cp.get("call_id")
        if not (isinstance(tid, str) and isinstance(sid, str) and isinstance(call_id, str)):
            return
        brief = lost_brief(cp)
        base = {"session_id": sid, "call_id": call_id}
        log.warning("session %s on call %s lost with its runtime %s: handed over", sid, call_id, cp.get("instance"))
        await self.sink.publish(tid, "handoff_requested",
                                {**base, "queue": cp.get("queue"), "target": cp.get("target"), "recovered": True,
                                 **brief}, correlation_id=call_id, subject=f"call/{call_id}")
        await self.sink.publish(tid, "ended", {
            **base, "channel": "voice", "agent_id": cp.get("agent_id"), "agent_name": cp.get("agent_name"),
            "flow_id": cp.get("flow_id"), "language": cp.get("language"), "intent": cp.get("intent"),
            "started_at": cp.get("started_at"), "ended_at": now_iso(), "turns": cp.get("turns", 0),
            "outcome": "handoff", "flow_outcome": "handoff", "handoff_reason": LOST_REASON,
            "handoff_queue": cp.get("queue"), "contact_id": cp.get("contact_id"), "ai_profile": cp.get("ai_profile"),
            "summary": brief["summary"], "disclosed": bool(cp.get("disclosed")), "recovered": True,
        }, correlation_id=call_id, subject=f"call/{call_id}")

    async def stop(self) -> None:
        """Clean exit (after the drain handed every caller over): say this runtime is gone."""
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task
        with contextlib.suppress(Exception):
            await self.store.put(f"i.{self.instance}", {"instance": self.instance, "gone": True, "at": now_iso()})
            await self.store.delete(f"i.{self.instance}")
        await self.store.close()
