"""Shared runtime types for the provisional core runtime."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Literal, TypeAlias

from ..events import EventHandler

if TYPE_CHECKING:
    from ..protocols.tool_host import ToolRegistry

Entry: TypeAlias = dict[str, Any]
PathNamespace: TypeAlias = Literal["sandbox", "native"]

BUILTIN_PROVIDERS = frozenset(
    {
        "bash",
        "file_ops",
        "skill",
        "builtin",
        "fork",
        "search",
        "webfetch",
        "knowledge",
        "workspace",
    }
)


@dataclass(frozen=True, slots=True)
class ToolSpec:
    """Tool definition using a globally unique runtime name."""

    name: str
    display_name: str
    description: str
    parameters: dict[str, Any]


@dataclass(slots=True)
class ToolResult:
    """Normalized tool execution result."""

    output: str
    is_error: bool = False
    metadata: dict[str, Any] | None = None
    pause: dict[str, Any] | None = None
    extra_content: list[dict[str, Any]] | None = None


def workspace_changed_paths(metadata: dict[str, Any] | None) -> list[str] | None:
    """Files a tool changed, from its ``changed_paths`` metadata.

    Workspace-relative POSIX paths for the ``workspace:changed`` event. None
    means the tool does not know which files changed (for example Bash); a
    listener then refreshes the whole workspace.
    """
    raw = metadata.get("changed_paths") if metadata else None
    if not isinstance(raw, list):
        return None
    paths = [path for path in raw if isinstance(path, str) and path]
    return paths or None


@dataclass(frozen=True, slots=True)
class ToolCallContext:
    """Context passed to tool providers from the runtime loop."""

    session_id: str
    loop_name: str
    cwd: str
    workspace_root: str | None = None
    runtime_home: str | None = None
    path_namespace: PathNamespace = "sandbox"
    cwd_resolver: Callable[[], str] | None = None
    workspace_root_resolver: Callable[[], str] | None = None
    tool_call_id: str | None = None
    max_turns: int | None = None
    trace_context: dict[str, str] | None = None
    event_handler: EventHandler | None = None
    mode: str = "executing"
    tool_registry: ToolRegistry | None = None
    multimodal_policy: Any | None = None
    persist_entry: Callable[[str, Entry], str] | None = None
    turn_id_factory: Callable[[int], str] | None = None
    # Peek at finished background tasks the agent has not been told about.
    # Peeking must not consume: the task is only marked once the reminder is
    # durably in the conversation, which is what makes delivery at-least-once.
    take_background_notifications: Callable[[], list[dict[str, Any]]] | None = None
    confirm_background_notified: Callable[[str], None] | None = None
    #: Briefly await a completion so the agent can react in the same run
    #: instead of paying for a whole new one. Returning False just means
    #: "nothing yet".
    wait_for_background_completion: Callable[[], Awaitable[bool]] | None = None
    on_background_task_completed: Callable[[str, dict[str, Any]], None] | None = None
    drain_pending_user_messages: Callable[[], list[str]] | None = None
    prepare_pending_user_message: Callable[[str], Any] | None = None
    model: str | None = None

    def with_current_cwd(self, *, tool_call_id: str | None = None) -> ToolCallContext:
        """Snapshot the authoritative cwd immediately before one tool call."""
        current = self.cwd_resolver() if self.cwd_resolver is not None else self.cwd
        workspace_root = (
            self.workspace_root_resolver()
            if self.workspace_root_resolver is not None
            else self.workspace_root
        )
        return replace(
            self,
            cwd=current,
            workspace_root=workspace_root,
            tool_call_id=tool_call_id,
        )


@dataclass(frozen=True, slots=True)
class LLMRequestConfig:
    """Per-request LLM configuration."""

    model: str | None = None
    enable_thinking: bool | None = None
    # 统一推理档位 minimal/low/medium/high/xhigh/max；None 表示沿用模型配置。
    reasoning_level: str | None = None
    extra_headers: dict[str, str] | None = None
    context_window: int = 0
    api_key: str | None = None

    def with_extra_headers(self, headers: dict[str, str] | None) -> LLMRequestConfig:
        return replace(self, extra_headers=headers)


@dataclass(frozen=True, slots=True)
class AgentLoopResult:
    """Result returned by the pure runtime loop."""

    output: str
    turns_used: int
    pause_tool: dict[str, Any] | None = None
    finish_reason: str = "completed"
    terminal_payload: dict[str, Any] | None = None
