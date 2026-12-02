"""Spoken forms, turn rules, VAD, chunking, audio helpers, tokens and configuration."""

from __future__ import annotations

import time

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from voice_agent import audio
from voice_agent.agents import AgentCatalog, ConfigError
from voice_agent.auth import AuthError, Ed25519Minter, JwtVerifier, MediaTokens, jwks_for
from voice_agent.chunker import SentenceChunker
from voice_agent.normalize import ar, en, speakable
from voice_agent.turns import EndOfTurnPolicy, asks_for_human, is_backchannel, is_emergency, yes_no
from voice_agent.vad import EnergyVAD, VadEvent

# --- spoken forms ---------------------------------------------------------------------------------


@pytest.mark.parametrize("text,want", [
    ("Your refund of AED 1,250.50 is due on 2026-12-02.",
     "Your refund of one thousand two hundred fifty dirhams and fifty fils is due on December second, twenty twenty-six."),
    ("Call +971 50 123 4567", "Call plus nine seven one, five zero, one two three, four five six seven"),
    ("email john.doe@example.com", "email john dot doe at example dot com"),
    ("IBAN AE07 0331 2345 6789 0123 456",
     "IBAN A E zero seven, zero three three one, two three four five, six seven eight nine, zero one two three, four five six"),
    ("Order ORD-12345 at 14:30", "Order O R D dash one two three four five at two thirty PM"),
    ("$12.99, 25% off, the 21st", "twelve dollars and ninety-nine cents, twenty-five percent off, the twenty-first"),
    ("account 1234567 has 3 items", "account one two three four five six seven has three items"),
    ("on 02/12/2026 at 9:05 am", "on December second, twenty twenty-six at nine oh five AM"),
    ("3,000 SAR", "three thousand riyals"),
    ("KWD 1.250", "one dinar and two hundred fifty fils"),
    ("1999 and 1905", "one thousand nine hundred ninety-nine and one thousand nine hundred five"),
])
def test_english_spoken_forms(text, want):
    assert speakable(text, "en") == want


@pytest.mark.parametrize("text,want", [
    ("رصيدك ١٢٥٠ درهم حتى ٢٠٢٦-١٢-٠٢", "رصيدك ألف ومائتان وخمسون درهماً حتى الثاني من ديسمبر عام ألفين وستة وعشرين"),
    ("المبلغ 3 ريال", "المبلغ ثلاثة ريالات"),
    ("المبلغ 15 USD", "المبلغ خمسة عشر دولاراً"),
    ("المبلغ 1.05 SAR", "المبلغ ريال واحد وخمس هللات"),
    ("الموعد 14:30", "الموعد الساعة الثانية والنصف ظهراً"),
    ("اتصل على +971 50 123", "اتصل على زائد تسعة سبعة واحد، خمسة صفر، واحد اثنان ثلاثة"),
    ("خصم 25%", "خصم خمسة وعشرون بالمائة"),
    ("2 درهم و 11 درهم و 100 درهم", "درهمان و أحد عشر درهماً و مائة درهم"),
])
def test_arabic_spoken_forms(text, want):
    assert speakable(text, "ar") == want


def test_number_words():
    assert en.cardinal(1_000_001) == "one million one"
    assert en.ordinal(12) == "twelfth" and en.ordinal(40) == "fortieth" and en.ordinal(101) == "one hundred first"
    assert en.year(2026) == "twenty twenty-six" and en.year(2005) == "two thousand five"
    assert ar.cardinal(2_500_000) == "مليونان وخمسمائة ألف"
    assert ar.cardinal(11_000) == "أحد عشر ألفاً" and ar.cardinal(3000) == "ثلاثة آلاف"
    assert ar.year(2026) == "ألفين وستة وعشرين"
    assert ar.counted(12, "halala") == "اثنتا عشرة هللة" and ar.counted(5, "minute") == "خمس دقائق"


def test_lexicon_and_mdy_dates():
    assert speakable("Welcome to ZenConnect", "en", {"ZenConnect": "Zen Connect"}) == "Welcome to Zen Connect"
    assert speakable("on 02/12/2026", "en", date_order="mdy") == "on February twelfth, twenty twenty-six"


# --- turn rules -----------------------------------------------------------------------------------


def test_backchannels_and_answers():
    for t, lang in [("uh-huh", "en"), ("okay", "en"), ("mm hmm", "en"), ("تمام", "ar"), ("أيوه", "ar"), ("", "en")]:
        assert is_backchannel(t, lang), t
    for t in ("wait", "no no stop", "actually I need", "لحظة لو سمحت"):
        assert not is_backchannel(t, "en"), t
    assert yes_no("yes please", "en") is True and yes_no("no thanks", "en") is False
    assert yes_no("نعم", "ar") is True and yes_no("لا", "ar") is False and yes_no("maybe", "en") is None
    assert is_emergency("please call an ambulance") and is_emergency("أحتاج إسعاف") and not is_emergency("hello")
    assert asks_for_human("can I talk to a real person") and asks_for_human("ابي اكلم موظف")
    assert not asks_for_human("what is the status of my order please")


def test_end_of_turn_waits_longer_after_continuation_words():
    p = EndOfTurnPolicy()
    assert p.silence_needed_ms("I want to pay my bill and", "en") == p.incomplete_ms
    assert p.silence_needed_ms("ابي ادفع الفاتورة و", "ar") == p.incomplete_ms
    assert p.silence_needed_ms("Where is my order?", "en") == p.complete_ms
    assert p.silence_needed_ms("yes", "en") == p.complete_ms
    assert p.silence_needed_ms("my order is late", "en") == p.base_ms
    assert p.silence_needed_ms("", "en") == p.no_text_ms


