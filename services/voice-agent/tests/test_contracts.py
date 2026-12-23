"""Contract tests against fake servers: ai-gateway (chat SSE, tool authorisation, problems),
the conv-intel STT socket, OpenAI-compatible TTS, and this service's own media socket and commands."""

from __future__ import annotations

import asyncio
import json
import time

import aiohttp
import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from tests.harness import TENANT
from voice_agent import audio
from voice_agent.agents import AgentCatalog, Handoff
from voice_agent.auth import Ed25519Minter, JwtVerifier, MediaTokens, StaticToken, jwks_for
from voice_agent.brain import BrainUnavailable, GatewayBrain, ScriptedBrain, ToolCall
from voice_agent.events import MemorySink, RecordingCallControl
from voice_agent.manager import SessionManager
from voice_agent.providers.base import ProviderError
from voice_agent.providers.openai_tts import OpenAITTS
from voice_agent.providers.sim import ToneSynthesizer
from voice_agent.providers.zc_speech import ZcSpeechRecognizer
from voice_agent.server import App, handle_nats_command
from voice_agent.session import Deps
from voice_agent.tools import ToolRunner

pytestmark = pytest.mark.asyncio


# --- ai-gateway ---------------------------------------------------------------------------------


async def start(app: web.Application) -> TestServer:
    srv = TestServer(app)
    await srv.start_server()
    return srv


async def test_gateway_chat_stream_tool_calls_and_auth():
    key = Ed25519PrivateKey.generate()
    verifier = JwtVerifier("ai-gateway", jwks=jwks_for(key.public_key()))
    seen: dict = {}

    async def chat(req: web.Request) -> web.StreamResponse:
        p = await verifier.verify(req.headers["Authorization"][7:])
        seen["principal"] = p
        seen["body"] = await req.json()
        seen["correlation"] = req.headers.get("X-Correlation-Id")
        resp = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await resp.prepare(req)
        for d in ("Let me ", "check that."):
            await resp.write(f"event: delta\ndata: {json.dumps({'text': d})}\n\n".encode())
        completion = {"output_text": "Let me check that.", "stop_reason": "tool_use",
                      "tool_calls": [{"id": "tc1", "name": "lookup_order", "arguments": {"order_id": "A-1"},
                                      "policy": {"decision": "allow", "arguments": {"order_id": "A-1"}}}],
                      "provider_state": {"provider": "claude", "data": {"x": 1}}}
        await resp.write(f"event: completion\ndata: {json.dumps(completion)}\n\n".encode())
        return resp

    async def authz(req: web.Request) -> web.Response:
        body = await req.json()
        assert body["context"] == {"caller_confirmed": True}
        return web.json_response({"policy": {"decision": "allow", "arguments": {"order_id": "A-1"}}})

    app = web.Application()
    app.router.add_post(f"/api/v1/tenants/{TENANT}/ai/chat", chat)
    app.router.add_post(f"/api/v1/tenants/{TENANT}/ai/tool_authorizations", authz)
    srv = await start(app)
    brain = GatewayBrain(str(srv.make_url("")), Ed25519Minter(key.private_bytes_raw().hex()))
    try:
        events = [e async for e in brain.respond(TENANT, "call-9", system="sys", messages=[{"role": "user", "content": "hi"}],
                                                 tools=[], context={"facts": {}}, route="voice-fast")]
        assert [e.text for e in events if e.kind == "delta"] == ["Let me ", "check that."]
        done = events[-1]
        assert done.tool_calls[0].name == "lookup_order" and done.tool_calls[0].policy["decision"] == "allow"
        assert done.provider_state == {"provider": "claude", "data": {"x": 1}}
        assert seen["principal"].subject == "service:voice-agent" and seen["principal"].tenant_id == TENANT
        assert seen["body"]["stream"] is True and seen["body"]["route"] == "voice-fast"
        assert seen["correlation"] == "call-9"
        policy = await brain.authorize(TENANT, "call-9", ToolCall("tc1", "lookup_order", {"order_id": "A-1"}),
                                       {"caller_confirmed": True})
        assert policy["decision"] == "allow"
    finally:
        await brain.close()
        await srv.close()


