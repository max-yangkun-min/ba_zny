"""Data models for the SQLite-backed session index."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from typing import Any

from ..solutions import SessionSolutionIdentity, SolutionRef


class SessionStatus(str, Enum):
    CREATED = "created"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    INTERRUPTED = "interrupted"
    WAITING_FOR_INPUT = "waiting_for_input"


@dataclass(frozen=True, slots=True)
class SessionInfo:
    id: str
    intent: str
    status: SessionStatus
    created_at: datetime
    updated_at: datetime
    plan_summary: str | None = None
    user_id: str | None = None
    solution_identity: SessionSolutionIdentity | None = None
    biz_role_id: str | None = None
    template_id: str | None = None
    model: str | None = None
    shared: bool = False
    legacy: bool = False
    # v2：ship-attack 页面骨架来源。创建 session 时显式写入后不再变更；
    # 配置快照存在 session_root/.blade/primary-skill.json（见 SessionManager）。
    primary_skill_id: str | None = None
    # ship-attack v2：session 第一次触发某个 skill（斜杠调用或 LLM 自主调用）时
    # 写入；写入后不再变更。与 primary_skill_id 并列，专用于用户手动新建 session
    # 的"延后绑定"场景（见 docs/specs/260424-ship-attack-v2/）。
    bound_skill_id: str | None = None
    replay_state: dict[str, object] | None = None
    is_pinned: bool = False
    pinned_at: datetime | None = None
    is_example: bool = False
    memory_enabled: bool = True
    is_persistent: bool = False
    initiator: str | None = None
    is_headless: bool = False
    session_env: dict[str, str] | None = None
    compaction_ratio: float | None = None
    workspace_id: str | None = None
    workspace_path: str | None = None
    disable_tools: tuple[str, ...] = ()
    ba_version: str | None = None
    sandbox_version: str | None = None
    chat_group_id: str | None = None

    @property
    def solution_id(self) -> str | None:
        """Compatibility projection used by existing SDK and Web clients."""
        return self.solution_identity.solution_id if self.solution_identity else None

    @property
    def solution_ref(self) -> SolutionRef | None:
        """Formal source projection for built-in and Hub Solutions."""
        return self.solution_identity.source_ref if self.solution_identity else None


@dataclass(frozen=True, slots=True)
class ChatGroup:
    id: str
    user_id: str
    name: str
    instructions: str
    created_at: datetime
    updated_at: datetime
    session_count: int = 0
    initiator: str | None = None
    role: str = "owner"
    member_count: int = 1


@dataclass(frozen=True, slots=True)
class SessionShareInfo:
    token: str
    session_id: str
    created_by: str | None
    created_at: datetime
    expires_at: datetime | None
    revoked: bool = False


@dataclass(frozen=True, slots=True)
class ResultFeedback:
    user_id: str
    session_id: str
    assistant_entry_id: str
    surface: str
    project_id: str | None
    helpful: bool
    reason: str | None
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True, slots=True)
class SessionExtraInfo:
    session_id: str
    extra: dict[str, Any]
    created_at: datetime
    updated_at: datetime
