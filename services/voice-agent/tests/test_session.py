"""Simulated AI calls end to end: caller audio -> VAD/STT -> model -> TTS -> paced playback -> caller."""

from __future__ import annotations

import asyncio
import json

import pytest

from tests.harness import REFUND_TOOL, make_agent, make_call
from voice_agent import session as session_mod
from voice_agent.agents import Handoff, ToolSpec
from voice_agent.brain import BrainEvent, BrainUnavailable, Reply, ScriptedBrain, ToolCall
from voice_agent.events import RecordingCallControl
from voice_agent.providers.sim import ToneSynthesizer

pytestmark = pytest.mark.asyncio

LONG = ("Your order left our warehouse this morning and is on its way to you now, "
        "and the courier will call you about an hour before delivery so that you can be at home to receive it.")


def end_call(outcome: str = "resolved") -> ToolCall:
    return ToolCall("", "end_call", {"outcome": outcome})


async def greeted(c) -> None:
    c.start()
    await c.caller.wait_agent_spoke_then_quiet(300)


async def test_question_answer_and_end_call():
    brain = ScriptedBrain([(r"order", Reply("Your order 12345 ships on 2026-12-05. Anything else?")),
                           (r"no|bye", Reply("Goodbye!", [end_call()]))])
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("where is my order")
        await c.caller.wait_agent_spoke_then_quiet(300)
        assert "Your order one two three four five ships on December fifth, twenty twenty-six." in c.spoken()
        await c.caller.say("no thanks bye")
        r = await c.result()
        assert (r.outcome, r.flow_outcome) == ("contained", "resolved")
        assert c.calls.commands[-1]["target"] == {"type": "hangup"}
        ended = c.events.of("ended")[0]
        assert ended["_subject"].endswith(".voice.ended")
        d = ended["data"]
        assert d["outcome"] == "contained" and d["turns"] == 2 and d["channel"] == "voice"
        # each caller turn logs its stage timings: end of speech -> final text -> model text -> first reply audio
        lat = d["latency_ms"]
        assert [x["turn"] for x in lat] == [1, 2]
        assert all(isinstance(x["eot_to_first_audio_ms"], int) and x["eot_to_first_audio_ms"] >= 0 for x in lat)
        assert all(x["endpoint_ms"] >= 300 for x in lat)  # trailing silence that ended each turn
        assert [e["data"]["turn"] for e in c.events.of("turn_latency")] == [1, 2]
        assert ended["correlationid"] == "call-1"
        roles = [e["data"]["role"] for e in c.events.of("utterance")]
        assert roles == ["agent", "caller", "agent", "caller", "agent"]
        # the model saw the conversation in order, with the end_call tool result
        assert brain.requests[1]["messages"][-1] == {"role": "user", "content": "no thanks bye"}
        assert c.line.transport.closed == ("ended", "resolved")
    finally:
        await c.close()


async def test_disclosure_cannot_be_interrupted():
    agent = make_agent(disclosure={"en": "You are speaking with an AI assistant and this call may be recorded."})
    c = make_call(agent=agent)
    try:
        c.start()
        await c.caller.wait_until(lambda: c.caller.agent_audio_ms() > 200)
        await c.caller.say("hello hello", ms=600)
        await c.caller.wait_agent_spoke_then_quiet(400)
        assert c.spoken()[0].startswith("You are speaking with an AI assistant")
        assert c.session.barge_ins == 0 and c.line.transport.clears == []
        assert c.brain.requests == [], "words said over a must-hear sentence are not a turn"
        # the full disclosure was played: its audio length matches the synthesised length
        assert c.caller.agent_audio_ms() >= 40 * len(c.spoken()[0]) * 0.9
    finally:
        await c.close()