async def test_gateway_problem_carries_fallback_and_authorize_fails_closed():
    async def chat(req: web.Request) -> web.Response:
        return web.json_response({"type": "x", "title": "No AI provider could answer", "status": 503,
                                  "code": "providers_unavailable", "fallback": {"action": "human_queue",
                                                                                "target": "support"}},
                                 status=503, content_type="application/problem+json")

    app = web.Application()
    app.router.add_post(f"/api/v1/tenants/{TENANT}/ai/chat", chat)
    srv = await start(app)
    brain = GatewayBrain(str(srv.make_url("")), StaticToken("dev"))
    try:
        with pytest.raises(BrainUnavailable) as ei:
            async for _ in brain.respond(TENANT, "c", system="", messages=[], tools=[], context={}, route="x"):
                pass
        assert ei.value.fallback == {"action": "human_queue", "target": "support"} and ei.value.status == 503
        dead = GatewayBrain("http://127.0.0.1:9", StaticToken(None))
        assert (await dead.authorize(TENANT, "c", ToolCall("1", "t", {}), {}))["decision"] == "deny"
        with pytest.raises(BrainUnavailable):
            async for _ in dead.respond(TENANT, "c", system="", messages=[], tools=[], context={}, route="x"):
                pass
        await dead.close()
    finally:
        await brain.close()
        await srv.close()


async def test_action_grant_reaches_integrations():
    """ADR 0023: the gateway's grant comes back from authorize and goes, with the runtime's own token and
    the canonical arguments, to integrations' invoke; a refusal there is a tool failure, not a result."""
    key = Ed25519PrivateKey.generate()
    verifier = JwtVerifier("integrations", jwks=jwks_for(key.public_key()))
    seen: dict = {}

    async def authz(req: web.Request) -> web.Response:
        return web.json_response({"policy": {"decision": "allow", "arguments": {"subject": "Printer"}},
                                  "grant": "g.r.ant", "grant_id": "gid-1"})

    async def invoke(req: web.Request) -> web.Response:
        seen["principal"] = await verifier.verify(req.headers["Authorization"][7:])
        seen["body"] = await req.json()
        seen["tool"] = req.match_info["tool"]
        if seen["body"].get("grant") != "g.r.ant":
            return web.json_response({"code": "grant_required"}, status=403)
        return web.json_response({"result": {"ticket_id": "T-1"}, "grant_id": "gid-1"})

    app = web.Application()
    app.router.add_post(f"/api/v1/tenants/{TENANT}/ai/tool_authorizations", authz)
    app.router.add_post(f"/api/v1/tenants/{TENANT}/integrations/tools/{{tool}}/invoke", invoke)
    srv = await start(app)
    minter = Ed25519Minter(key.private_bytes_raw().hex())
    brain = GatewayBrain(str(srv.make_url("")), minter)
    runner = ToolRunner(tokens=minter)
    try:
        policy = await brain.authorize(TENANT, "call-1", ToolCall("tc9", "create_ticket", {"subject": "Printer"}), {})
        assert policy["grant"] == "g.r.ant" and policy["grant_id"] == "gid-1"
        from voice_agent.agents import ToolSpec
        spec = ToolSpec("create_ticket", "", {}, executor={"type": "integration", "url": str(srv.make_url(""))})
        got = await runner.run(spec, policy["arguments"], tenant_id=TENANT, call_id="call-1", grant=policy["grant"],
                               tool_call_id="tc9")
        assert got == {"ticket_id": "T-1"} and seen["tool"] == "create_ticket"
        assert seen["body"] == {"arguments": {"subject": "Printer"}, "conversation_id": "call-1", "tool_call_id": "tc9",
                                "grant": "g.r.ant"}
        assert seen["principal"].subject == "service:voice-agent" and seen["principal"].tenant_id == TENANT
        from voice_agent.tools import ToolExecutionError
        with pytest.raises(ToolExecutionError, match="403 grant_required"):
            await runner.run(spec, {"subject": "Printer"}, tenant_id=TENANT, call_id="call-1")
    finally:
        await runner.close()
        await brain.close()
        await srv.close()


# --- speech providers -----------------------------------------------------------------------------


