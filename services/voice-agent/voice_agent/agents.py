"""Agent and profile configuration.

AI agents are configured, not coded (plan: "persona, goal, knowledge scope, tools, guardrails and
handoff rules"). An IVR `ai_agent` node names an agent id and may override instructions,
language, turn and time limits and the allowed outcomes.

Execution profiles are the plan's five AI modes. A profile picks the pipeline (`mode`), the speech
providers and the ai-gateway route:

| profile           | mode             | typical providers                                     |
|-------------------|------------------|-------------------------------------------------------|
| cascade_cloud     | cascade          | streaming STT, Claude/GPT via gateway, cloud TTS      |
| cascade_local     | cascade          | Whisper STT, vLLM via gateway, local TTS (on site)    |
| edge_local        | cascade          | Whisper, Ollama 8B, Kokoro/Piper on one small GPU     |
| dual_brain        | dual_brain       | a fast route speaks first while a deep route reasons  |
| speech_to_speech  | speech_to_speech | a realtime speech model; tools still go via gateway   |

`local_only` profiles refuse any cloud speech provider when the service starts.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

MODES = ("cascade", "dual_brain", "speech_to_speech")
RESERVED_OUTCOMES = ("emergency", "handoff", "payment")


class ConfigError(ValueError):
    pass


@dataclass
class Profile:
    name: str
    mode: str = "cascade"
    stt: str = "sim"
    tts: str = "tone"
    s2s: str | None = None
    route: str = "voice-fast"
    fast_route: str = "voice-fast"
    fast_after_ms: int = 700
    summary_route: str = "default"
    local_only: bool = False


@dataclass
class ToolSpec:
    name: str
    description: str
    parameters: dict[str, Any]
    executor: dict[str, Any] = field(default_factory=lambda: {"type": "mock", "result": {"ok": True}})
    facts: dict[str, str] = field(default_factory=dict)  # fact path -> key in the tool's result
    confirm_prompt: dict[str, str] = field(default_factory=dict)
    slow_ok: bool = False  # don't play a holding phrase even when slow

    def wire(self) -> dict[str, Any]:
        return {"name": self.name, "description": self.description, "parameters": self.parameters}


@dataclass
class Handoff:
    queue: str = "support"  # ACD queue name (ADR 0005)
    queue_number: str | None = None  # 80xx, when known
    skills_by_language: dict[str, list[str]] = field(default_factory=dict)
    priority: int | None = None
    say: dict[str, str] = field(default_factory=lambda: {
        "en": "I'll connect you with a colleague now. Please stay on the line.",
        "ar": "سأحولك الآن إلى أحد زملائي. يرجى البقاء على الخط.",
    })
    on_caller_request: bool = True
    fallback: dict[str, Any] | None = None  # transfer target if the queue transfer fails


@dataclass
class Agent:
    id: str
    name: str
    profile: str = "cascade_cloud"
    instructions: str = ""
    languages: list[str] = field(default_factory=lambda: ["en", "ar"])
    default_language: str = "en"
    greeting: dict[str, str] = field(default_factory=dict)
    disclosure: dict[str, str] = field(default_factory=dict)
    goodbye: dict[str, str] = field(default_factory=lambda: {"en": "Goodbye.", "ar": "مع السلامة."})
    voices: dict[str, str] = field(default_factory=dict)
    tools: list[ToolSpec] = field(default_factory=list)
    outcomes: dict[str, dict[str, Any] | None] = field(default_factory=lambda: {"resolved": {"type": "hangup"}})
    handoff: Handoff = field(default_factory=Handoff)
    holding_phrases: dict[str, list[str]] = field(default_factory=lambda: {
        "en": ["One moment while I check that.", "Just a second, please."],
        "ar": ["لحظة من فضلك، أتحقق من ذلك.", "ثانية واحدة من فضلك."],
    })
    reprompt: dict[str, str] = field(default_factory=lambda: {
        "en": "Are you still there?", "ar": "هل ما زلت معي؟",
    })
    max_turns: int = 30
    timeout_s: int = 600
    no_input_s: float = 8.0
    max_reprompts: int = 2
    max_tool_rounds: int = 4
    hold_after_ms: int = 600
    barge_in: bool = True
    barge_confirm_ms: int = 500
    lexicon: dict[str, dict[str, str]] = field(default_factory=dict)  # lang -> {word: spoken}
    date_order: str = "dmy"
    intent: str | None = None

    def text(self, table: dict[str, str], lang: str) -> str:
        return table.get(lang) or table.get(lang.split("-")[0]) or table.get(self.default_language) or next(
            iter(table.values()), "")

    def tool(self, name: str) -> ToolSpec | None:
        return next((t for t in self.tools if t.name == name), None)


@dataclass
class NodeOverrides:
    """Fields an IVR ai_agent node may set (ivr-studio flow.v1 schema)."""

    instructions: str | None = None
    language: str | None = None
    max_turns: int | None = None
    timeout_s: int | None = None
    outcomes: list[str] | None = None
    outputs: list[str] | None = None


def handoff_target(agent: Agent, lang: str, *, queue: str | None = None,
                   intent: str | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """The call.cmd.transfer target and ACD enqueue block for handing this agent's caller to a human."""
    h = agent.handoff
    queue_name = queue or h.queue
    target = {"type": "queue", "value": h.queue_number if (h.queue_number and not queue) else queue_name}
    enqueue: dict[str, Any] = {"queue_name": queue_name, "language": lang,
                               "required_skills": h.skills_by_language.get(lang, [])}
    if intent:
        enqueue["intent"] = intent
    if h.priority is not None:
        enqueue["priority"] = h.priority
    return target, enqueue