async def test_barge_in_stops_agent_within_200ms_and_trims_history():
    brain = ScriptedBrain([(r"order", Reply(LONG)), (r"wait|actually", Reply("Sure, go ahead."))])
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("where is my order")
        await c.caller.wait_until(lambda: c.caller.agent_audio_ms(since=c.caller.speech_starts[-1]) > 1500)
        onset = await c.caller.say("wait actually I need to change the address", wait=False)
        await c.caller.wait_until(lambda: c.session.barge_ins == 1)
        await c.caller.wait_agent_spoke_then_quiet(300)
        after = sum(20 for r in c.caller.received if r.loud and onset <= r.t_ms < onset + 600)
        assert after <= 200, f"agent kept talking {after} ms after the caller started"
        assert c.line.transport.clears, "playback buffer was not cleared"
        interrupted = [m for m in c.session.history if m["role"] == "assistant" and m["content"].endswith("…")]
        assert interrupted and len(interrupted[0]["content"]) < len(LONG)
        assert any(e["data"].get("interrupted") for e in c.events.of("utterance"))
        assert brain.requests[-1]["messages"][-1]["content"].startswith("wait actually")
    finally:
        await c.close()


async def test_backchannel_does_not_interrupt():
    brain = ScriptedBrain([(r"order", Reply(LONG))])
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("where is my order")
        await c.caller.wait_until(lambda: c.caller.agent_audio_ms(since=c.caller.speech_starts[-1]) > 1500)
        await c.caller.say("uh-huh", ms=300)
        await c.caller.wait_agent_spoke_then_quiet(500)
        assert c.session.barge_ins == 0
        assert len(brain.requests) == 1, "the backchannel must not start a new model turn"
        assert c.session.history[-1] == {"role": "assistant", "content": LONG}
    finally:
        await c.close()


def refund_policy(call: ToolCall, ctx: dict) -> dict:
    if not ctx.get("facts", {}).get("identity", {}).get("verified"):
        return {"decision": "deny", "reasons": ["Refunds need a verified caller identity"]}
    if call.arguments.get("amount", 0) > 100:
        return {"decision": "allow"} if ctx.get("approvals") else {"decision": "needs_approval",
                                                                   "approver_roles": ["supervisor"]}
    return {"decision": "allow"} if ctx.get("caller_confirmed") else {"decision": "needs_confirmation"}


def refund_brain(amount: float) -> ScriptedBrain:
    return ScriptedBrain(
        [(r"refund", Reply("", [ToolCall("t1", "issue_refund", {"amount": amount, "currency": "AED"})]))],
        after_tool=lambda msgs: Reply("Done." if '"ok": true' in msgs[-1]["content"] else "I could not do that."),
        policy={"issue_refund": refund_policy})


async def test_refund_needs_caller_confirmation_by_keypad():
    c = make_call(agent=make_agent(tools=[REFUND_TOOL]), brain=refund_brain(50),
                  facts={"identity": {"verified": True}})
    try:
        await greeted(c)
        await c.caller.say("I want a refund please")
        await c.caller.wait_until(lambda: any("Press one" in s for s in c.spoken()))
        c.caller.press("1")
        await c.caller.wait_until(lambda: "Done." in c.spoken())
        _, ctx, decision = c.brain.authorizations[-1]
        assert ctx["caller_confirmed"] is True and decision["decision"] == "allow"
        assert any("refund_id" in m.get("content", "") for m in c.session.history if m["role"] == "tool")
        assert any(s.startswith("I'll refund fifty dirhams. Press one or say yes") for s in c.spoken())
    finally:
        await c.close()


async def test_refund_declined_by_voice_is_not_executed():
    c = make_call(agent=make_agent(tools=[REFUND_TOOL]), brain=refund_brain(50),
                  facts={"identity": {"verified": True}})
    try:
        await greeted(c)
        await c.caller.say("I want a refund please")
        await c.caller.wait_until(lambda: any("Press one" in s for s in c.spoken()))
        await c.caller.wait_agent_spoke_then_quiet(200)
        await c.caller.say("no", ms=400)
        await c.caller.wait_until(lambda: "I could not do that." in c.spoken())
        tool_msgs = [m for m in c.session.history if m["role"] == "tool"]
        assert "caller_declined" in tool_msgs[-1]["content"]
        assert c.session.tools_called == 0
    finally:
        await c.close()