def test_energy_vad_detects_speech_and_ignores_steady_noise():
    v = EnergyVAD()
    events = []
    for f in audio.frames(audio.silence(400, 8000) + audio.noise(600, 8000, 0.15, seed=1) + audio.silence(400, 8000), 8000):
        e = v.process(f)
        if e:
            events.append(e)
    assert events == [VadEvent.SPEECH_START, VadEvent.SPEECH_END]
    v2 = EnergyVAD()
    hum = audio.tone(3000, 8000, 50.0, 0.003)  # quiet steady hum, ~ -53 dBFS
    assert [e for e in (v2.process(f) for f in audio.frames(hum, 8000)) if e] == []


def test_sentence_chunker():
    c = SentenceChunker()
    out = []
    for piece in ["Your total is 1", ".5 dirhams. Shall I", " continue? Yes", "."]:
        out += c.push(piece)
    out += c.flush()
    assert out == ["Your total is 1.5 dirhams.", "Shall I continue?", "Yes."]
    c2 = SentenceChunker(first_soft_after=30)
    assert c2.push("Let me look that up for you, it may take a moment ") == ["Let me look that up for you,"]
    assert SentenceChunker().push("هل تريد المتابعة؟ نعم") == ["هل تريد المتابعة؟"]


def test_audio_helpers():
    pcm = audio.tone(100, 8000)
    assert len(pcm) == 1600 and len(audio.resample(pcm, 8000, 16000)) == 3200
    assert len(audio.resample(audio.tone(100, 24000), 24000, 8000)) == 1600
    wav = audio.to_wav(pcm, 8000)
    assert audio.from_wav(wav) == (pcm, 8000)
    stereo = bytes(b for i in range(0, len(pcm), 2) for b in (pcm[i:i + 2] + b"\x00\x00"))
    assert audio.deinterleave_first(stereo) == pcm
    assert audio.dbfs(audio.silence(20, 8000)) == -120.0


# --- tokens ---------------------------------------------------------------------------------------


def test_media_tokens():
    t = MediaTokens(b"0123456789abcdef0123")
    tok = t.mint("s1", "c1", "t1")
    assert t.verify(tok) == {"session_id": "s1", "call_id": "c1", "tenant_id": "t1"}
    body, mac = tok.split(".")
    with pytest.raises(AuthError):
        t.verify(body + "x." + mac)
    with pytest.raises(AuthError):
        t.verify(tok, now=time.time() + 120)
    with pytest.raises(AuthError):
        MediaTokens(b"another-secret-16b").verify(tok)


async def test_service_jwt_round_trip_and_checks():
    key = Ed25519PrivateKey.generate()
    seed = key.private_bytes_raw().hex()
    minter = Ed25519Minter(seed)
    verifier = JwtVerifier("ai-gateway", jwks=jwks_for(key.public_key()))
    p = await verifier.verify(minter.get("ai-gateway", "tid-1"))
    assert (p.subject, p.tenant_id, p.is_service) == ("service:voice-agent", "tid-1", True)
    assert minter.get("ai-gateway", "tid-1") == minter.get("ai-gateway", "tid-1")  # cached
    with pytest.raises(AuthError, match="audience"):
        await JwtVerifier("voice-agent", jwks=jwks_for(key.public_key())).verify(minter.get("ai-gateway", None))
    now = int(time.time())
    with pytest.raises(AuthError, match="expired"):
        await verifier.verify(minter.mint({"iss": "zenconnect", "sub": "x", "aud": "ai-gateway", "iat": now - 900,
                                           "exp": now - 600}))
    with pytest.raises(AuthError, match="5 minutes"):
        await verifier.verify(minter.mint({"iss": "zenconnect", "sub": "x", "aud": "ai-gateway", "iat": now,
                                           "exp": now + 3600}))
    other = Ed25519Minter(Ed25519PrivateKey.generate().private_bytes_raw().hex())
    with pytest.raises(AuthError, match="signature"):
        await verifier.verify(other.get("ai-gateway", None))


# --- configuration --------------------------------------------------------------------------------


def test_dev_config_loads():
    cat = AgentCatalog.load("config/agents.dev.json")
    assert set(cat.profiles) >= {"cascade_cloud", "cascade_local", "edge_local", "dual_brain", "speech_to_speech"}
    a = cat.agent("any-tenant", "support")
    assert a is not None and a.tool("issue_refund") is not None and a.handoff.skills_by_language["ar"] == ["lang_ar"]


def test_local_only_profile_refuses_cloud_speech():
    raw = {"speech_providers": {"cloud-tts": {"type": "openai-tts", "base_url": "https://x", "model": "m",
                                              "locality": "cloud"}},
           "profiles": {"sovereign": {"mode": "cascade", "stt": "sim", "tts": "cloud-tts", "local_only": True}},
           "tenants": {}}
    with pytest.raises(ConfigError, match="local_only"):
        AgentCatalog.from_dict(raw)


def test_unknown_agent_fields_are_rejected():
    raw = {"profiles": {"p": {"mode": "cascade"}}, "tenants": {"default": {"agents": {"a": {"name": "A", "profile": "p",
                                                                                        "temprature": 1}}}}}
    with pytest.raises(ConfigError, match="unknown fields"):
        AgentCatalog.from_dict(raw)
