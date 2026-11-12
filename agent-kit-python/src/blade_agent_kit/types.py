"""Public SDK dataclasses for profile-based sessions and runs."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class ExistingSolutionRef:
    solution_id: str
    biz_role_id: str | None = None


@dataclass(frozen=True)
class PreparedSolutionAsset:
    asset_id: str
    biz_role_id: str | None = None


@dataclass(frozen=True)
class SessionProfile:
    solution: ExistingSolutionRef | PreparedSolutionAsset | None = None
    model: str | None = None
    compaction_ratio: float | None = None
    enable_thinking: bool | None = None
    memory_enabled: bool | None = None
    disable_tools: list[str] | None = None
    env: dict[str, str] | None = None


@dataclass(frozen=True)
class RunOptions:
    headless: bool = False
    output_schema: dict[str, Any] | type | None = None
    runtime_env: dict[str, str] | None = None
    timeout_secs: float = 300
    trace: bool = False
    compaction_ratio: float | None = None
    model: str | None = None
    app_context: dict[str, Any] | None = None
    context_attachments: list[dict[str, Any]] | None = None
    topic_asset_refs: list[dict[str, str]] | None = None
    input_kind: str | None = None
    received_at: str | None = None
    time_zone: str | None = None


@dataclass(frozen=True)
class PreparedSolution:
    asset_id: str
    solution_id: str
    roles: list[str]
    expires_at: str


@dataclass(frozen=True)
class RunResult:
    session_id: str
    chat_run_id: str | None
    result: Any
    events: list[dict[str, Any]]


@dataclass(frozen=True)
class RunTrace:
    events: list[dict[str, Any]]
    history: list[dict[str, Any]]
    result: Any
    config_snapshot: dict[str, Any]
