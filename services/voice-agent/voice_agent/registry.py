"""AI agents published in the console (build plan P2-01, ADR 0026).

web-admin keeps each company's agents in Postgres (migration 071) and copies the published version of
each one to the NATS key-value bucket `zc_ai_agents`, key `<tenant_id>.<agent_id>`, value
`{"tenant_id", "agent_id", "version", "published_at", "definition"}`. This module watches the bucket
and puts the agents into the catalogue, so a publish, a rollback or an archive applies to the next
call without a restart. Calls already running keep the agent they started with.

A company's definition is untrusted input. Tools may only use the mock, knowledge and integration
executors, and the addresses of the knowledge and integrations services come from this service's own
configuration, never from the definition. A definition that does not build is logged and skipped;
the agent's previous version stays in use.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
from typing import Any

from .agents import AgentCatalog, ConfigError, build_agent

BUCKET = "zc_ai_agents"
ALLOWED_EXECUTORS = ("mock", "knowledge", "integration")
_KEY = re.compile(r"^([0-9a-f-]{36})\.([a-z][a-z0-9_-]{1,39})$")

log = logging.getLogger("voice_agent.registry")


class Registry:
    def __init__(self, catalog: AgentCatalog, *, knowledge_url: str, integrations_url: str) -> None:
        self.catalog = catalog
        self.knowledge_url = knowledge_url
        self.integrations_url = integrations_url
        self.errors: dict[str, str] = {}  # key -> why its last value was refused
        self._task: asyncio.Task[None] | None = None
        self._watcher: Any = None

    def prepare(self, aid: str, raw: dict[str, Any]) -> dict[str, Any]:
        """A definition as the registry would run it (executors limited, their addresses set): test calls."""
        return self._definition(aid, raw)

    def _definition(self, aid: str, raw: dict[str, Any]) -> dict[str, Any]:
        d = dict(raw)
        tools = []
        for t in d.get("tools") or []:
            t = dict(t)
            ex = dict(t.get("executor") or {"type": "mock"})
            kind = ex.get("type", "mock")
            if kind not in ALLOWED_EXECUTORS:
                raise ConfigError(f"agent {aid} tool {t.get('name')!r}: executor {kind!r} is not allowed in the registry")
            ex.pop("url", None)
            if kind == "knowledge":
                ex["url"] = self.knowledge_url
            elif kind == "integration":
                ex["url"] = self.integrations_url
            t["executor"] = ex
            tools.append(t)
        d["tools"] = tools
        return d

    def apply(self, key: str, value: bytes | None) -> bool:
        """One bucket entry: a value publishes, None (delete or purge) removes. False when refused."""
        # Company-specific switches on shared, file-defined agents survive service restarts.
        file_key = re.fullmatch(r"([0-9a-f-]{36})\.builtin\.([a-z][a-z0-9_-]{1,39})", key)
        if file_key:
            pair = (file_key[1], file_key[2])
            if value == b"disabled":
                self.catalog.disabled_files.add(pair)
            elif value in (None, b"enabled"):
                self.catalog.disabled_files.discard(pair)
            else:
                return False
            return True
        m = _KEY.match(key)
        if not m:
            log.warning("registry: ignoring key %r", key)
            return False
        tid, aid = m.group(1), m.group(2)
        if value is None:
            self.catalog.paused.discard((tid, aid))
            self.catalog.registry.get(tid, {}).pop(aid, None)
            self.errors.pop(key, None)
            log.info("registry: agent %s of %s archived", aid, tid)
            return True
        try:
            doc = json.loads(value)
            if doc.get("tenant_id") != tid or doc.get("agent_id") != aid:
                raise ConfigError("tenant or agent id does not match the key")
            if doc.get("paused") is True:
                self.catalog.registry.get(tid, {}).pop(aid, None)
                self.catalog.paused.add((tid, aid))
                self.errors.pop(key, None)
                return True
            version = int(doc["version"])
            agent = build_agent(aid, self._definition(aid, doc["definition"]), self.catalog.profiles)
        except (ValueError, KeyError, TypeError, ConfigError) as e:
            self.errors[key] = str(e)[:300]
            log.warning("registry: refused %s version of agent %s for %s: %s", key, aid, tid, e)
            return False
        self.catalog.paused.discard((tid, aid))
        self.catalog.registry.setdefault(tid, {})[aid] = (version, agent)
        self.errors.pop(key, None)
        log.info("registry: agent %s of %s now at version %d", aid, tid, version)
        return True

    async def start(self, nc: Any) -> None:
        """Opens (or creates) the bucket and follows it in the background, current values first."""
        js = nc.jetstream()
        try:
            kv = await js.key_value(BUCKET)
        except Exception:  # not found: web-admin has not published yet
            from nats.js.api import KeyValueConfig

            kv = await js.create_key_value(KeyValueConfig(bucket=BUCKET, history=5))
        self._watcher = await kv.watchall()
        self._task = asyncio.create_task(self._follow())

    async def _follow(self) -> None:
        # Not `async for`: the watcher's iterator stops at the end-of-initial-values marker.
        while True:
            entry = await self._watcher.updates(timeout=None)
            if entry is None:  # end of the initial values
                n = sum(len(v) for v in self.catalog.registry.values())
                log.info("registry: %d published agent(s) loaded", n)
                continue
            deleted = entry.operation in ("DEL", "PURGE")
            self.apply(entry.key, None if deleted else entry.value)

    async def stop(self) -> None:
        if self._watcher is not None:
            with contextlib.suppress(Exception):
                await self._watcher.stop()
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task
