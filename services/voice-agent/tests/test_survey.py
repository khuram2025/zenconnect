"""End-of-call satisfaction survey (build plan P1-03)."""

from __future__ import annotations

import pytest

from tests.harness import make_agent, make_call
from voice_agent.agents import Survey
from voice_agent.brain import Reply, ScriptedBrain, ToolCall
from voice_agent.surveys import parse_spoken


class FakeSurveys:
    def __init__(self, ask: bool = True, ok: bool = True):
        self.ask, self.ok = ask, ok
        self.checked: list[tuple[str, str, str | None]] = []
        self.recorded: list[dict] = []

    async def may_ask(self, tenant_id: str, call_id: str, caller: str | None) -> bool:
        self.checked.append((tenant_id, call_id, caller))
        return self.ask

    async def record(self, tenant_id: str, body: dict) -> bool:
        self.recorded.append(body)
        return self.ok


def bye_brain() -> ScriptedBrain:
    return ScriptedBrain([(r"bye", Reply("Glad I could help!", [ToolCall("", "end_call", {"outcome": "resolved"})]))])


def survey_call(surveys: FakeSurveys, enabled: bool = True):
    c = make_call(agent=make_agent(survey=Survey(enabled=enabled)), brain=bye_brain())
    c.session.d.surveys = surveys
    return c


async def start(c) -> None:
    c.start()
    await c.caller.wait_agent_spoke_then_quiet(300)
    await c.caller.say("that is all, bye")


@pytest.mark.asyncio
async def test_resolved_call_asks_and_stores_the_score():
    s = FakeSurveys()
    c = survey_call(s)
    try:
        await start(c)
        await c.caller.wait_until(lambda: any("number from one to five" in x for x in c.spoken()), timeout=10)
        await c.caller.wait_agent_spoke_then_quiet(300)
        await c.caller.say("I would say four")
        r = await c.result()
        assert (r.outcome, r.flow_outcome) == ("contained", "resolved")
        assert s.checked == [(c.session.info.tenant_id, "call-1", "+971501234567")]
        assert s.recorded == [{"call_id": "call-1", "caller": "+971501234567", "ai_agent_id": "support", "language": "en", "score": 4}]
        assert any("Thank you for your feedback" in x for x in c.spoken())
        assert c.calls.commands[-1]["target"] == {"type": "hangup"}
        d = c.events.of("ended")[0]["data"]
        assert (d["survey"], d["csat"]) == ("answered", 4)
        # the question is in the transcript, marked as the survey
        assert any(e.get("survey") for e in c.session.transcript if e["role"] == "agent")
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_opted_out_caller_is_not_asked():
    s = FakeSurveys(ask=False)
    c = survey_call(s)
    try:
        await start(c)
        r = await c.result()
        assert r.flow_outcome == "resolved" and s.recorded == []
        assert not any("number from one to five" in x for x in c.spoken())
        assert c.events.of("ended")[0]["data"]["survey"] is None
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_survey_off_never_checks():
    s = FakeSurveys()
    c = survey_call(s, enabled=False)
    try:
        await start(c)
        await c.result()
        assert s.checked == [] and s.recorded == []
    finally:
        await c.close()


@pytest.mark.asyncio
async def test_silence_after_the_question_is_declined_and_stop_opts_out():
    s = FakeSurveys()
    c = survey_call(s)
    try:
        await start(c)
        await c.caller.wait_until(lambda: any("number from one to five" in x for x in c.spoken()), timeout=10)
        r = await c.result()  # caller stays silent
        assert r.flow_outcome == "resolved"
        assert s.recorded[0]["declined"] is True and "score" not in s.recorded[0]
    finally:
        await c.close()
    s2 = FakeSurveys()
    c = survey_call(s2)
    try:
        await start(c)
        await c.caller.wait_until(lambda: any("number from one to five" in x for x in c.spoken()), timeout=10)
        await c.caller.wait_agent_spoke_then_quiet(300)
        await c.caller.say("please stop asking me surveys")
        await c.result()
        assert s2.recorded[0]["opt_out"] is True
        assert c.events.of("ended")[0]["data"]["survey"] == "opted_out"
    finally:
        await c.close()


def test_parse_spoken():
    assert parse_spoken("five").score == 5
    assert parse_spoken("I'd give it a 3").score == 3
    assert parse_spoken("٤").score == 4
    assert parse_spoken("خمسة").score == 5
    assert parse_spoken("أربعة من خمسة").declined  # two numbers: not asked twice, counted as declined
    assert parse_spoken("ثلاثة").score == 3
    assert parse_spoken("وخمسة").score == 5
    assert parse_spoken("no thanks").declined
    assert parse_spoken("لا").declined
    assert parse_spoken("stop").opt_out and parse_spoken("توقف").opt_out
    assert parse_spoken("seven").declined and parse_spoken("10").declined
