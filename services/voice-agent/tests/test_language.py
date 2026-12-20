"""Language detection and switching (build plan P5-07): the word rules, the tracker, the targets on the
synthetic test calls in tests/data/language/calls.jsonl, and a simulated call that switches both ways."""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path

import pytest

from tests.harness import make_call
from voice_agent.brain import Reply, ScriptedBrain
from voice_agent.language import LanguageTracker, detect

ROOT = Path(__file__).resolve().parents[3]
CALLS = ROOT / "tests/data/language/calls.jsonl"


@pytest.mark.parametrize("text,lang,kind", [
    ("كم رصيدي", "ar", "script"),
    ("I want to check my balance", "en", "words"),
    ("salam, abi a3ref kam el raseed", "ar", "arabizi"),
    ("ابي اغير الـ password حقي", "ar", "mixed"),
    ("thank you habibi, can you check the delivery time", "en", "words"),
    ("تمام", "ar", "script"),
    ("ok", None, "shared"),
    ("inshallah", None, "shared"),
    ("salam alaikum", None, "shared"),
    ("2day is fine for me", "en", "words"),
    ("1234", None, "none"),
])
def test_detect(text, lang, kind):
    d = detect(text)
    assert (d.lang, d.kind) == (lang, kind), d


def test_tracker_rules():
    t = LanguageTracker(["en", "ar"], "en")
    assert t.observe("hello", "en") is None              # a greeting settles nothing
    assert t.observe("وين طلبي", "en") == "ar"            # Arabic letters beat a wrong label
    assert t.observe("ok", "en") is None                  # "ok" in an Arabic call is not a switch
    assert t.observe("thank you", "en") is None
    assert t.lang == "ar"
    assert t.observe("Where is my order? It was due yesterday", "ar") == "en"  # a clear sentence: at once
    assert t.observe("ابي اغير الـ password حقي", None) == "ar"


def test_known_language_needs_clear_evidence():
    # The IVR said Arabic: one English word does not undo it, a weak pair does.
    t = LanguageTracker(["en", "ar"], "ar", known=True)
    assert t.observe("hello", "en") is None
    assert t.observe("help", "en") is None and t.lang == "ar"
    assert t.observe("billing", "en") == "en"


def test_agent_languages_limit_the_switch():
    t = LanguageTracker(["en"], "en")
    assert t.observe("كم رصيدي", "ar") is None and t.lang == "en"


def _score(calls):
    by2 = switches = same_turn = false = 0
    for c in calls:
        t = LanguageTracker(c["languages"], c["initial"], known=c["known"])
        prev = c["initial"]
        for k, u in enumerate(c["utterances"]):
            t.observe(u["text"], u["label"])
            if k == 1:
                by2 += t.lang == u["truth"]
            if k == c["switch_at"]:
                switches += 1
                same_turn += t.lang == u["truth"]
            if t.lang != prev and t.lang != u["truth"]:
                false += 1
            prev = t.lang
    return by2 / len(calls), same_turn / max(switches, 1), false, switches


def test_targets_on_the_test_calls():
    calls = [json.loads(x) for x in CALLS.read_text(encoding="utf-8").splitlines()]
    # The file records the tracker's decisions (the channels port checks against them): still current?
    for c in calls:
        t = LanguageTracker(c["languages"], c["initial"], known=c["known"])
        for u in c["utterances"]:
            t.observe(u["text"], u["label"])
            assert t.lang == u["expect"], (c["id"], u, "regenerate: tests/tools/gen_language_calls.py")
    by2, same_turn, false, switches = _score(calls)
    print(f"{len(calls)} calls: right by the 2nd utterance {by2:.1%}; {switches} switches followed in the same turn "
          f"{same_turn:.1%}; wrong switches {false}")
    assert by2 >= 0.97 and same_turn >= 0.97 and false <= len(calls) // 200


def test_targets_hold_on_fresh_calls():
    sys.path.insert(0, str(ROOT / "tests/tools"))
    import gen_language_calls as gen
    for seed in (11, 12):
        rng = random.Random(seed)
        by2, same_turn, false, _ = _score([gen.call(rng, i) for i in range(1000)])
        assert by2 >= 0.97 and same_turn >= 0.97 and false <= 5, (seed, by2, same_turn, false)




@pytest.mark.asyncio
async def test_call_switches_on_the_turn_and_ignores_ok():
    brain = ScriptedBrain([(r"[؀-ۿ]", Reply("حاضر، أتحقق لك الحين.")), (r".", Reply("Sure, checking now."))])
    c = make_call(brain=brain)
    try:
        c.start()
        await c.caller.wait_agent_spoke_then_quiet(300)
        # The recognizer labels the Arabic turn "en" (a slip): the words decide, the reply is Arabic.
        await c.caller.say("وين طلبي؟ كان المفروض يوصل امس", lang="en")
        await c.caller.wait_until(lambda: any(s.lang == "ar" for s in c.tts.spoken))
        await c.caller.wait_agent_spoke_then_quiet(300)
        assert c.session.lang == "ar" and "Arabic" in brain.requests[-1]["system"]
        # "ok" alone stays Arabic.
        await c.caller.say("ok", lang="en")
        await c.caller.wait_agent_spoke_then_quiet(300)
        assert c.session.lang == "ar" and "Arabic" in brain.requests[-1]["system"]
        # A full English sentence: the reply to it is English.
        await c.caller.say("Actually can you send me the invoice by email", lang="en")
        await c.caller.wait_until(lambda: c.session.lang == "en")
        await c.caller.wait_agent_spoke_then_quiet(300)
        assert "English" in brain.requests[-1]["system"]
        assert c.session.languages_used == ["en", "ar"]
    finally:
        await c.close()
