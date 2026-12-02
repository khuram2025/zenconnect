"""Contract tests against fake servers: ai-gateway (chat SSE, tool authorisation, problems),
the conv-intel STT socket, OpenAI-compatible TTS, and this service's own media socket and commands."""

from __future__ import annotations

import asyncio
import json

import aiohttp
import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from tests.harness import TENANT
from voice_agent import audio
from voice_agent.agents import AgentCatalog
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
