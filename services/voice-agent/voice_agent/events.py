"""CloudEvents on NATS (ADR 0003), and call control requests to pbx-control (ADR 0004).

Events: `zc.<tenant_id>.voice.<event>` in JetStream stream ZC_VOICE (subjects `zc.*.voice.*`,
exactly four tokens, so `zc.<tid>.voice.cmd.<action>` commands are never captured).
"""

from __future__ import annotations

import json
import logging
import os
import time
import uuid
from datetime import UTC, datetime
from typing import Any, Protocol

log = logging.getLogger("voice_agent.events")

SOURCE = "service/voice-agent"
STREAM = "ZC_VOICE"
STREAM_SUBJECTS = ["zc.*.voice.*"]


def uuid7() -> str:
    ms = int(time.time() * 1000)
    rnd = int.from_bytes(os.urandom(10), "big")
    v = (ms & ((1 << 48) - 1)) << 80 | 0x7 << 76 | (rnd >> 68 & 0xFFF) << 64 | 0b10 << 62 | (rnd & ((1 << 62) - 1))
    return str(uuid.UUID(int=v))


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def envelope(tenant_id: str, domain: str, event: str, data: dict[str, Any], *, correlation_id: str | None,
             subject: str | None = None) -> dict[str, Any]:
    t = f"zc.{domain}.{event}"
    env = {
        "specversion": "1.0",
        "id": uuid7(),
        "type": t,
        "source": SOURCE,
        "time": now_iso(),
        "tenantid": tenant_id,
        "datacontenttype": "application/json",
        "dataschema": f"{t}/v1",
        "data": data,
    }
    if correlation_id:
        env["correlationid"] = correlation_id
    if subject:
        env["subject"] = subject
    return env


class EventSink(Protocol):
    async def publish(self, tenant_id: str, event: str, data: dict[str, Any], *, correlation_id: str | None,
                      subject: str | None = None) -> None: ...


class MemorySink:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def publish(self, tenant_id: str, event: str, data: dict[str, Any], *, correlation_id: str | None,
                      subject: str | None = None) -> None:
        env = envelope(tenant_id, "voice", event, data, correlation_id=correlation_id, subject=subject)
        env["_subject"] = f"zc.{tenant_id}.voice.{event}"
        self.events.append(env)

    def of(self, event: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["type"] == f"zc.voice.{event}"]


class LogSink:
    async def publish(self, tenant_id: str, event: str, data: dict[str, Any], *, correlation_id: str | None,
                      subject: str | None = None) -> None:
        log.info("event zc.%s.voice.%s %s", tenant_id, event, json.dumps({"correlationid": correlation_id}))


class NatsSink:
    def __init__(self, nc: Any):
        self.nc = nc
        self.js = nc.jetstream()

    async def ensure_stream(self) -> None:
        from nats.js.api import StreamConfig
        from nats.js.errors import NotFoundError

        cfg = StreamConfig(name=STREAM, subjects=STREAM_SUBJECTS, max_age=7 * 24 * 3600)
        try:
            info = await self.js.stream_info(STREAM)
            if list(info.config.subjects or []) != STREAM_SUBJECTS:
                await self.js.update_stream(cfg)
        except NotFoundError:
            await self.js.add_stream(cfg)

    async def publish(self, tenant_id: str, event: str, data: dict[str, Any], *, correlation_id: str | None,
                      subject: str | None = None) -> None:
        env = envelope(tenant_id, "voice", event, data, correlation_id=correlation_id, subject=subject)
        try:
            await self.js.publish(f"zc.{tenant_id}.voice.{event}", json.dumps(env).encode(),
                                  headers={"Nats-Msg-Id": env["id"]})
        except Exception as e:  # events must never take a call down
            log.warning("publish zc.%s.voice.%s failed: %s", tenant_id, event, e)


# --- call control (pbx-control commands, ADR 0004) ----------------------------------------------


class CallControlError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(f"{code}: {message}")
        self.code = code


class CallControl(Protocol):
    async def transfer(self, tenant_id: str, call_id: str, target: dict[str, Any], *,
                       enqueue: dict[str, Any] | None = None, contact_id: str | None = None) -> dict[str, Any]: ...


class RecordingCallControl:
    """Stand-in that records commands (tests, demos, and runs without pbx-control)."""

    def __init__(self, fail_code: str | None = None):
        self.commands: list[dict[str, Any]] = []
        self.fail_code = fail_code

    async def transfer(self, tenant_id: str, call_id: str, target: dict[str, Any], *,
                       enqueue: dict[str, Any] | None = None, contact_id: str | None = None) -> dict[str, Any]:
        cmd = {"action": "transfer", "tenant_id": tenant_id, "call_id": call_id, "target": target}
        if enqueue:
            cmd["enqueue"] = enqueue
        self.commands.append(cmd)
        if self.fail_code:
            raise CallControlError(self.fail_code, "simulated failure")
        return {"ok": True}


class NatsCallControl:
    def __init__(self, nc: Any, timeout_s: float = 2.0):
        self.nc = nc
        self.timeout_s = timeout_s

    async def transfer(self, tenant_id: str, call_id: str, target: dict[str, Any], *,
                       enqueue: dict[str, Any] | None = None, contact_id: str | None = None) -> dict[str, Any]:
        data: dict[str, Any] = {"call_id": call_id, "target": target}
        if enqueue:
            data["enqueue"] = enqueue
        if contact_id:
            data["contact_id"] = contact_id
        env = envelope(tenant_id, "call", "cmd.transfer", data, correlation_id=call_id, subject=f"call/{call_id}")
        try:
            msg = await self.nc.request(f"zc.{tenant_id}.call.cmd.transfer", json.dumps(env).encode(),
                                        timeout=self.timeout_s)
        except Exception as e:
            raise CallControlError("timeout", str(e)) from e
        reply = json.loads(msg.data or b"{}")
        if not reply.get("ok"):
            raise CallControlError(reply.get("code", "internal"), reply.get("message", ""))
        return reply
