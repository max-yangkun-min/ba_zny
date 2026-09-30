"""Typed inputs and outputs for prompt assembly."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path, PurePosixPath
from typing import Any, Literal, TypeAlias

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.network_env import NetworkEnv, ServiceInfo
from blade_agent.host.instructions.types import (
    InlineInstructionSource,
    InstructionDiscoveryConfig,
)
from blade_agent.host.workspace_context import WorkspaceRuntimeContext
from blade_agent.host.sessions.modes import ModeSpec
from blade_agent.host.sessions.templates import SessionTemplate
from blade_agent.host.skills import SkillMeta
from blade_agent.host.solutions import PortMapping, Solution

JsonValue: TypeAlias = (
    None | bool | int | float | str | list["JsonValue"] | dict[str, "JsonValue"]
)
MessageContent: TypeAlias = str | list[dict[str, Any]]
ContextDisplay: TypeAlias = dict[str, JsonValue]


@dataclass(frozen=True, slots=True)
class AssembleContext:
    """Resolved, read-only domain inputs for one assembly."""

    session_id: str
    user_id: str | None
    loop_name: str
    is_child_agent: bool
    mode: ModeSpec
    solution: Solution | None
    biz_role_id: str | None
    template: SessionTemplate | None
    base_prompt: str | None
    tools: tuple[ToolSpec, ...]
    skills: tuple[SkillMeta, ...]
    session_skill_root: Path | None
    session_skill_display_root: str | PurePosixPath | None
    child_skill_layer: str | None
    compaction_enabled: bool
    headless: bool
    output_schema: dict[str, Any] | None
    workspace: WorkspaceRuntimeContext
    sandbox_ports: tuple[PortMapping, ...]
    network_env: NetworkEnv
    services: tuple[ServiceInfo, ...]
    current_date: date
    active_skill_id: str | None = None
    active_skill_aliases: tuple[str, ...] = ()
    request_origin: str = ""
    internal_services: tuple[tuple[str, str], ...] = ()
    public_services: tuple[tuple[str, str], ...] = ()
    instruction_config: InstructionDiscoveryConfig | None = None
    instruction_inline_sources: tuple[InlineInstructionSource, ...] = ()
    # Scratch space for one assembly. Atoms that share an expensive pipeline
    # memoize it here; a fresh AssembleContext is built per request, so nothing
    # leaks across turns.
    shared: dict[str, Any] = field(default_factory=dict, compare=False)


SystemRenderer: TypeAlias = Callable[[AssembleContext], str | None]
SyncContextRenderer: TypeAlias = Callable[[AssembleContext], "ContextResult"]
AsyncContextRenderer: TypeAlias = Callable[
    [AssembleContext], Awaitable["ContextResult"]
]
ContextRenderer: TypeAlias = SyncContextRenderer | AsyncContextRenderer
ContextLoader: TypeAlias = Callable[["ContextLoadContext"], Awaitable["ContextResult"]]
ContextFetcher: TypeAlias = Callable[["ContextLoadContext"], Awaitable[Any]]


@dataclass(frozen=True, slots=True)
class ContextServices:
    """Per-run async fetchers owned by the host and injected into loaders.

    A loader never reaches into the orchestrator; it asks this bag for the one
    domain value it owns. ``None`` means the host did not wire that source, and
    the loader must answer ``Unavailable`` instead of guessing.
    """

    user_profile: ContextFetcher | None = None
    environment_keys: ContextFetcher | None = None
    workspace_tree: ContextFetcher | None = None
    connected_computers: ContextFetcher | None = None
    plugin_mcp_capabilities: ContextFetcher | None = None
    sandbox_agents_md: ContextFetcher | None = None
    group_instruction: ContextFetcher | None = None
    group_workspace: ContextFetcher | None = None
    topic_assets: ContextFetcher | None = None
    topic_asset_references: ContextFetcher | None = None
    # Recall and runtime sources that used to be prefixed onto the user message.
    memory_recall: ContextFetcher | None = None
    skill_recommendations: ContextFetcher | None = None
    application_runtime: ContextFetcher | None = None
    knowledge_base_notes: ContextFetcher | None = None
    mcp_app_context: ContextFetcher | None = None
    # 协同空间房间现场（房间标识、成员名单、说话方式）。内置智能体被房间叫醒时由
    # 调用方注入；不在协同空间里的会话保持 None，这一条整体 Absent。
    chat_room: ContextFetcher | None = None
    channel_context: ContextFetcher | None = None


@dataclass(frozen=True, slots=True)
class PriorContext:
    """Latest frozen state of one source on the active branch and loop."""

    value: ContextValue | None = None
    content: MessageContent | None = None
    baseline_available: bool = False
    model_visible: bool = False
    order: int | None = None
    update_format: str = "snapshot"


@dataclass(frozen=True, slots=True)
class ContextLoadContext:
    """Read-only run-start inputs handed to every Context loader.

    Built once when a new logical agent loop starts. Tool rounds, LLM retries,
    steers, AskUser answers and compaction reuse the assembly produced from it
    instead of loading again.
    """

    snapshot: AssembleContext | None
    session_id: str
    user_id: str | None
    loop_name: str
    start_reason: str
    run_id: str | None = None
    branch_tip: str | None = None
    user_message: MessageContent | None = None
    user_query: str | None = None
    previous_value: ContextValue | None = None
    previous_content: MessageContent | None = None
    prior: Mapping[str, PriorContext] = field(default_factory=dict)
    services: ContextServices = field(default_factory=ContextServices)
    shared: dict[str, Any] = field(default_factory=dict, compare=False)


@dataclass(frozen=True, slots=True)
class SystemSection:
    name: str
    order: int
    render: SystemRenderer


@dataclass(frozen=True, slots=True)
class ContextSource:
    kind: str
    form: str
    key: str
    version: int = 1
    data: dict[str, JsonValue] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class ContextValue:
    content: MessageContent
    source: ContextSource
    display: ContextDisplay


@dataclass(frozen=True, slots=True)
class Present:
    value: ContextValue


@dataclass(frozen=True, slots=True)
class Absent:
    pass


@dataclass(frozen=True, slots=True)
class Unavailable:
    error_code: str


ContextResult: TypeAlias = Present | Absent | Unavailable
ContextAction: TypeAlias = Literal["published", "retained", "removed"]

# Registration vocabulary. The registry validates against these tuples, so a
# misspelled value is rejected instead of silently falling back to the default.
UpdateFormat: TypeAlias = Literal["snapshot", "diff"]
UPDATE_FORMATS: tuple[UpdateFormat, ...] = ("snapshot", "diff")

# How often one source may be injected again:
#   refresh - re-project whenever this run's complete state differs from the
#             state the model can still see.
#   once    - publish the first successful state per source identity and stay
#             quiet until that entry leaves the visible history or the source is
#             explicitly removed.
InjectionPolicy: TypeAlias = Literal["refresh", "once"]
INJECTION_POLICIES: tuple[InjectionPolicy, ...] = ("refresh", "once")
UnavailableRetention: TypeAlias = Literal["baseline", "visible"]

# Machine-readable reason kept in history metadata and traces for every
# projection decision. Published reasons explain why the model is being handed
# the source again; the rest explain why nothing new was written.
ContextUpdateReason: TypeAlias = Literal[
    "initial",
    "changed",
    "rehydrated",
    "restored",
    "unchanged",
    "once-consumed",
    "already-removed",
    "unavailable",
    "removed",
]


@dataclass(frozen=True, slots=True)
class ContextContribution:
    name: str
    order: int
    render: ContextRenderer | None = None
    load: ContextLoader | None = None
    # How the model should read the source's full state: a complete snapshot or
    # a unified diff against the previous full state. Sources always return the
    # complete state; the projector derives the diff.
    update_format: UpdateFormat = "snapshot"
    injection_policy: InjectionPolicy = "refresh"
    unavailable_retention: UnavailableRetention = "baseline"


@dataclass(frozen=True, slots=True)
class AssembledContext:
    name: str
    order: int
    result: ContextResult
    update_format: UpdateFormat = "snapshot"
    # Freeze the last successful value even when this run's load failed.
    retained_value: ContextValue | None = None
    # Carried from the registry by the assembler. Frozen continuations rebuild
    # this from history without a loader, so their placeholder default cannot
    # change the projection outcome.
    injection_policy: InjectionPolicy = "refresh"


@dataclass(frozen=True, slots=True)
class ProjectedContext:
    name: str
    order: int
    action: ContextAction
    reason: ContextUpdateReason
    revision: str
    message: dict[str, Any] | None
    visible_entry_id: str | None
    supersedes_entry_id: str | None
    entry_id: str | None = None


SectionStatus: TypeAlias = Literal["included", "skipped"]
ContextStatus: TypeAlias = Literal["present", "absent", "unavailable"]


@dataclass(frozen=True, slots=True)
class SectionTrace:
    name: str
    order: int
    status: SectionStatus
    chars: int


@dataclass(frozen=True, slots=True)
class ContextTrace:
    name: str
    order: int
    status: ContextStatus
    chars: int
    source_kind: str | None = None
    source_form: str | None = None
    source_key: str | None = None
    error_code: str | None = None
    injection_policy: InjectionPolicy = "refresh"


@dataclass(frozen=True, slots=True)
class AssemblyTrace:
    system_sections: tuple[SectionTrace, ...]
    contexts: tuple[ContextTrace, ...]


@dataclass(frozen=True, slots=True)
class AssembledPrompt:
    system_prompt: str
    contexts: tuple[AssembledContext, ...]
    trace: AssemblyTrace