async def test_zc_speech_client_contract():
    got: dict = {"frames": 0, "texts": []}

    async def stt(req: web.Request) -> web.WebSocketResponse:
        got["auth"] = req.headers.get("Authorization")
        ws = web.WebSocketResponse()
        await ws.prepare(req)
        async for msg in ws:
            if msg.type == aiohttp.WSMsgType.TEXT:
                data = json.loads(msg.data)
                got["texts"].append(data)
                if data["type"] == "config" and "call_id" in data:
                    await ws.send_str(json.dumps({"type": "ready"}))
                elif data["type"] == "finalize":
                    await ws.send_str(json.dumps({"type": "final", "text": "مرحبا", "lang": "ar",
                                                  "from_finalize": True, "confidence": 0.9}))
            else:
                got["frames"] += 1
                if got["frames"] == 2:
                    await ws.send_str(json.dumps({"type": "partial", "text": "مر", "lang": "ar"}))
        return ws

    app = web.Application()
    app.router.add_get(f"/api/v1/tenants/{TENANT}/speech/stt", stt)
    srv = await start(app)
    rec = ZcSpeechRecognizer(str(srv.make_url("")), StaticToken("tok"))
    s = await rec.open(tenant_id=TENANT, call_id="c1", language_hints=["en", "ar"], sample_rate=8000)
    try:
        for _ in range(3):
            await s.write(audio.silence(20, 8000))
        await s.set_languages(["ar", "en"])
        await s.finalize()
        results = []
        async for r in s.results():
            results.append(r)
            if r.kind == "final":
                break
        assert [(r.kind, r.text, r.lang) for r in results] == [("partial", "مر", "ar"), ("final", "مرحبا", "ar")]
        assert results[-1].from_finalize is True
        assert got["auth"] == "Bearer tok"
        assert got["texts"][0] == {"type": "config", "call_id": "c1", "language_hints": ["en", "ar"],
                                   "sample_rate": 8000, "encoding": "l16", "channel_label": "caller"}
        assert {"type": "config", "language_hints": ["ar", "en"]} in got["texts"]
    finally:
        await s.close()
        await srv.close()
    with pytest.raises(ProviderError):
        await ZcSpeechRecognizer("http://127.0.0.1:9", StaticToken(None)).open(
            tenant_id=TENANT, call_id="c", language_hints=["en"], sample_rate=8000)


async def test_openai_tts_pcm_stream_and_wav(monkeypatch):
    seen = []

    async def speech(req: web.Request) -> web.StreamResponse:
        body = await req.json()
        seen.append((req.headers.get("Authorization"), body))
        if body["response_format"] == "wav":
            return web.Response(body=audio.to_wav(audio.tone(200, 16000), 16000))
        resp = web.StreamResponse()
        await resp.prepare(req)
        pcm = audio.tone(300, 24000)
        for i in range(0, len(pcm), 4801):  # odd-sized chunks on purpose
            await resp.write(pcm[i:i + 4801])
        return resp

    app = web.Application()
    app.router.add_post("/v1/audio/speech", speech)
    srv = await start(app)
    monkeypatch.setenv("TEST_TTS_KEY", "sk-test")
    tts = OpenAITTS("t", base_url=str(srv.make_url("/v1")), model="m", voices={"ar": "noor"}, api_key_env="TEST_TTS_KEY")
    wav = OpenAITTS("w", base_url=str(srv.make_url("/v1")), model="piper", response_format="wav", locality="local")
    try:
        out = b"".join([c async for c in tts.synthesize("مرحبا", lang="ar", voice=None, sample_rate=8000)])
        assert abs(len(out) - 4800) <= 4  # 300 ms at 8 kHz
        assert seen[0][0] == "Bearer sk-test" and seen[0][1]["voice"] == "noor" and seen[0][1]["input"] == "مرحبا"
        out2 = b"".join([c async for c in wav.synthesize("hi", lang="en", voice="v", sample_rate=8000)])
        assert len(out2) == 3200
        monkeypatch.delenv("TEST_TTS_KEY")
        with pytest.raises(ProviderError):
            async for _ in tts.synthesize("x", lang="en", voice=None, sample_rate=8000):
                pass
    finally:
        await tts.close()
        await wav.close()
        await srv.close()


