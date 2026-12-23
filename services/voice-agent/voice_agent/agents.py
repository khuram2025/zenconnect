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
    # Runs for real in a test call from the console (P2-04); otherwise a test call makes it a dry run.
    safe_for_tests: bool = False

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
    # Topics that always go to a person (P2-05): the gateway blocks them before any model call and the
    # agent hands over at once. They add to the company's own list.
    topics: list[str] = field(default_factory=list)


@dataclass
class Survey:
    """The satisfaction question at the end of a call the agent resolved (build plan P1-03). Answers go to
    the channels service, which keeps opt-outs: a caller who said stop is never asked again."""

    enabled: bool = False
    question: dict[str, str] = field(default_factory=lambda: {
        "en": "Before you go: how happy are you with this call? Say a number from 1 to 5, where 5 is very happy.",
        "ar": "قبل أن تغادر: ما مدى رضاك عن هذه المكالمة؟ قل رقماً من 1 إلى 5، حيث 5 تعني راضٍ جداً.",
    })
    thanks: dict[str, str] = field(default_factory=lambda: {
        "en": "Thank you for your feedback. Goodbye!", "ar": "شكراً لتقييمك. مع السلامة!",
    })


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
    survey: Survey = field(default_factory=Survey)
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
    # Outbound campaign calls (build plan P4-08, ADR 0012 section 10), set by the dialer through pbx-control:
    # the opening line per language, the pack's "say you are automated" rule and the campaign's brief.
    greeting: dict[str, str] | None = None
    disclosure_required: bool | None = None
    campaign_brief: str | None = None

    def __post_init__(self) -> None:
        if self.greeting is not None and not (
                isinstance(self.greeting, dict) and len(self.greeting) <= 8
                and all(isinstance(k, str) and isinstance(v, str) and 0 < len(v) <= 500
                        for k, v in self.greeting.items())):
            raise TypeError("greeting must map languages to texts of at most 500 characters")
        if self.disclosure_required is not None and not isinstance(self.disclosure_required, bool):
            raise TypeError("disclosure_required must be true or false")
        if self.campaign_brief is not None and not (isinstance(self.campaign_brief, str)
                                                    and len(self.campaign_brief) <= 2000):
            raise TypeError("campaign_brief must be text of at most 2000 characters")


# Said first, and not interruptible, when a call must state that an AI is speaking and the agent has no
# disclosure of its own (compliance packs with ai_disclosure_required). The Arabic needs native review.
DEFAULT_DISCLOSURE = {
    "en": "This call is handled by an automated AI assistant.",
    "ar": "تتم معالجة هذه المكالمة بواسطة مساعد آلي يعمل بالذكاء الاصطناعي.",
}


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
    if o.greeting:
        a.greeting = dict(o.greeting)
    if o.disclosure_required and not a.disclosure:
        a.disclosure = dict(DEFAULT_DISCLOSURE)
    if o.campaign_brief:
        a.instructions = (a.instructions + "\n\nCampaign brief: " + o.campaign_brief.strip()).strip()
    return a


def _build(cls: type, raw: dict[str, Any], where: str, **extra: Any) -> Any:
    known = set(cls.__dataclass_fields__)
    unknown = set(raw) - known
    if unknown:
        raise ConfigError(f"{where}: unknown fields {sorted(unknown)}")
    return cls(**{**raw, **extra})


def build_agent(aid: str, raw: dict[str, Any], profiles: dict[str, Profile]) -> Agent:
    """One agent from its definition (the file's shape, also the registry's; ADR 0026)."""
    a = dict(raw)
    a.pop("$comment", None)
    tools = [_build(ToolSpec, x, f"agent {aid} tool") for x in a.pop("tools", None) or []]
    handoff = _build(Handoff, a.pop("handoff", None) or {}, f"agent {aid} handoff")
    survey = _build(Survey, a.pop("survey", None) or {}, f"agent {aid} survey")
    agent = _build(Agent, a, f"agent {aid}", id=aid, tools=tools, handoff=handoff, survey=survey)
    if agent.profile not in profiles:
        raise ConfigError(f"agent {aid}: unknown profile {agent.profile!r}")
    if agent.default_language not in agent.languages:
        raise ConfigError(f"agent {aid}: default_language must be one of languages")
    for name in agent.outcomes:
        if name in ("handoff",):
            raise ConfigError(f"agent {aid}: outcome {name!r} is reserved")
    return agent


@dataclass
class AgentCatalog:
    profiles: dict[str, Profile]
    tenants: dict[str, dict[str, Agent]]
    speech_providers: dict[str, dict[str, Any]] = field(default_factory=dict)
    # Agents a company published in the console (registry.py, ADR 0026): tenant -> agent id -> (version, agent).
    # They come before the file's agents of the same id.
    registry: dict[str, dict[str, tuple[int, Agent]]] = field(default_factory=dict)

    disabled_files: set[tuple[str, str]] = field(default_factory=set)
    paused: set[tuple[str, str]] = field(default_factory=set)

    def agent(self, tenant_id: str, agent_id: str) -> Agent | None:
        hit = self.registry.get(tenant_id, {}).get(agent_id)
        if hit:
            return hit[1]
        if (tenant_id, agent_id) in self.disabled_files or (tenant_id, agent_id) in self.paused:
            return None
        for key in (tenant_id, "default"):
            a = self.tenants.get(key, {}).get(agent_id)
            if a:
                return a
        return None

    def agents_for(self, tenant_id: str, *, include_disabled: bool = False) -> dict[str, tuple[Agent, str, int | None]]:
        """Every agent a company can use: (agent, source "file" or "registry", registry version)."""
        out: dict[str, tuple[Agent, str, int | None]] = {}
        for key in ("default", tenant_id):
            for aid, a in self.tenants.get(key, {}).items():
                if include_disabled or self.agent(tenant_id, aid) is not None:
                    out[aid] = (a, "file", None)
        for aid, (version, a) in self.registry.get(tenant_id, {}).items():
            out[aid] = (a, "registry", version)
        return out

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
                agents[aid] = build_agent(aid, a, profiles)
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
