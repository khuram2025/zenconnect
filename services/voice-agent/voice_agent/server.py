"""HTTP, WebSocket and NATS front of the runtime.

- WS  /media/v1/streams                      media streams from services/media-gateway (token from session_open)
- POST /api/v1/tenants/{tid}/voice/sessions   open a session (services; same as NATS voice.cmd.session_open)
- GET  /api/v1/tenants/{tid}/voice/sessions   live AI calls (supervisor wallboard)
- GET  /api/v1/tenants/{tid}/voice/sessions/{id}            state + transcript
- POST /api/v1/tenants/{tid}/voice/sessions/{id}/takeover   {extension}
- POST /api/v1/tenants/{tid}/voice/sessions/{id}/whisper    {text}
- POST /api/v1/tenants/{tid}/voice/sessions/{id}/approvals/{approval_id}  {approved}
- POST /api/v1/tenants/{tid}/voice/sessions/{id}/end
- GET  /api/v1/tenants/{tid}/voice/agents
- POST /api/v1/tenants/{tid}/voice/test-calls   {agent_id, definition?, version?, facts?}  test call (P2-04)
- GET  /api/v1/tenants/{tid}/voice/test-calls/{id}   debug view; POST .../say {text}, .../dtmf {digits},
       .../approvals/{approval_id} {approved}, .../end
- NATS zc.<tid>.voice.cmd.{session_open,takeover,whisper,approve,end} (queue group voice-agent)
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Awaitable, Callable
from typing import Any

from aiohttp import WSMsgType, web

from .auth import AuthError, JwtVerifier, Principal
from .manager import OpenError, SessionManager
from .session import VoiceSession
from .testcall import TestCallError, TestCalls
from .ws_transport import WebSocketTransport

log = logging.getLogger("voice_agent.server")

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
AGENT_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")
ACTIONS = ("session_open", "takeover", "whisper", "approve", "end")


def problem(status: int, code: str, title: str, detail: str = "", **ext: Any) -> web.Response:
    body = {"type": f"https://zenconnect.dev/errors/{code}", "title": title, "status": status, "code": code}
    if detail:
        body["detail"] = detail
    body.update(ext)
    return web.json_response(body, status=status, content_type="application/problem+json")


Handler = Callable[[web.Request], Awaitable[web.StreamResponse]]


def sees(p: Principal, s: VoiceSession) -> bool:
    """A supervisor limited to their own queues sees and steers the AI calls that hand over to one of them."""
    h = s.agent.handoff
    return p.queues is None or (h.queue_number or h.queue) in p.queues


class App:
    def __init__(self, manager: SessionManager, *, verifier: JwtVerifier | None, dev_insecure_auth: bool = False,
                 ready: Callable[[], bool] = lambda: True, tests: TestCalls | None = None):
        self.m = manager
        self.tests = tests
        self.verifier = verifier
        self.dev_insecure_auth = dev_insecure_auth
        self.ready = ready
        self.streams_total = 0
        self.app = web.Application(client_max_size=256 * 1024)
        r = self.app.router
        r.add_get("/healthz", self.healthz)
        r.add_get("/readyz", self.readyz)
        r.add_get("/metrics", self.metrics)
        r.add_get("/media/v1/streams", self.media)
        base = "/api/v1/tenants/{tid}/voice"
        r.add_post(base + "/sessions", self.guard(self.open_session, "open"))
        r.add_get(base + "/sessions", self.guard(self.list_sessions, "watch"))
        r.add_get(base + "/sessions/{sid}", self.guard(self.get_session, "watch"))
        r.add_post(base + "/sessions/{sid}/takeover", self.guard(self.cmd("takeover"), "supervise"))
        r.add_post(base + "/sessions/{sid}/whisper", self.guard(self.cmd("whisper"), "supervise"))
        r.add_post(base + "/sessions/{sid}/approvals/{aid}", self.guard(self.cmd("approve"), "supervise"))
        r.add_post(base + "/sessions/{sid}/end", self.guard(self.cmd("end"), "supervise"))
        r.add_get(base + "/agents", self.guard(self.list_agents, "watch"))
        # Test calls from the console (P2-04): typed, simulated speech, dry-run tools, full debug view.
        r.add_post(base + "/test-calls", self.guard(self.test_start, "supervise"))
        r.add_get(base + "/test-calls/{cid}", self.guard(self.test_get, "supervise"))
        r.add_post(base + "/test-calls/{cid}/say", self.guard(self.test_say, "supervise"))
        r.add_post(base + "/test-calls/{cid}/dtmf", self.guard(self.test_dtmf, "supervise"))
        r.add_post(base + "/test-calls/{cid}/approvals/{aid}", self.guard(self.test_approve, "supervise"))
        r.add_post(base + "/test-calls/{cid}/end", self.guard(self.test_end, "supervise"))

    # --- auth ---
    async def principal(self, req: web.Request) -> Principal:
        h = req.headers.get("Authorization", "")
        if h.startswith("Bearer ") and self.verifier is not None:
            return await self.verifier.verify(h[7:].strip())
        if self.dev_insecure_auth:
            return Principal("dev:insecure", None, ["platform_admin"])
        raise AuthError("missing bearer token")

    def guard(self, fn: Callable[[web.Request, Principal], Awaitable[web.StreamResponse]], need: str) -> Handler:
        roles = {"open": (), "watch": ("tenant_admin", "supervisor"), "supervise": ("tenant_admin", "supervisor")}[need]

        async def wrapped(req: web.Request) -> web.StreamResponse:
            tid = req.match_info["tid"]
            if not UUID_RE.match(tid):
                return problem(404, "not_found", "Unknown tenant")
            try:
                p = await self.principal(req)
            except AuthError as e:
                return problem(401, "unauthorized", "Authentication required", str(e))
            if not (p.has("platform_admin") or p.is_service or p.has(*roles)):
                return problem(403, "forbidden", "Role not allowed")
            if not p.has("platform_admin") and p.tenant_id != tid:
                return problem(403, "forbidden", "Token is for another tenant")
            return await fn(req, p)

        return wrapped

    async def body(self, req: web.Request) -> dict[str, Any]:
        if not req.can_read_body:
            return {}
        try:
            data = await req.json()
        except ValueError as e:
            raise web.HTTPBadRequest(text="invalid JSON") from e
        if not isinstance(data, dict):
            raise web.HTTPBadRequest(text="body must be an object")
        return data

    # --- health ---
    async def healthz(self, req: web.Request) -> web.Response:
        return web.json_response({"status": "ok"})

    async def readyz(self, req: web.Request) -> web.Response:
        if not self.ready():
            return web.json_response({"status": "unavailable"}, status=503)
        return web.json_response({"status": "ok"})

    async def metrics(self, req: web.Request) -> web.Response:
        lines = [
            "# TYPE zc_voice_sessions_live gauge", f"zc_voice_sessions_live {len(self.m.live)}",
            "# TYPE zc_voice_sessions_pending gauge", f"zc_voice_sessions_pending {len(self.m.pending)}",
            "# TYPE zc_voice_streams_total counter", f"zc_voice_streams_total {self.streams_total}",
        ]
        return web.Response(text="\n".join(lines) + "\n")

    # --- media ---
    async def media(self, req: web.Request) -> web.StreamResponse:
        token = req.query.get("token") or req.headers.get("Authorization", "").removeprefix("Bearer ").strip()
        try:
            self.m.tokens.verify(token)  # reject before upgrading
        except AuthError as e:
            return problem(401, "unauthorized", "Invalid media token", str(e))
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=64 * 1024)
        await ws.prepare(req)
        try:
            msg = await asyncio.wait_for(ws.receive(), 5)
            if msg.type != WSMsgType.TEXT:
                raise AuthError("first frame must be the start message")
            start = json.loads(msg.data)
            if start.get("type") != "start":
                raise AuthError("first frame must be the start message")
            pending = self.m.claim(token, start)
            if int(start.get("sample_rate") or pending.sample_rate) != pending.sample_rate:
                raise AuthError("sample_rate differs from the session")
        except (AuthError, TimeoutError, ValueError) as e:
            await ws.send_str(json.dumps({"type": "error", "code": "rejected", "message": str(e)}))
            await ws.close()
            return ws
        self.streams_total += 1
        await self.m.run(pending, WebSocketTransport(ws, start))
        if not ws.closed:
            await ws.close()
        return ws

    # --- REST ---
    async def open_session(self, req: web.Request, p: Principal) -> web.Response:
        if not (p.is_service or p.has("platform_admin")):
            return problem(403, "forbidden", "Only services open AI sessions")
        try:
            reply = await self.m.open_gated(req.match_info["tid"], await self.body(req))
        except OpenError as e:
            status = {"at_capacity": 503, "ai_off": 503, "ai_unavailable": 503, "unknown_agent": 404,
                      "already_active": 409}.get(e.code, 400)
            return problem(status, e.code, "Cannot open AI session", e.message,
                           **({"fallback": e.fallback} if e.fallback else {}))
        return web.json_response(reply, status=201)

    async def list_sessions(self, req: web.Request, p: Principal) -> web.Response:
        items = [s.snapshot() for s in self.m.sessions(req.match_info["tid"]) if sees(p, s)]
        return web.json_response({"items": items, "next_cursor": None})

    async def get_session(self, req: web.Request, p: Principal) -> web.Response:
        s = self.m.find(req.match_info["tid"], req.match_info["sid"])
        if s is None or not sees(p, s):
            return problem(404, "unknown_session", "No live AI session with that id")
        return web.json_response({**s.snapshot(), "transcript": s.transcript[-200:]})

    def cmd(self, action: str) -> Callable[[web.Request, Principal], Awaitable[web.Response]]:
        async def run(req: web.Request, p: Principal) -> web.Response:
            body = await self.body(req)
            s = self.m.find(req.match_info["tid"], req.match_info["sid"])
            if s is not None and not sees(p, s):
                return problem(404, "unknown_session", "No live AI session with that id")
            body["session_id"] = req.match_info["sid"]
            if action == "approve":
                body["approval_id"] = req.match_info["aid"]
            role = "supervisor" if p.has("supervisor") else (p.roles[0] if p.roles else "service")
            reply = await self.m.command(req.match_info["tid"], action, body, by=p.subject, role=role)
            if reply.get("ok"):
                return web.json_response(reply)
            status = {"unknown_session": 404, "unknown_approval": 404, "invalid": 400}.get(reply.get("code", ""), 409)
            return problem(status, reply.get("code", "error"), "Command failed", reply.get("message", ""))

        return run

    async def list_agents(self, req: web.Request, p: Principal) -> web.Response:
        tid = req.match_info["tid"]
        items = [{"id": a.id, "name": a.name, "profile": a.profile, "languages": a.languages,
                  "outcomes": sorted(a.outcomes), "source": src, "version": version}
                 for a, src, version in self.m.catalog.agents_for(tid, include_disabled=req.query.get("include_disabled") == "1").values()]
        if req.query.get("include_disabled") == "1":
            for item in items:
                item["enabled"] = self.m.catalog.agent(tid, item["id"]) is not None
        return web.json_response({"items": items, "next_cursor": None})


# --- NATS commands --------------------------------------------------------------------------------


    # --- test calls (P2-04) ---
    async def _test(self, fn: Callable[[], Awaitable[dict[str, Any]]]) -> web.Response:
        if self.tests is None:
            return problem(503, "test_calls_off", "Test calls are not available on this voice agent")
        try:
            return web.json_response(await fn())
        except TestCallError as e:
            return problem(e.status, e.code, "Test call", e.message)

    async def test_start(self, req: web.Request, p: Principal) -> web.Response:
        body = await self.body(req)
        aid = str(body.get("agent_id") or "")
        if not AGENT_ID_RE.match(aid):
            return problem(400, "invalid", "agent_id is required (lowercase letters, digits, - and _)")
        definition = body.get("definition")
        if definition is not None and not isinstance(definition, dict):
            return problem(400, "invalid", "definition must be an object")
        facts = body.get("facts") if isinstance(body.get("facts"), dict) else None
        tests = self.tests
        return await self._test(lambda: tests.start(  # type: ignore[union-attr]
            req.match_info["tid"], by=p.subject, agent_id=aid, definition=definition,
            version=str(body.get("version") or "")[:40], facts=facts,
            caller_number=str(body.get("caller_number") or "")[:20] or None))

    async def test_get(self, req: web.Request, p: Principal) -> web.Response:
        async def run() -> dict[str, Any]:
            return self.tests.get(req.match_info["tid"], req.match_info["cid"]).debug()  # type: ignore[union-attr]
        return await self._test(run)

    async def test_say(self, req: web.Request, p: Principal) -> web.Response:
        body = await self.body(req)
        return await self._test(lambda: self.tests.say(req.match_info["tid"], req.match_info["cid"],  # type: ignore[union-attr]
                                                       str(body.get("text") or "")))

    async def test_dtmf(self, req: web.Request, p: Principal) -> web.Response:
        body = await self.body(req)
        return await self._test(lambda: self.tests.press(req.match_info["tid"], req.match_info["cid"],  # type: ignore[union-attr]
                                                         str(body.get("digits") or "")))

    async def test_approve(self, req: web.Request, p: Principal) -> web.Response:
        body = await self.body(req)
        return await self._test(lambda: self.tests.approve(  # type: ignore[union-attr]
            req.match_info["tid"], req.match_info["cid"], req.match_info["aid"], bool(body.get("approved")), by=p.subject))

    async def test_end(self, req: web.Request, p: Principal) -> web.Response:
        return await self._test(lambda: self.tests.end(req.match_info["tid"], req.match_info["cid"]))  # type: ignore[union-attr]


async def handle_nats_command(m: SessionManager, subject: str, payload: bytes) -> dict[str, Any]:
    parts = subject.split(".")
    if len(parts) != 5 or parts[0] != "zc" or parts[2] != "voice" or parts[3] != "cmd":
        return {"ok": False, "code": "invalid", "message": "bad subject"}
    tid, action = parts[1], parts[4]
    if action not in ACTIONS:
        return {"ok": False, "code": "invalid", "message": f"unknown command {action!r}"}
    try:
        body = json.loads(payload or b"{}")
    except ValueError:
        return {"ok": False, "code": "invalid", "message": "body is not JSON"}
    if not isinstance(body, dict):
        return {"ok": False, "code": "invalid", "message": "body must be an object"}
    by = "service"
    if body.get("specversion"):
        if body.get("tenantid") != tid:
            return {"ok": False, "code": "tenant_mismatch", "message": "envelope tenant differs from subject"}
        by = str(body.get("source") or by)
        body = body.get("data") or {}
        if not isinstance(body, dict):
            return {"ok": False, "code": "invalid", "message": "data must be an object"}
    if action == "session_open":
        try:
            return await m.open_gated(tid, body)
        except OpenError as e:
            return e.reply()
    return await m.command(tid, action, body, by=str(body.get("by") or by), role=str(body.get("role") or "supervisor"))


async def subscribe_commands(nc: Any, m: SessionManager) -> Any:
    async def on_msg(msg: Any) -> None:
        try:
            reply = await handle_nats_command(m, msg.subject, msg.data)
        except Exception as e:  # never leave a requester hanging
            log.exception("command %s failed", msg.subject)
            reply = {"ok": False, "code": "internal", "message": str(e)[:200]}
        if msg.reply:
            await msg.respond(json.dumps(reply).encode())

    return await nc.subscribe("zc.*.voice.cmd.*", queue="voice-agent", cb=on_msg)