# --- this service: session open, media socket, supervisor REST, NATS commands -----------------------


def make_manager(brain: ScriptedBrain, calls: RecordingCallControl, sink: MemorySink) -> SessionManager:
    catalog = AgentCatalog.load("config/agents.dev.json")

    def deps_for(profile):
        from voice_agent.providers.sim import SimRecognizer, SimSpeechBus
        return Deps(brain=brain, recognizer=SimRecognizer(SimSpeechBus()), synthesizer=ToneSynthesizer(ms_per_char=10),
                    events=sink, calls=calls, tools=ToolRunner())

    return SessionManager(catalog, deps_for, MediaTokens(b"test-secret-0123456789"), media_url="ws://x/media/v1/streams",
                          max_sessions=2)


async def test_media_socket_session_and_supervisor_rest():
    brain, calls, sink = ScriptedBrain(), RecordingCallControl(), MemorySink()
    m = make_manager(brain, calls, sink)
    app = App(m, verifier=None, dev_insecure_auth=True)
    srv = await start(app.app)
    base = str(srv.make_url(""))
    try:
        async with aiohttp.ClientSession() as http:
            r = await http.post(f"{base}/api/v1/tenants/{TENANT}/voice/sessions",
                                json={"call_id": "call-77", "agent_id": "reception", "caller_number": "+97150"})
            assert r.status == 201
            opened = await r.json()
            assert opened["ok"] and opened["sample_rate"] == 8000 and opened["url"].endswith("/media/v1/streams")
            # the same call opened twice gets the same pending session (pbx-control retries)
            again = m.open(TENANT, {"call_id": "call-77", "agent_id": "reception"})
            assert again["session_id"] == opened["session_id"]
            bad = await http.get(f"{base}/media/v1/streams?token=nope")
            assert bad.status == 401
            ws = await http.ws_connect(f"{base}/media/v1/streams?token={opened['token']}")
            await ws.send_str(json.dumps({"type": "start", "stream_id": "st1", "call_id": "call-77",
                                          "tenant_id": TENANT, "sample_rate": 8000, "channels": 1, "legs": "caller"}))
            got_audio = 0
            while got_audio < 10:
                msg = await asyncio.wait_for(ws.receive(), 5)
                if msg.type == aiohttp.WSMsgType.BINARY:
                    assert len(msg.data) == 320
                    got_audio += 1
                    await ws.send_bytes(audio.silence(20, 8000))
            lst = await (await http.get(f"{base}/api/v1/tenants/{TENANT}/voice/sessions")).json()
            assert [s["call_id"] for s in lst["items"]] == ["call-77"]
            one = await (await http.get(f"{base}/api/v1/tenants/{TENANT}/voice/sessions/call-77")).json()
            assert one["agent_id"] == "reception", one
            assert one["transcript"][0]["role"] == "agent", one
            w = await http.post(f"{base}/api/v1/tenants/{TENANT}/voice/sessions/call-77/whisper", json={"text": "be brief"})
            assert w.status == 200
            bad_ext = await http.post(f"{base}/api/v1/tenants/{TENANT}/voice/sessions/call-77/takeover",
                                      json={"extension": "abc"})
            assert bad_ext.status == 400
            t = await http.post(f"{base}/api/v1/tenants/{TENANT}/voice/sessions/call-77/takeover",
                                json={"extension": "1001"})
            assert t.status == 200, await t.text()
            end = None
            while True:
                msg = await asyncio.wait_for(ws.receive(), 5)
                if msg.type == aiohttp.WSMsgType.TEXT and json.loads(msg.data).get("type") == "end":
                    end = json.loads(msg.data)
                if msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED):
                    break
            assert end == {"type": "end", "reason": "ended", "outcome": "handoff"}
            assert calls.commands[-1]["target"] == {"type": "extension", "value": "1001"}
            for _ in range(100):
                if sink.of("ended"):
                    break
                await asyncio.sleep(0.02)
            assert sink.of("ended")[0]["data"]["handoff_reason"] == "supervisor"
            gone = await http.get(f"{base}/api/v1/tenants/{TENANT}/voice/sessions/call-77")
            assert gone.status == 404
            # the token was single-use
            ws2 = await http.ws_connect(f"{base}/media/v1/streams?token={opened['token']}")
            await ws2.send_str(json.dumps({"type": "start", "call_id": "call-77", "tenant_id": TENANT}))
            err = json.loads((await ws2.receive()).data)
            assert err["type"] == "error"
            await ws2.close()
    finally:
        await srv.close()