async def test_refund_over_limit_needs_supervisor_approval():
    c = make_call(agent=make_agent(tools=[REFUND_TOOL]), brain=refund_brain(250),
                  facts={"identity": {"verified": True}})
    try:
        await greeted(c)
        await c.caller.say("I want a refund please")
        await c.caller.wait_until(lambda: c.events.of("approval_requested"))
        req = c.events.of("approval_requested")[0]["data"]
        assert req["tool"] == "issue_refund" and req["approver_roles"] == ["supervisor"]
        assert c.session.snapshot()["pending_approvals"][0]["approval_id"] == "t1"
        assert c.session.approve("t1", True, by="user:sup-1", role="supervisor") == {"ok": True}
        await c.caller.wait_until(lambda: "Done." in c.spoken())
        _, ctx, decision = c.brain.authorizations[-1]
        assert ctx["approvals"] == [{"role": "supervisor", "by": "user:sup-1"}] and decision["decision"] == "allow"
        d = c.events.of("approval_decided")[0]["data"]
        assert d["approved"] is True and d["by"] == "user:sup-1" and d["tool"] == "issue_refund" and d["waited_ms"] >= 0
        assert req["requested_at"] and req["timeout_s"] == session_mod.APPROVAL_TIMEOUT_S
        assert c.session.snapshot()["pending_approvals"] == []
    finally:
        await c.close()


async def test_refund_denied_by_supervisor_is_not_run():
    c = make_call(agent=make_agent(tools=[REFUND_TOOL]), brain=refund_brain(250),
                  facts={"identity": {"verified": True}})
    try:
        await greeted(c)
        await c.caller.say("I want a refund please")
        await c.caller.wait_until(lambda: c.events.of("approval_requested"))
        assert c.session.approve("t1", False, by="user:sup-1", role="supervisor") == {"ok": True}
        await c.caller.wait_until(lambda: "I could not do that." in c.spoken())
        assert c.events.of("approval_decided")[0]["data"]["approved"] is False
        assert c.session.tools_called == 0
        assert c.session.approve("t1", True, by="user:sup-1", role="supervisor")["code"] == "unknown_approval"
    finally:
        await c.close()


async def test_unanswered_approval_hands_the_caller_to_a_person(monkeypatch):
    monkeypatch.setattr(session_mod, "APPROVAL_TIMEOUT_S", 2.0)
    c = make_call(agent=make_agent(tools=[REFUND_TOOL]), brain=refund_brain(250),
                  facts={"identity": {"verified": True}})
    try:
        await greeted(c)
        await c.caller.say("I want a refund please")
        r = await c.result()
        assert (r.outcome, r.handoff_reason) == ("handoff", "policy")
        assert c.events.of("approval_expired")[0]["data"]["tool"] == "issue_refund"
        assert not c.events.of("approval_decided") and c.session.tools_called == 0
        assert c.calls.commands[-1]["target"] == {"type": "queue", "value": "support"}
        assert "No supervisor approved issue_refund in time" in c.events.of("handoff_requested")[0]["data"]["brief"] \
            or "issue_refund" in json.dumps(c.events.of("handoff_requested")[0]["data"])
        # P2-06: the brief says what the AI tried and how it ended, who handed over, and when.
        brief = c.events.of("handoff_requested")[0]["data"]
        assert brief["actions"] == [{"tool": "issue_refund", "label": brief["actions"][0]["label"], "outcome": "not approved"}]
        assert brief["identity"] == {"verified": True} and brief["agent"]["id"] == c.session.agent.id
        assert brief["handed_over_at"] and brief["turns"] >= 1
    finally:
        await c.close()


