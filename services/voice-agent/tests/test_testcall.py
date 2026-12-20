"""Test calls from the console (build plan P2-04): typed caller, simulated speech, the agent's definition as the
console sends it (a draft), dry-run tools unless marked safe for tests, a debug trace of every step, nothing sent
to the phone system or the event bus."""

from __future__ import annotations

from typing import Any

import pytest

from voice_agent.agents import AgentCatalog, Profile, ToolSpec
from voice_agent.brain import Reply, ScriptedBrain, ToolCall
from voice_agent.testcall import TestCallError, TestCalls
from voice_agent.tools import ToolRunner

from .harness import TENANT

OTHER = "0f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e50"


class RecordingRunner(ToolRunner):
    def __init__(self) -> None:
        super().__init__()
        self.runs: list[tuple[str, bool]] = []

    async def run(self, spec: ToolSpec, arguments: dict[str, Any], *, tenant_id: str, call_id: str,
                  grant: str | None = None, tool_call_id: str = "", dry_run: bool = False) -> Any:
        self.runs.append((spec.name, dry_run))
        return {"ok": True, "dry_run": dry_run, "status": "shipped"}


def definition(**kw: Any) -> dict[str, Any]:
    d: dict[str, Any] = {
        "name": "Order help (draft)", "profile": "cascade_cloud", "instructions": "Help with orders and refunds.",
        "languages": ["en"], "default_language": "en", "greeting": {"en": "Hello, this is a test of order help."},
        "handoff": {"queue": "support"},
        "tools": [
            {"name": "lookup_order", "description": "Look up an order", "safe_for_tests": True,
             "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}}},
            {"name": "issue_refund", "description": "Refund an order",
             "parameters": {"type": "object", "properties": {"amount": {"type": "number"}}},
             "executor": {"type": "integration", "tool": "issue_refund"}},
        ],
    }
    d.update(kw)
    return d


def refund_policy(call: ToolCall, ctx: dict) -> dict:
    if call.arguments.get("amount", 0) > 100:
        return {"decision": "allow"} if ctx.get("approvals") else {
            "decision": "needs_approval", "approver_roles": ["supervisor"], "reasons": ["Refunds over 100 need a supervisor"]}
    return {"decision": "allow"}


def brain() -> ScriptedBrain:
    return ScriptedBrain(
        [(r"order", Reply("Let me look.", [ToolCall("o1", "lookup_order", {"order_id": "A-1"})])),
         (r"refund", Reply("", [ToolCall("r1", "issue_refund", {"amount": 250})]))],
        after_tool=lambda msgs: Reply("Your order has shipped." if "shipped" in msgs[-1]["content"] else "Done."),
        policy={"issue_refund": refund_policy}, default="Okay.")


def calls(**kw: Any) -> tuple[TestCalls, RecordingRunner]:
    catalog = AgentCatalog(profiles={"cascade_cloud": Profile(name="cascade_cloud", mode="speech_to_speech", s2s="x")},
                           tenants={})
    runner = RecordingRunner()
    return TestCalls(catalog, brain(), runner, speed=6.0, **kw), runner


async def test_a_typed_test_call_runs_the_draft_with_dry_run_tools_and_a_full_trace():
    tc, runner = calls()
    try:
        out = await tc.start(TENANT, by="user:admin-1", agent_id="order-help", definition=definition())
        cid = out["test_call_id"]
        assert out["agent"] == {"id": "order-help", "name": "Order help (draft)", "version": "draft"}
        assert out["transcript"][0]["role"] == "agent" and "test of order help" in out["transcript"][0]["text"]
        assert out["simulated"] == ["phone line", "speech recognition", "speech"]

        # A tool marked safe for tests runs for real; every step is in the trace with its decision.
        turn = await tc.say(TENANT, cid, "where is my order")
        heard = [t["text"] for t in turn["transcript"] if t["role"] == "caller"]
        replies = [t["text"] for t in turn["transcript"] if t["role"] == "agent"]
        assert heard == ["where is my order"] and "Your order has shipped." in " ".join(replies), turn["transcript"]
        kinds = [(s["kind"], s["tool"]) for s in turn["trace"]]
        assert kinds == [("proposed", "lookup_order"), ("checked", "lookup_order"), ("ran", "lookup_order")], kinds
        ran = turn["trace"][-1]
        assert ran["dry_run"] is False and ran["arguments"] == {"order_id": "A-1"} and ran["result"]["status"] == "shipped"
        lat = turn["latency"][0]
        assert {"stt_final_ms", "model_first_text_ms", "tts_ms", "eot_to_first_audio_ms"} <= set(lat)
        assert turn["turn_ms"] > 0 and not turn["timed_out"]

        # A write action needs approval: the tester approves in the debug view; it runs as a dry run.
        turn = await tc.say(TENANT, cid, "I want a refund")
        assert turn["pending_approvals"] and turn["pending_approvals"][0]["tool"] == "issue_refund", turn
        aid = turn["pending_approvals"][0]["approval_id"]
        turn = await tc.approve(TENANT, cid, aid, True, by="user:admin-1")
        steps = [(s["kind"], s.get("decision")) for s in turn["trace"]]
        assert ("checked", "allow") in steps and ("ran", None) in steps, steps
        assert next(s for s in turn["trace"] if s["kind"] == "ran")["dry_run"] is True
        assert runner.runs == [("lookup_order", False), ("issue_refund", True)]
        types = [e["type"] for e in turn["events"]]
        assert "approval_decided" in types and "tool_called" in types, types

        # Asking for a person: the transfer is recorded, never sent to the phone system.
        turn = await tc.say(TENANT, cid, "I want to talk to a human")
        end = await tc.end(TENANT, cid)
        assert end["state"] == "ended" and end["result"]["outcome"] == "handoff"
        assert end["call_control"] and end["call_control"][-1]["target"] == {"type": "queue", "value": "support"}
        with pytest.raises(TestCallError) as e:
            await tc.say(TENANT, cid, "hello?")
        assert e.value.code == "ended"
    finally:
        await tc.close()


async def test_limits_and_isolation():
    tc, _ = calls(max_per_tenant=1)
    try:
        out = await tc.start(TENANT, by="u", agent_id="order-help", definition=definition())
        with pytest.raises(TestCallError) as e:
            await tc.start(TENANT, by="u", agent_id="order-help", definition=definition())
        assert (e.value.code, e.value.status) == ("too_many_test_calls", 429)
        with pytest.raises(TestCallError) as e:
            tc.get(OTHER, out["test_call_id"])
        assert e.value.status == 404, "another company cannot see the test call"
        with pytest.raises(TestCallError) as e:
            await tc.start(OTHER, by="u", agent_id="nope")
        assert (e.value.code, e.value.status) == ("unknown_agent", 404)
        with pytest.raises(TestCallError) as e:
            await tc.start(OTHER, by="u", agent_id="bad", definition=definition(profile="no_such_profile"))
        assert (e.value.code, e.value.status) == ("invalid_definition", 422)
        with pytest.raises(TestCallError) as e:
            await tc.say(TENANT, out["test_call_id"], "   ")
        assert e.value.code == "invalid"
    finally:
        await tc.close()


async def test_plain_http_tools_are_not_called_in_a_test_call():
    spec = ToolSpec("notify", "Tell the shop", {"type": "object"}, executor={"type": "http", "url": "http://192.0.2.1/x"})
    r = await ToolRunner().run(spec, {}, tenant_id=TENANT, call_id="test:1", dry_run=True)
    assert r == {"test_call": True, "not_run": "notify calls an outside address; a test call does not run it"}
    mock = ToolSpec("lookup", "Look up", {"type": "object"}, executor={"type": "mock", "result": {"ok": 1}})
    assert await ToolRunner().run(mock, {}, tenant_id=TENANT, call_id="test:1", dry_run=True) == {"ok": 1}