async def test_rest_auth_rules():
    key = Ed25519PrivateKey.generate()
    minter = Ed25519Minter(key.private_bytes_raw().hex())
    m = make_manager(ScriptedBrain(), RecordingCallControl(), MemorySink())
    app = App(m, verifier=JwtVerifier("voice-agent", jwks=jwks_for(key.public_key())))
    srv = await start(app.app)
    base = str(srv.make_url(""))

    def tok(sub: str, tid: str | None, roles: list[str]) -> str:
        import time
        now = int(time.time())
        return minter.mint({"iss": "zenconnect", "sub": sub, "aud": "voice-agent", "iat": now, "exp": now + 60,
                            "tid": tid, "roles": roles})

    try:
        async with aiohttp.ClientSession() as http:
            url = f"{base}/api/v1/tenants/{TENANT}/voice/sessions"
            assert (await http.get(url)).status == 401
            agent_tok = {"Authorization": f"Bearer {tok('user:1', TENANT, ['agent'])}"}
            assert (await http.get(url, headers=agent_tok)).status == 403
            other = {"Authorization": f"Bearer {tok('user:2', '00000000-0000-4000-8000-000000000000', ['supervisor'])}"}
            assert (await http.get(url, headers=other)).status == 403
            sup = {"Authorization": f"Bearer {tok('user:3', TENANT, ['supervisor'])}"}
            assert (await http.get(url, headers=sup)).status == 200
            assert (await http.post(url, json={"call_id": "c", "agent_id": "support"}, headers=sup)).status == 403
            svc = {"Authorization": f"Bearer {tok('service:pbx-control', TENANT, [])}"}
            assert (await http.post(url, json={"call_id": "c", "agent_id": "nope"}, headers=svc)).status == 404
            assert (await http.post(url, json={"call_id": "c1", "agent_id": "support"}, headers=svc)).status == 201
            assert (await http.post(url, json={"call_id": "c2", "agent_id": "support"}, headers=svc)).status == 201
            full = await http.post(url, json={"call_id": "c3", "agent_id": "support"}, headers=svc)
            assert full.status == 503 and (await full.json())["code"] == "at_capacity"
            agents = await (await http.get(f"{base}/api/v1/tenants/{TENANT}/voice/agents", headers=sup)).json()
            assert {a["id"] for a in agents["items"]} == {"support", "reception"}
    finally:
        await srv.close()