async def test_denied_tool_is_reported_and_not_run():
    c = make_call(agent=make_agent(tools=[REFUND_TOOL]), brain=refund_brain(50))  # caller not verified
    try:
        await greeted(c)
        await c.caller.say("I want a refund please")
        await c.caller.wait_until(lambda: "I could not do that." in c.spoken())
        assert c.events.of("tool_denied")[0]["data"]["reasons"] == ["Refunds need a verified caller identity"]
        assert c.session.tools_called == 0
    finally:
        await c.close()


async def test_trusted_tool_result_sets_facts_and_slow_tool_gets_holding_phrase():
    verify = ToolSpec(name="verify_identity", description="verify", parameters={"type": "object"},
                      executor={"type": "mock", "delay_ms": 1200, "result": {"verified": True}},
                      facts={"identity.verified": "verified"})
    brain = ScriptedBrain([(r"account", Reply("Let me check.", [ToolCall("v1", "verify_identity",
                                                                             {"account_number": "123456"})]))],
                          after_tool=lambda msgs: Reply("You're verified."))
    c = make_call(agent=make_agent(tools=[verify], hold_after_ms=400), brain=brain)
    try:
        await greeted(c)
        await c.caller.say("my account is one two three")
        await c.caller.wait_until(lambda: "You're verified." in c.spoken())
        assert any(s in c.spoken() for s in ("One moment while I check that.", "Just a second, please."))
        assert c.session.facts == {"identity": {"verified": True}}
        assert brain.requests[-1]["context"]["facts"] == {"identity": {"verified": True}}
        await c.caller.wait_until(lambda: c.events.of("tool_called"))
        tc = c.events.of("tool_called")[0]["data"]
        assert tc["tool"] == "verify_identity" and tc["ms"] >= 1200 and "result" not in tc and "arguments" not in tc
    finally:
        await c.close()


async def test_arabic_caller_asks_for_human_gets_brief_and_skill_routing():
    c = make_call(language="ar")
    try:
        await greeted(c)
        assert c.spoken()[0] == "مرحباً، كيف أساعدك؟"
        await c.caller.say("أبغى أكلم موظف لو سمحت", lang="ar")
        r = await c.result()
        assert (r.outcome, r.handoff_reason, r.handoff_queue) == ("handoff", "caller_request", "support")
        cmd = c.calls.commands[-1]
        assert cmd["target"] == {"type": "queue", "value": "support"}
        assert cmd["enqueue"]["required_skills"] == ["lang_ar"] and cmd["enqueue"]["language"] == "ar"
        assert cmd["enqueue"]["priority"] == 5
        brief = c.events.of("handoff_requested")[0]["data"]
        assert brief["brief"].startswith("Arabic-speaking caller") and brief["language"] == "ar"
        assert brief["identity"] == {"verified": False} and brief["reason"] == "caller_request"
        assert "سأحولك" in c.spoken()[-1]
    finally:
        await c.close()


async def test_language_switch_mid_call_changes_voice_and_number_reading():
    brain = ScriptedBrain([(r"رصيد", Reply("رصيدك 250 درهم.")), (r".", Reply("Hello."))])
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("كم رصيدي", lang="ar")
        await c.caller.wait_until(lambda: any(s.lang == "ar" for s in c.tts.spoken))
        await c.caller.wait_agent_spoke_then_quiet(300)
        line = [s for s in c.tts.spoken if s.lang == "ar"][-1]
        assert line.text == "رصيدك مائتان وخمسون درهماً."
        assert c.session.languages_used == ["en", "ar"]
        assert "Arabic" in brain.requests[-1]["system"]
        assert c.stt.streams[0].languages[0] == "ar"
    finally:
        await c.close()


async def test_model_outage_hands_to_human_never_silence():
    brain = ScriptedBrain(fail=BrainUnavailable("all providers failed", code="providers_unavailable", status=503,
                                                fallback={"action": "human_queue", "target": "support"}))
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("hello is anyone there")
        r = await c.result()
        assert (r.outcome, r.handoff_reason) == ("handoff", "error")
        assert c.spoken()[-1].startswith("I'll connect you with a colleague")
        assert c.calls.commands[-1]["target"]["type"] == "queue"
    finally:
        await c.close()


