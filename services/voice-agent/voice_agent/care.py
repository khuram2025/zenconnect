"""Bounded tenant-specific OpenRouter Realtime pilot. No caller metadata in model requests."""
import asyncio
import base64
import hashlib
import logging
import os
import re
import time
from pathlib import Path

import aiohttp

from .audio import resample
from .session import VoiceSession

TENANT = os.getenv("ZC_CARE_TENANT", "")
AGENT = os.getenv("ZC_CARE_AGENT", "")
PROFILE = os.getenv("ZC_CARE_PROFILE") or "realtime_care"
MODEL = "google/gemini-live-1"
log = logging.getLogger("voice_agent.complaints")


def configure(agent, tenant, request):
    if not TENANT or not AGENT or tenant != TENANT or agent.id != AGENT or (request.get("inputs") or {}).get("direction") == "outbound":
        return False
    # The catalog copy is private to this call. Keep the original IVR lane for escalation.
    if request.get("language") == "ar" or (request.get("node") or {}).get("id") == "care_ar":
        agent.default_language = "ar" if "ar" in agent.languages else agent.languages[-1]
        if os.getenv("ZC_CARE_AR_QUEUE") and os.getenv("ZC_CARE_AR_NUMBER"):
            agent.handoff.queue = os.environ["ZC_CARE_AR_QUEUE"]
            agent.handoff.queue_number = os.environ["ZC_CARE_AR_NUMBER"]
    agent.timeout_s = min(180, agent.timeout_s)
    agent.max_turns = min(16, agent.max_turns)
    return True


class Clips:
    # Only reviewed, static prompts may be served from disk. Never cache conversations.
    @staticmethod
    def path(text):
        return Path(__file__).with_name("care_audio") / (hashlib.sha256(text.encode()).hexdigest()[:24] + ".pcm")

    async def synthesize(self, text, *, sample_rate, **kwargs):
        yield resample(self.path(text).read_bytes(), 24000, sample_rate)