async def test_a_limited_supervisor_reaches_only_calls_for_their_queues():
    """web-admin puts the queues of a supervisor limited to their own (migration 115) in the token."""
    key = Ed25519PrivateKey.generate()
    minter = Ed25519Minter(key.private_bytes_raw().hex())
    m = make_manager(ScriptedBrain(), RecordingCallControl(), MemorySink())  # its agent hands over to "support"
    srv = await start(App(m, verifier=JwtVerifier("voice-agent", jwks=jwks_for(key.public_key()))).app)
    url = f"{str(srv.make_url('')).rstrip('/')}/api/v1/tenants/{TENANT}/voice/sessions"

    def who(queues: object = None) -> dict[str, str]:
        now = int(time.time())
        claims = {"iss": "zenconnect", "sub": "user:3", "aud": "voice-agent", "iat": now, "exp": now + 60, "tid": TENANT,
                  "roles": ["supervisor"], **({} if queues is None else {"queues": queues})}
        return {"Authorization": f"Bearer {minter.mint(claims)}"}

    class Live:
        def __init__(self, sid: str, handoff: Handoff):
            self.info = type("I", (), {"tenant_id": TENANT, "session_id": sid, "call_id": f"call-{sid}"})()
            self.agent = type("A", (), {"handoff": handoff})()
            self.transcript: list[dict[str, str]] = []
            self.ended_by: list[str] = []

        def snapshot(self) -> dict[str, str]:
            return {"session_id": self.info.session_id}

        async def end(self, by: str) -> dict[str, bool]:
            self.ended_by.append(by)
            return {"ok": True}

    calls = [Live("s1", Handoff(queue="support")), Live("s2", Handoff(queue="support", queue_number="8001"))]
    m.live = {c.info.session_id: c for c in calls}  # type: ignore[misc]
    try:
        async with aiohttp.ClientSession() as http:
            async def seen(h: dict[str, str]) -> list[str]:
                r = await http.get(url, headers=h)
                assert r.status == 200
                return [i["session_id"] for i in (await r.json())["items"]]

            assert await seen(who()) == ["s1", "s2"]  # not limited
            assert await seen(who(["support", "8001"])) == ["s1", "s2"]
            assert await seen(who(["sales", "8000"])) == []
            assert await seen(who([])) == []  # supervises no queue
            assert await seen(who(["sales", "8001"])) == ["s2"]  # the number counts when the agent has one
            assert (await http.get(url, headers=who("support"))).status == 401
            for path, body in (("", None), ("/end", {}), ("/whisper", {"text": "x"}), ("/takeover", {"extension": "1001"}),
                               ("/approvals/a1", {"approved": True})):
                for sid in ("s1", "call-s1"):
                    do = http.get if body is None else http.post
                    r = await do(f"{url}/{sid}{path}", headers=who(["sales"]), **({} if body is None else {"json": body}))
                    assert r.status == 404, path
            assert calls[0].ended_by == []
            assert (await http.get(f"{url}/s1", headers=who(["support"]))).status == 200
            assert (await http.post(f"{url}/s1/end", json={}, headers=who(["support"]))).status == 200
            assert calls[0].ended_by == ["user:3"]
    finally:
        await srv.close()