async def test_model_outage_with_dtmf_menu_fallback():
    brain = ScriptedBrain(fail=BrainUnavailable("limit", code="budget_exceeded", status=429,
                                                fallback={"action": "dtmf_menu", "target": "main"}))
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("hello")
        r = await c.result()
        assert (r.outcome, r.flow_outcome, r.outputs) == ("error", "dtmf_menu", {"menu": "main"})
    finally:
        await c.close()


async def test_stt_failure_hands_to_human():
    c = make_call(stt_fail_after_ms=1500)
    try:
        c.start()
        r = await c.result()
        assert (r.outcome, r.handoff_reason) == ("handoff", "error")
        assert c.events.of("provider_failed")[0]["data"]["component"] == "stt"
    finally:
        await c.close()


async def test_tts_failure_hands_to_human_without_speaking():
    c = make_call(tts=ToneSynthesizer(fail=True))
    try:
        c.start()
        r = await c.result()
        assert (r.outcome, r.handoff_reason) == ("handoff", "error")
        assert c.calls.commands[-1]["target"]["type"] == "queue"
    finally:
        await c.close()


async def test_handoff_transfer_failure_uses_fallback_target():
    agent = make_agent(handoff=Handoff(queue="support", fallback={"type": "voicemail", "value": "1000"}))
    calls = RecordingCallControl()
    orig = calls.transfer

    async def flaky(tenant_id, call_id, target, **kw):
        if target["type"] == "queue":
            calls.commands.append({"target": target, "failed": True})
            from voice_agent.events import CallControlError
            raise CallControlError("queue_full", "full")
        return await orig(tenant_id, call_id, target, **kw)

    calls.transfer = flaky  # type: ignore[method-assign]
    c = make_call(agent=agent, calls=calls)
    try:
        await greeted(c)
        await c.caller.say("let me talk to a real person")
        r = await c.result()
        assert r.outcome == "handoff"
        assert calls.commands[-1]["target"] == {"type": "voicemail", "value": "1000"}
    finally:
        await c.close()


async def test_supervisor_whisper_then_takeover():
    brain = ScriptedBrain([(r".", Reply("Let me see."))])
    c = make_call(brain=brain)
    try:
        await greeted(c)
        assert c.session.whisper("Offer the caller a 10% voucher.", by="user:sup-1") == {"ok": True}
        await c.caller.say("my parcel is late")
        await c.caller.wait_agent_spoke_then_quiet(300)
        assert "Supervisor guidance (not heard by the caller; follow it): Offer the caller a 10% voucher." in \
            brain.requests[-1]["system"]
        reply = await c.session.takeover("1001", by="user:sup-1")
        assert reply == {"ok": True}
        r = await c.result()
        assert (r.outcome, r.handoff_reason) == ("handoff", "supervisor")
        assert c.calls.commands[-1]["target"] == {"type": "extension", "value": "1001"}
        assert c.events.of("taken_over")[0]["data"]["by"] == "user:sup-1"
        assert (await c.session.takeover("1002", by="x"))["ok"] is False
    finally:
        await c.close()


async def test_caller_hangup_is_abandoned():
    c = make_call()
    try:
        await greeted(c)
        c.caller.hangup()
        r = await c.result()
        assert (r.outcome, r.flow_outcome) == ("abandoned", "hangup")
        assert c.events.of("ended")[0]["data"]["outcome"] == "abandoned"
    finally:
        await c.close()


async def test_hangup_while_the_greeting_is_paused_still_ends_the_session():
    # Outbound campaign calls: the customer says "hello" over the greeting (the speaker pauses for a possible
    # barge-in) and hangs up; no more audio arrives, so the pause never resolves. The session must still end and
    # report voice.ended (with the disclosure flag), not wait on the opening forever (ZCC phase4b).
    c = make_call(agent=make_agent(disclosure={"en": "This call is with an automated assistant."},
                                   greeting={"en": "Hello, this is Zen Support calling about your order. " * 3}))
    try:
        c.start()
        for _ in range(500):
            if c.session.state == "listening" and c.session.speaker.active and c.session.speaker.interruptible:
                break
            await asyncio.sleep(0.01)
        assert c.session.speaker.pause()
        c.caller.hangup()
        r = await c.result(timeout=5)
        assert (r.outcome, r.flow_outcome) == ("abandoned", "hangup")
        assert c.events.of("ended")[0]["data"]["disclosed"] is True
    finally:
        await c.close()

