"""Typed inputs and outputs for prompt assembly."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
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
    workspace_tree: str | None
    sandbox_ports: tuple[PortMapping, ...]
    network_env: NetworkEnv
    services: tuple[ServiceInfo, ...]
    env_keys: tuple[str, ...]
    user_profile: str | None
    current_date: date
    request_origin: str = ""
    internal_services: tuple[tuple[str, str], ...] = ()
    public_services: tuple[tuple[str, str], ...] = ()
    instruction_config: InstructionDiscoveryConfig | None = None
    instruction_inline_sources: tuple[InlineInstructionSource, ...] = ()
    project_instruction: tuple[str, str] | None = None
    sandbox_agents_md: str | None = None
    # 扫描没完成，因此无法判断工作区是不是空的。和 workspace_tree=None
    # （确认为空）是两回事：前者降级成 Unavailable 保留上一版，
    # 后者才允许产出 removed。
    workspace_tree_scan_failed: bool = False
    connected_computers: str | None = None
    knowledge_bases: str | None = None
    # 会话已启用插件的 MCP 工具索引（自动发现的 tool id + 状态）。内容由
    # Engine 的 resolver 按“会话选择 + 沙盒 MCP snapshot”生成，不含秘密。
    plugin_mcp_capabilities: str | None = None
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


@dataclass(frozen=True, slots=True)
class ContextContribution:
    name: str
    order: int
    render: ContextRenderer


@dataclass(frozen=True, slots=True)
class AssembledContext:
    name: str
    order: int
    result: ContextResult


@dataclass(frozen=True, slots=True)
class ProjectedContext:
    name: str
    order: int
    action: ContextAction
    reason: str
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


@dataclass(frozen=True, slots=True)
class AssemblyTrace:
    system_sections: tuple[SectionTrace, ...]
    contexts: tuple[ContextTrace, ...]


@dataclass(frozen=True, slots=True)
class AssembledPrompt:
    system_prompt: str
    contexts: tuple[AssembledContext, ...]
    trace: AssemblyTrace