async def test_nats_command_handler():
    m = make_manager(ScriptedBrain(), RecordingCallControl(), MemorySink())
    env = {"specversion": "1.0", "id": "x", "type": "zc.voice.cmd.session_open", "source": "service/pbx-control",
           "tenantid": TENANT, "data": {"call_id": "c-1", "agent_id": "support", "language": "ar",
                                        "node": {"max_turns": 5, "outcomes": ["resolved", "payment"]}}}
    reply = await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.session_open", json.dumps(env).encode())
    assert reply["ok"] and reply["token"]
    fb = reply["fallback"]  # where the media side sends the caller if the stream dies without an end frame
    assert fb["type"] == "queue" and fb["enqueue"]["language"] == "ar" and fb["enqueue"]["required_skills"] == ["lang_ar"]
    assert reply["last_resort"] == {"type": "voicemail", "value": "1000"}
    pending = m.pending[reply["session_id"]]
    assert pending.agent.max_turns == 5 and set(pending.agent.outcomes) == {"resolved", "payment"}
    assert pending.info.language == "ar"
    bad = {**env, "tenantid": "00000000-0000-4000-8000-000000000000"}
    assert (await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.session_open", json.dumps(bad).encode()))["code"] == \
        "tenant_mismatch"
    r = await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.takeover", json.dumps({"call_id": "zzz",
                                                                                     "extension": "1001"}).encode())
    assert r == {"ok": False, "code": "unknown_session", "message": "no live AI session with that id"}
    assert (await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.reboot", b"{}"))["code"] == "invalid"
    assert (await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.session_open", b"not json"))["code"] == "invalid"
    r = await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.session_open", json.dumps({"call_id": "c-2"}).encode())
    assert r["code"] == "invalid"


async def test_knowledge_search_tool_uses_conv_intel():
    from voice_agent.agents import ToolSpec

    seen = {}

    async def search(req: web.Request) -> web.Response:
        seen["q"] = dict(req.query)
        seen["auth"] = req.headers.get("Authorization")
        return web.json_response({"items": [{"article_id": "a1", "title": "Returns", "snippet": "30 days",
                                             "score": 0.9, "source_url": "https://kb/returns", "lang": "en"}]})

    app = web.Application()
    app.router.add_get(f"/api/v1/tenants/{TENANT}/knowledge/search", search)
    srv = await start(app)
    runner = ToolRunner(tokens=StaticToken("kb-token"))
    spec = ToolSpec(name="search_knowledge", description="", parameters={},
                    executor={"type": "knowledge", "url": str(srv.make_url("")), "limit": 2})
    try:
        out = await runner.run(spec, {"query": "return policy", "lang": "en"}, tenant_id=TENANT, call_id="c")
        assert out == {"results": [{"title": "Returns", "snippet": "30 days", "source": "https://kb/returns"}]}
        assert seen == {"q": {"q": "return policy", "limit": "2", "lang": "en"}, "auth": "Bearer kb-token"}
    finally:
        await runner.close()
        await srv.close()


# --- ADR 0024: the AI off switch is checked before a session takes a call ------------------------------


async def test_feature_gate_sends_callers_to_people_when_ai_is_off_or_down():
    from voice_agent.features import FeatureGate

    state = {"status": 200, "enabled": True, "hits": 0}

    async def features(req: web.Request) -> web.Response:
        state["hits"] += 1
        assert req.headers.get("Authorization") == "Bearer tok"
        if state["status"] != 200:
            return web.json_response({"code": "x"}, status=state["status"])
        return web.json_response({"features": [
            {"id": "copilot", "enabled": False, "off_by": "site"},
            {"id": "voice_agent", "enabled": state["enabled"], "off_by": None if state["enabled"] else "company"}]})

    gw = web.Application()
    gw.router.add_get("/api/v1/tenants/{tid}/ai/features", features)
    srv = await start(gw)
    gate = FeatureGate(str(srv.make_url("")), StaticToken("tok"), ttl_s=0, fail_ttl_s=0)
    brain, calls, sink = ScriptedBrain(), RecordingCallControl(), MemorySink()
    m = make_manager(brain, calls, sink)
    m.gate = gate
    try:
        # on: a session opens as before (copilot being off does not matter)
        ok = await m.open_gated(TENANT, {"call_id": "g1", "agent_id": "support", "language": "ar"})
        assert ok["ok"]
        # off: refused, with the agent's handover queue (and its Arabic skill) as the fallback
        state["enabled"] = False
        reply = await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.session_open",
                                          json.dumps({"call_id": "g2", "agent_id": "support", "language": "ar"}).encode())
        assert reply["ok"] is False and reply["code"] == "ai_off", reply
        assert reply["fallback"]["type"] == "queue" and reply["fallback"]["value"] == "support"
        assert reply["fallback"]["enqueue"]["required_skills"] == ["lang_ar"]
        assert "company" in reply["message"]
        # a call this runtime already holds keeps its session (pbx-control retries the open)
        again = await m.open_gated(TENANT, {"call_id": "g1", "agent_id": "support"})
        assert again["session_id"] == ok["session_id"]
        # the gateway fails: refused as unavailable, same fallback
        state["status"] = 500
        reply = await handle_nats_command(m, f"zc.{TENANT}.voice.cmd.session_open",
                                          json.dumps({"call_id": "g3", "agent_id": "reception"}).encode())
        assert reply["code"] == "ai_unavailable" and reply["fallback"]["value"] == "reception", reply
        # an older gateway without the switches: on
        state["status"] = 404
        assert (await m.open_gated(TENANT, {"call_id": "g4", "agent_id": "reception"}))["ok"]
        # REST callers get the same refusal as a problem with the fallback
        state["status"], state["enabled"] = 200, False
        app = App(m, verifier=None, dev_insecure_auth=True)
        api = await start(app.app)
        try:
            async with aiohttp.ClientSession() as http:
                r = await http.post(f"{str(api.make_url('')).rstrip('/')}/api/v1/tenants/{TENANT}/voice/sessions",
                                    json={"call_id": "g5", "agent_id": "reception"})
                body = await r.json(content_type=None)
                assert r.status == 503 and body["code"] == "ai_off" and body["fallback"]["value"] == "reception", body
        finally:
            await api.close()
    finally:
        await gate.close()
        await srv.close()
    # the gateway is not running at all
    dead = FeatureGate("http://127.0.0.1:9", StaticToken(None), timeout_s=0.5)
    try:
        code, _ = await dead(TENANT)
        assert code == "ai_unavailable"
        assert await dead(TENANT) == (code, _)  # cached briefly, no second wait
    finally:
        await dead.close()
