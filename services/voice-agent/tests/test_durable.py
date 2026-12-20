"""Durable sessions (P2-07) and outbound campaign calls (P4-08) on simulated calls.

A runtime that dies mid-call leaves a checkpoint; another runtime (or the same one after a restart) claims it
once the dead runtime's heartbeat is stale and publishes the handover brief and voice.ended, exactly once.
"""

from __future__ import annotations

import asyncio

from tests.harness import make_agent, make_call
from voice_agent.agents import DEFAULT_DISCLOSURE, NodeOverrides, apply_overrides
from voice_agent.brain import Reply, ScriptedBrain, ToolCall
from voice_agent.durable import Durable, MemoryStore, lost_brief, session_key
from voice_agent.events import MemorySink


async def test_checkpoint_follows_the_conversation_and_is_dropped_at_the_end():
    store = MemoryStore()
    brain = ScriptedBrain([(r"order", Reply("It ships tomorrow. Anything else?"))])
    c = make_call(brain=brain)
    d = Durable(store, MemorySink(), lambda: [c.session], instance="A", beat_s=0.05)
    try:
        await d.start()
        c.start()
        await c.caller.wait_agent_spoke_then_quiet(300)
        await c.caller.say("where is my order")
        await c.caller.wait_agent_spoke_then_quiet(300)
        await d.save_all()
        key = session_key(c.session.info.tenant_id, "sess-1")
        cp, _ = store.data[key]
        assert cp["instance"] == "A" and cp["call_id"] == "call-1" and cp["agent_id"] == "support"
        assert cp["caller_lines"] == ["where is my order"]
        assert cp["target"]["type"] == "queue" and cp["queue"] == "support"
        await c.session.hand_over()
        await c.result()
        await d.forget(c.session.info.tenant_id, "sess-1")
        assert key not in store.data
    finally:
        await d.stop()
        await c.close()


async def test_a_dead_runtimes_session_is_handed_over_once():
    store = MemoryStore()
    c = make_call()
    a = Durable(store, MemorySink(), lambda: [c.session], instance="A", beat_s=0.05)
    sink_b, sink_c = MemorySink(), MemorySink()
    b = Durable(store, sink_b, lambda: [], instance="B", beat_s=0.05, stale_s=0.3)
    other = Durable(store, sink_c, lambda: [], instance="C", beat_s=0.05, stale_s=0.3)
    try:
        await a.start()
        c.start()
        await c.caller.wait_agent_spoke_then_quiet(300)
        await c.caller.say("I want to change my delivery address")
        await c.caller.wait_agent_spoke_then_quiet(300)
        await a.save_all()
        await b.start()
        await other.start()
        # A is alive: nothing to recover.
        await asyncio.sleep(0.5)
        assert b.recovered == other.recovered == 0
        # A dies (no clean stop: its loop just stops beating).
        a._task.cancel()
        await asyncio.sleep(0.8)
        assert b.recovered + other.recovered == 1, (b.recovered, other.recovered)
        sink = sink_b if b.recovered else sink_c
        hr = sink.of("handoff_requested")[0]["data"]
        assert hr["reason"] == "runtime_lost" and hr["call_id"] == "call-1" and hr["recovered"] is True
        assert "delivery address" in hr["summary"]
        ended = sink.of("ended")[0]
        assert ended["correlationid"] == "call-1"
        assert ended["data"]["outcome"] == "handoff" and ended["data"]["handoff_reason"] == "runtime_lost"
        assert ended["data"]["session_id"] == "sess-1"
        assert not [k for k in store.data if k.startswith("s.")]
    finally:
        for d in (b, other):
            await d.stop()
        await c.close()


async def test_a_restarted_runtime_hands_over_what_it_held_before():
    store = MemoryStore()
    c = make_call()
    old = Durable(store, MemorySink(), lambda: [c.session], instance="old", beat_s=0.05)
    try:
        await old.start()
        await old.save_all()
        old._task.cancel()  # killed
        sink = MemorySink()
        new = Durable(store, sink, lambda: [], instance="new", beat_s=0.05, stale_s=0.2)
        await new.start()
        await asyncio.sleep(0.5)
        assert new.recovered == 1 and len(sink.of("ended")) == 1
        await new.stop()
    finally:
        await c.close()


async def test_clean_stop_leaves_nothing_to_recover():
    store = MemoryStore()
    sink = MemorySink()
    a = Durable(store, MemorySink(), lambda: [], instance="A", beat_s=0.05)
    b = Durable(store, sink, lambda: [], instance="B", beat_s=0.05, stale_s=0.2)
    await a.start()
    await b.start()
    await a.stop()
    await asyncio.sleep(0.4)
    assert b.recovered == 0 and not sink.events
    assert "i.A" not in store.data
    await b.stop()


def test_lost_brief_without_words():
    b = lost_brief({"language": "ar", "agent_id": "support", "identity_verified": True})
    assert b["reason"] == "runtime_lost" and "verified" in b["brief"] and b["identity"] == {"verified": True}


def test_campaign_overrides():
    agent = make_agent(disclosure={})
    o = NodeOverrides(greeting={"en": "Hello, this is Northwind about your renewal."}, disclosure_required=True,
                      campaign_brief="Offer the renewal at the list price; never discount.")
    a = apply_overrides(agent, o)
    assert a.greeting == {"en": "Hello, this is Northwind about your renewal."}
    assert a.disclosure == DEFAULT_DISCLOSURE
    assert "Campaign brief: Offer the renewal" in a.instructions
    own = apply_overrides(make_agent(disclosure={"en": "I am an AI."}), o)
    assert own.disclosure == {"en": "I am an AI."}  # the agent's own disclosure is kept
    for bad in ({"greeting": "hi"}, {"disclosure_required": "yes"}, {"campaign_brief": "x" * 2001}):
        try:
            NodeOverrides(**bad)
        except TypeError:
            continue
        raise AssertionError(f"accepted {bad}")


async def test_outbound_campaign_call_discloses_and_reports_summary():
    agent = apply_overrides(make_agent(disclosure={}), NodeOverrides(
        greeting={"en": "Hello, this is Northwind about your renewal."}, disclosure_required=True))
    brain = ScriptedBrain([(r"yes", Reply("Great, I have noted that. Goodbye!", [
        ToolCall("", "end_call", {"outcome": "resolved", "summary": "Customer agreed to renew."})]))])
    c = make_call(agent=agent, brain=brain)
    c.session.info.inputs = {"direction": "outbound", "campaign": "Renewals", "plan": "Gold"}
    try:
        c.start()
        await c.caller.wait_agent_spoke_then_quiet(300)
        assert c.spoken()[0] == DEFAULT_DISCLOSURE["en"]
        await c.caller.say("yes please renew it")
        r = await c.result()
        assert r.outcome == "contained"
        system = brain.requests[0]["system"]
        assert "outbound campaign call" in system and "campaign list" in system and '"plan": "Gold"' in system
        d = c.events.of("ended")[0]["data"]
        assert d["disclosed"] is True and d["summary"]
    finally:
        await c.close()