async def test_emergency_words_leave_the_ai_at_once():
    c = make_call()
    try:
        await greeted(c)
        await c.caller.say("please call an ambulance my father fell")
        r = await c.result()
        assert (r.flow_outcome, r.outcome) == ("emergency", "handoff")
        assert c.calls.commands[-1]["target"] == {"type": "extension", "value": "999"}
        assert len(c.brain.requests) == 0
    finally:
        await c.close()


async def test_pci_pause_withholds_audio_from_speech_recognition():
    c = make_call()
    try:
        await greeted(c)
        c.caller.pause("pci")
        await asyncio.sleep(0.05)
        before = c.stt.streams[0].frames
        await c.caller.say("4111 1111 1111 1111", ms=800)
        assert c.stt.streams[0].frames == before
        c.caller.resume()
        await c.caller.wait_until(lambda: c.stt.streams[0].frames > before + 5)
        assert len(c.brain.requests) == 0
    finally:
        await c.close()


async def test_keypad_digits_and_collect_dtmf_tool():
    brain = ScriptedBrain(
        [(r"account", Reply("Please type your account number.", [ToolCall("d1", "collect_dtmf",
                                                                           {"max_digits": 6, "purpose": "account_number"})]))],
        after_tool=lambda msgs: Reply("Thanks, got " + msgs[-1]["content"]))
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("I will type my account")
        await c.caller.wait_until(lambda: "Please type your account number." in c.spoken())
        c.caller.press("123456")
        await c.caller.wait_until(lambda: any(s.startswith("Thanks, got") for s in c.spoken()))
        assert '"digits": "123456"' in [m for m in c.session.history if m["role"] == "tool"][-1]["content"]
    finally:
        await c.close()


async def test_no_input_reprompts_then_ends():
    c = make_call(agent=make_agent(no_input_s=1.0, max_reprompts=1))
    try:
        c.start()
        r = await c.result(timeout=20)
        assert r.flow_outcome == "no_input" and r.outcome == "abandoned"
        assert "Are you still there?" in c.spoken()
    finally:
        await c.close()


async def test_turn_limit_hands_to_human():
    c = make_call(agent=make_agent(max_turns=1))
    try:
        await greeted(c)
        await c.caller.say("first question")
        await c.caller.wait_agent_spoke_then_quiet(300)
        await c.caller.say("second question")
        r = await c.result()
        assert (r.outcome, r.handoff_reason) == ("handoff", "other")
    finally:
        await c.close()


async def test_dual_brain_fast_route_speaks_first():
    class TwoRoutes(ScriptedBrain):
        async def respond(self, tenant_id, conversation_id, **kw):
            self.requests.append(kw)
            if kw["route"] == "voice-fast":
                text = "Sure, one moment."
            else:
                await asyncio.sleep(0.6)  # the deep route is slow to start talking
                text = "Your balance is 300 dirhams."
            yield BrainEvent("delta", text=text)
            yield BrainEvent("done", output_text=text)

    brain = TwoRoutes()
    c = make_call(brain=brain, mode="dual_brain")
    try:
        await greeted(c)
        await c.caller.say("what is my balance")
        await c.caller.wait_until(lambda: "Your balance is three hundred dirhams." in c.spoken())
        texts = c.spoken()
        assert texts.index("Sure, one moment.") < texts.index("Your balance is three hundred dirhams.")
        assert [r["route"] for r in brain.requests] == ["default", "voice-fast"]
        await c.caller.wait_agent_spoke_then_quiet(300)
        assert c.session.history[-1] == {"role": "assistant",
                                         "content": "Sure, one moment. Your balance is 300 dirhams."}
    finally:
        await c.close()