def apply_overrides(agent: Agent, o: NodeOverrides) -> Agent:
    import copy

    a = copy.deepcopy(agent)
    if o.instructions:
        a.instructions = (a.instructions + "\n\n" + o.instructions).strip()
    if o.language:
        a.default_language = o.language
    if o.max_turns:
        a.max_turns = o.max_turns
    if o.timeout_s:
        a.timeout_s = o.timeout_s
    if o.outcomes:
        a.outcomes = {name: a.outcomes.get(name) for name in o.outcomes}
    return a


def _build(cls: type, raw: dict[str, Any], where: str, **extra: Any) -> Any:
    known = set(cls.__dataclass_fields__)
    unknown = set(raw) - known
    if unknown:
        raise ConfigError(f"{where}: unknown fields {sorted(unknown)}")
    return cls(**{**raw, **extra})


@dataclass
class AgentCatalog:
    profiles: dict[str, Profile]
    tenants: dict[str, dict[str, Agent]]
    speech_providers: dict[str, dict[str, Any]] = field(default_factory=dict)

    def agent(self, tenant_id: str, agent_id: str) -> Agent | None:
        for key in (tenant_id, "default"):
            a = self.tenants.get(key, {}).get(agent_id)
            if a:
                return a
        return None

    def profile(self, name: str) -> Profile:
        p = self.profiles.get(name)
        if p is None:
            raise ConfigError(f"unknown profile {name!r}")
        return p

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> AgentCatalog:
        unknown = set(raw) - {"profiles", "tenants", "speech_providers", "$comment"}
        if unknown:
            raise ConfigError(f"unknown top-level fields {sorted(unknown)}")
        profiles = {n: _build(Profile, p, f"profile {n}", name=n) for n, p in (raw.get("profiles") or {}).items()}
        for p in profiles.values():
            if p.mode not in MODES:
                raise ConfigError(f"profile {p.name}: mode must be one of {MODES}")
            if p.mode == "speech_to_speech" and not p.s2s:
                raise ConfigError(f"profile {p.name}: speech_to_speech needs s2s")
        providers = raw.get("speech_providers") or {}
        tenants: dict[str, dict[str, Agent]] = {}
        for tid, t in (raw.get("tenants") or {}).items():
            agents = {}
            for aid, a in (t.get("agents") or {}).items():
                a = dict(a)
                a.pop("$comment", None)
                tools = [_build(ToolSpec, x, f"agent {aid} tool") for x in a.pop("tools", [])]
                handoff = _build(Handoff, a.pop("handoff", {}), f"agent {aid} handoff")
                agent = _build(Agent, a, f"agent {aid}", id=aid, tools=tools, handoff=handoff)
                if agent.profile not in profiles:
                    raise ConfigError(f"agent {aid}: unknown profile {agent.profile!r}")
                if agent.default_language not in agent.languages:
                    raise ConfigError(f"agent {aid}: default_language must be one of languages")
                for name in agent.outcomes:
                    if name in ("handoff",):
                        raise ConfigError(f"agent {aid}: outcome {name!r} is reserved")
                agents[aid] = agent
            tenants[tid] = agents
        cat = cls(profiles, tenants, providers)
        cat.check_localities()
        return cat

    def check_localities(self) -> None:
        for p in self.profiles.values():
            if not p.local_only:
                continue
            for kind in ("stt", "tts", "s2s"):
                name = getattr(p, kind)
                if not name:
                    continue
                spec = self.speech_providers.get(name, {})
                loc = spec.get("locality", "local" if spec.get("type") in (None, "sim", "tone") else "cloud")
                if loc != "local":
                    raise ConfigError(f"profile {p.name} is local_only but {kind} provider {name!r} is {loc}")

    @classmethod
    def load(cls, path: str) -> AgentCatalog:
        return cls.from_dict(json.loads(Path(path).read_text()))
