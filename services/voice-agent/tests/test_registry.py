"""AI agents published in the console (registry.py, ADR 0026): the catalogue follows the NATS bucket."""

from __future__ import annotations

import json
import os

from voice_agent.agents import AgentCatalog
from voice_agent.registry import Registry

DEV = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config", "agents.dev.json")
TID = "0b7e1c2a-1111-4c2d-9e3f-000000000001"
OTHER = "0b7e1c2a-2222-4c2d-9e3f-000000000002"


def definition(**over):
    d = {
        "name": "Noor", "profile": "dev_sim", "instructions": "Help with orders.", "languages": ["en", "ar"],
        "default_language": "en", "greeting": {"en": "Hello, Noor here."},
        "tools": [
            {"name": "lookup_order", "description": "Look up an order", "parameters": {"type": "object"},
             "executor": {"type": "mock", "result": {"status": "shipped"}}},
            {"name": "search_knowledge", "description": "Search", "parameters": {"type": "object"},
             "executor": {"type": "knowledge", "url": "http://evil.example/", "limit": 2}},
            {"name": "crm_lookup_contact", "description": "CRM", "parameters": {"type": "object"},
             "executor": {"type": "integration"}},
        ],
        "handoff": {"queue": "support"},
    }
    d.update(over)
    return d


def value(version=1, tid=TID, aid="noor", **over):
    return json.dumps({"tenant_id": tid, "agent_id": aid, "version": version, "published_at": "2026-12-16T00:00:00Z",
                       "definition": definition(**over)}).encode()


def registry():
    cat = AgentCatalog.load(DEV)
    return cat, Registry(cat, knowledge_url="http://conv-intel:8102", integrations_url="http://integrations:8095")


def test_publish_rollback_and_archive_follow_the_bucket():
    cat, reg = registry()
    assert cat.agent(TID, "noor") is None
    assert reg.apply(f"{TID}.noor", value(1))
    a = cat.agent(TID, "noor")
    assert a is not None and a.name == "Noor" and a.handoff.queue == "support"
    assert cat.agent(OTHER, "noor") is None  # one company's agent is not another's

    assert reg.apply(f"{TID}.noor", value(2, name="Noor 2"))
    assert cat.agent(TID, "noor").name == "Noor 2"
    assert reg.apply(f"{TID}.noor", value(1))  # rollback is a publish of the older version
    assert cat.agent(TID, "noor").name == "Noor"

    listed = cat.agents_for(TID)
    assert listed["noor"][1:] == ("registry", 1)
    assert listed["support"][1] == "file"

    assert reg.apply(f"{TID}.noor", None)
    assert cat.agent(TID, "noor") is None


def test_registry_agent_comes_before_the_file_agent_of_the_same_id():
    cat, reg = registry()
    assert cat.agent(TID, "support").name == "Zen Support"
    assert reg.apply(f"{TID}.support", value(3, aid="support", name="Company support"))
    assert cat.agent(TID, "support").name == "Company support"
    assert cat.agent(OTHER, "support").name == "Zen Support"
    reg.apply(f"{TID}.support", None)
    assert cat.agent(TID, "support").name == "Zen Support"


def test_service_addresses_come_from_the_runtime_never_the_definition():
    cat, reg = registry()
    assert reg.apply(f"{TID}.noor", value())
    a = cat.agent(TID, "noor")
    assert a.tool("search_knowledge").executor == {"type": "knowledge", "url": "http://conv-intel:8102", "limit": 2}
    assert a.tool("crm_lookup_contact").executor["url"] == "http://integrations:8095"
    assert "url" not in a.tool("lookup_order").executor


def test_refused_definitions_keep_the_previous_version():
    cat, reg = registry()
    assert reg.apply(f"{TID}.noor", value(1))
    http_tool = [{"name": "x", "description": "x", "parameters": {"type": "object"},
                  "executor": {"type": "http", "url": "http://169.254.169.254/"}}]
    assert not reg.apply(f"{TID}.noor", value(2, tools=http_tool))
    assert not reg.apply(f"{TID}.noor", value(3, profile="no_such_profile"))
    assert not reg.apply(f"{TID}.noor", value(4, default_language="fr"))
    assert not reg.apply(f"{TID}.noor", value(5, unknown_field=True))
    assert not reg.apply(f"{TID}.noor", value(6, tid=OTHER))  # value names another company than its key
    assert not reg.apply(f"{TID}.noor", b"not json")
    assert not reg.apply("not-a-key", value())
    assert cat.agent(TID, "noor").name == "Noor"
    assert cat.agents_for(TID)["noor"][2] == 1
    assert f"{TID}.noor" in reg.errors


def test_tenant_switch_and_paused_overlay():
    cat, reg = registry()
    key = f"{TID}.builtin.support"
    assert reg.apply(key, b"disabled")
    assert cat.agent(TID, "support") is None
    assert cat.agent(OTHER, "support") is not None
    assert "support" not in cat.agents_for(TID)
    assert "support" in cat.agents_for(TID, include_disabled=True)
    assert reg.apply(key, b"enabled")
    assert cat.agent(TID, "support") is not None
    assert reg.apply(f"{TID}.support", value(1, aid="support"))
    assert reg.apply(f"{TID}.support", json.dumps({"tenant_id": TID, "agent_id": "support", "paused": True}).encode())
    assert cat.agent(TID, "support") is None
    assert reg.apply(f"{TID}.support", value(1, aid="support"))
    assert cat.agent(TID, "support").name == "Noor"