async def test_speech_to_speech_mode_with_barge_in_and_handoff():
    def responder(text: str, lang: str):
        return LONG if "order" in text else "Okay."

    c = make_call(mode="speech_to_speech", s2s_responder=responder)
    try:
        c.start()
        await asyncio.sleep(0.2)
        await c.caller.say("where is my order")
        await c.caller.wait_until(lambda: c.caller.agent_audio_ms(since=c.caller.speech_starts[-1]) > 1000)
        await c.caller.say("stop I want to speak to an agent")
        r = await c.result()
        assert c.session.barge_ins == 1
        assert (r.outcome, r.handoff_reason) == ("handoff", "caller_request")
        assert [e["data"]["role"] for e in c.events.of("utterance")][:2] == ["caller", "agent"]
    finally:
        await c.close()


async def test_model_stuck_calling_tools_is_handed_over_and_empty_reply_is_not_silence():
    brain = ScriptedBrain([(r"loop", Reply("", [ToolCall("", "lookup_order", {"order_id": "A-1"})])),
                           (r"empty", Reply(""))],
                          after_tool=lambda msgs: Reply("", [ToolCall("", "lookup_order", {"order_id": "A-1"})]))
    lookup = ToolSpec(name="lookup_order", description="d", parameters={"type": "object"})
    c = make_call(brain=brain, agent=make_agent(tools=[lookup], max_tool_rounds=2))
    try:
        await greeted(c)
        await c.caller.say("empty")
        await c.caller.wait_until(lambda: "Sorry, could you say that again?" in c.spoken())
        await c.caller.wait_agent_spoke_then_quiet(300)
        await c.caller.say("loop forever")
        r = await c.result()
        assert (r.outcome, r.handoff_reason) == ("handoff", "low_confidence")
        assert c.session.tools_called == 3
    finally:
        await c.close()


async def test_arabic_reply_in_english_session_is_read_with_arabic_rules():
    brain = ScriptedBrain([(r"balance", Reply("رصيدك 1250 درهم. Anything else?"))])
    c = make_call(brain=brain)
    try:
        await greeted(c)
        await c.caller.say("what is my balance")
        await c.caller.wait_agent_spoke_then_quiet(300)
        said = {(s.lang, s.text) for s in c.tts.spoken}
        assert ("ar", "رصيدك ألف ومائتان وخمسون درهماً.") in said
        assert ("en", "Anything else?") in said
    finally:
        await c.close()


async def test_shutdown_drain_hands_the_caller_to_a_human():
    c = make_call()
    try:
        await greeted(c)
        await c.session.hand_over()
        r = await c.result()
        assert r.outcome == "handoff"
        assert c.calls.commands[-1]["target"]["type"] == "queue"
    finally:
        await c.close()


async def test_agent_topic_hands_over_without_a_model_answer():
    # P2-05: the agent's own "always a person" topics go to the gateway with each turn; a blocked topic
    # comes back empty and the agent hands over at once with reason "policy".
    from voice_agent.agents import Handoff
    brain = ScriptedBrain([(r".", Reply("Here is my legal opinion."))])
    agent = make_agent(handoff=Handoff(queue="support", topics=["lawsuit", "دعوى قضائية"]))
    c = make_call(agent=agent, brain=brain)
    try:
        await greeted(c)
        await c.caller.say("I want to file a lawsuit against the shop")
        r = await c.result()
        assert (r.outcome, r.handoff_reason, r.handoff_queue) == ("handoff", "policy", "support")
        assert brain.requests[-1]["deny_topics"] == ["lawsuit", "دعوى قضائية"]
        assert not any("legal opinion" in s for s in c.spoken())
        brief = c.events.of("handoff_requested")[0]["data"]
        assert brief["reason"] == "policy"
    finally:
        await c.close()