class CareSession(VoiceSession):
    ws = None
    http = None
    ready = False
    last = 0
    prompts = 0
    waiting = False

    def _say(self, text, *, interruptible=True):
        if not Clips.path(text).is_file():
            log.warning("Unreviewed static care prompt, skipping")
            return None
        return self.speaker.enqueue(text, Clips().synthesize(text, sample_rate=self.t.sample_rate),
                                    interruptible=interruptible)

    async def _cleanup(self):
        self.ready = False
        try:
            await super()._cleanup()
        finally:
            if self.http:
                await self.http.close()

    def _on_dtmf(self, digit):
        if digit == "0":
            self._spawn(self._handoff("caller_request", "Key 0 requested a person.", from_responder=False))

    async def _handoff(self, *args, **kwargs):
        self.ready = False
        await super()._handoff(*args, **kwargs)

    async def _connect(self):
        http = self.http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=9))
        headers = {"Authorization": "Bearer " + self.d.s2s.get("ai-gateway", TENANT)}
        url = os.environ["AI_GATEWAY_URL"].rstrip("/") + "/api/v1/tenants/" + TENANT + "/ai/speech/stt-live"
        async with http.get(url, headers=headers, allow_redirects=False) as response:
            response.raise_for_status()
            cfg = (await response.json())["targets"][0]
        if cfg["provider"] != "openrouter" or cfg["model"] != MODEL:
            raise RuntimeError("voice route unavailable")
        self.ws = await http.ws_connect("wss://openrouter.ai/api/alpha/realtime?model=" + MODEL,
                                         headers={"Authorization": "Bearer " + cfg["api_key"]}, heartbeat=20)
        tools = [{"type": "function", "name": name, "description": desc,
                  "parameters": {"type": "object", "properties": {}}}
                 for name, desc in (("transfer_to_human", "Caller requests a human or needs escalation."),
                                    ("end_call", "Caller says goodbye or explicitly wants to end."))]
        language = {"ar": "Saudi Arabic", "en": "English"}.get(self.lang, self.lang)
        system = self.agent.instructions + "\nInitial language: " + language + ". Follow the caller's spoken language thereafter. Never take real actions. No ticket, refund or callback is possible. Wait for the caller."
        await self.ws.send_json({"type": "session.update", "session": {
            "type": "realtime", "output_modalities": ["audio"], "instructions": system, "tools": tools,
            "audio": {"input": {"format": {"type": "audio/pcm", "rate": self.t.sample_rate}},
                      "output": {"voice": "Kore"}}}})
        while True:
            ev = await self.ws.receive_json()
            if ev["type"] == "error":
                raise RuntimeError("unsupported session")
            if ev["type"] == "session.updated":
                return

    async def _run_s2s(self):
        try:
            intro = self.agent.text(self.agent.disclosure, self.lang) + " " + self.agent.text(self.agent.greeting, self.lang)
            if not Clips.path(intro).is_file():
                raise ValueError("unreviewed disclosure")
            self.state = "listening"
            self.last = time.monotonic()
            self._say(intro)
            self._record("agent", intro)
            await asyncio.wait_for(self._connect(), 10)
            if self.state != "listening":
                return
            self.ready = self.disclosed = True
            self._spawn(self._idle())
            await self._listen()
            if self.state == "listening":
                raise ConnectionError("stream closed")
        except Exception as exc:
            log.warning("Care session unavailable (%s)", type(exc).__name__)
            await self._on_failure("realtime")

    async def _on_audio(self, pcm):
        if self.ready and not self._pci and self.state == "listening":
            try:
                await self.ws.send_json({"type": "input_audio_buffer.append",
                                         "audio": base64.b64encode(pcm).decode()})
            except Exception:
                self.ready = False
                self._spawn(self._on_failure("realtime"))

    async def _idle(self):
        while self.ready:
            await asyncio.sleep(.25)
            if self.speaker.active and self._s2s_seg_q is None:
                self.last = time.monotonic()
            if time.monotonic() - self.last < self.agent.no_input_s:
                continue
            if self.waiting or self._s2s_seg_q is not None or self.prompts >= self.agent.max_reprompts:
                await self._handoff("no_input", "No response on test call.", from_responder=False)
                return
            self.prompts += 1
            self.last = time.monotonic()
            self._say(self.agent.text(self.agent.reprompt, self.lang))

    def _end_audio(self):
        if self._s2s_seg_q is not None:
            self._s2s_seg_q.put_nowait(None)
            self._s2s_seg_q = None

    def _remember(self, role, text):
        if text.strip():
            lang = "ar" if re.search(r"[\u0600-\u06ff\u0750-\u077f]", text) else "en"
            self._maybe_switch_language(lang)
            self._record(role, text.strip())

    async def _listen(self):
        transcript = ""
        async for msg in self.ws:
            if not self.ready or self.state != "listening":
                return
            e = msg.json()
            typ = e["type"]
            if typ == "error":
                raise RuntimeError("voice error")
            if typ == "input_audio_buffer.speech_started":
                self.last = time.monotonic()
                self.prompts = 0
                self._end_audio()
                transcript = ""
                if self.agent.barge_in and self.speaker.active:
                    self.barge_ins += 1
                    await self.speaker.interrupt()
            elif typ == "input_audio_buffer.speech_stopped":
                self.last = time.monotonic()
                self.waiting = True
            elif typ.endswith("input_audio_transcription.completed"):
                self._remember("caller", e.get("transcript",""))
            elif typ == "response.output_audio_transcript.delta":
                transcript += e["delta"]
            elif typ == "response.output_audio.delta":
                self.last = time.monotonic()
                self.waiting = False
                self.prompts = 0
                if self._s2s_seg_q is None:
                    self._s2s_segment("")
                self._s2s_seg_q.put_nowait(resample(base64.b64decode(e["delta"]), 24000, self.t.sample_rate))
            elif typ == "response.output_audio.done":
                self._end_audio()
            elif typ == "response.done":
                self._end_audio()
                self._remember("agent", transcript)
                transcript = ""
                if e["response"].get("status") == "failed":
                    raise RuntimeError("voice failed")
                if e["response"].get("status") == "completed":
                    self.turns += 1
                    if self.turns >= self.agent.max_turns:
                        await self.speaker.drain()
                        await self._handoff("other", "Test turn limit reached.", from_responder=False)
                        return
            elif typ in ("response.function_call_arguments.done","response.output_item.done"):
                item = e.get("item",e)
                if item.get("name") == "transfer_to_human":
                    await self._handoff("caller_request", "Caller requested the complaints team.", from_responder=False)
                    return
                if item.get("name") == "end_call":
                    self.ready = False
                    self.state = "ending"
                    self._end_audio()
                    await self._say_and_wait(self.agent.text(self.agent.goodbye,self.lang),interruptible=False)
                    await self._finish("contained","resolved",summary="Test ended. No ticket created.",action={"type":"hangup"})
                    return
