"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import asyncio
import logging
import re
import shutil
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from collections.abc import Sequence
from typing import Any, Literal, cast
from urllib.parse import quote, urlparse

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator, model_validator
from starlette.concurrency import run_in_threadpool
from starlette.responses import PlainTextResponse

from ._group_workspace_files import remove_group_workspace

from blade_agent.host import app_domain
from blade_agent.host.projections import ProjectionBuilder, visible_history_entries
from blade_agent.host.prompting.context_projector import strip_internal_context_fields
from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.container_paths import container_workspace_path, container_group_workspace_path
from blade_agent.host.db import get_host_id
from blade_agent.host.example_sessions import ensure_user_examples_imported
from blade_agent.host.agent_board import (
    PortLeaseExhaustedError,
    PortScope,
    observe_port_owners,
)
from blade_agent.host._engine_helpers import short_session_id
from blade_agent.host.sessions import SessionStatus, TemplateId, is_daemon_backed
from blade_agent.host.sessions.compaction import CompactionSkipped
from blade_agent.host.sessions.chat_groups import validate_group_session
from blade_agent.host.sessions.history import FILE_REF_PREFIX
from blade_agent.host.sessions.manager import ChannelContextLimitError
from blade_agent.host.sessions.channel_context import ChannelContext
from blade_agent.host.sessions.runtime_index import RuntimeLifecycleError
from blade_agent.host.solutions.constants import (
    BUILTIN_SOLUTION_IDS,
    GENERAL_CHAT_SOLUTION_ID,
)
from blade_agent.host.orchestrator.replay import ReplayModeError, validate_replay_source
from blade_agent.host.session_asset_store import SessionAssetError
from blade_agent.host.tool_host.session_mcp import discover_session_mcp_catalog
from blade_agent.host.sandbox.daemon_provider import daemon_session_home
from blade_agent.host.sandbox.listener_probe import (
    LISTENER_PROBE_COMMAND,
    PortListener,
    parse_listener_probe,
)
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CorruptedSessionError,
    CreateFromSessionSnapshot,
    CreateWithLatestSolution,
    CreateWithSolutionPackage,
    HubSolutionRef,
    SessionSolutionIdentity,
    SessionSolutionInput,
    Solution,
    SolutionInitFailed,
    SolutionManifestIdFilter,
    SolutionNotFound,
    SolutionRef,
    SolutionRefError,
    SolutionSourceFilter,
    solution_ref_from_external_id,
    solution_ref_manifest_id,
)
from blade_agent.host.solutions.remote_sync import (
    RemoteSolutionError,
    RemoteSolutionManifestError,
)
from blade_agent.server.auth import AuthenticatedUser, resolve_admin
from blade_agent.server.internal_http import (
    internal_async_client,
    internal_urlopen,
)
from blade_agent.server.bridge import (
    broadcast_user_session_created,
    create_socket_bridge,
)
from blade_agent.server.deps import (
    get_current_auth,
    get_current_user_id,
    get_agent_board_store,
    get_agent_board_store_optional,
    get_background_sessions,
    get_daemon_registry,
    get_daemon_store,
    get_session_runtime_index,
    get_engine,
    get_registry_pat_for_user_async,
    get_runtime_env_store,
    get_session_message_queue,
    get_socketio_server,
    get_session_access_host_store,
    get_sandbox_port_pool,
    get_user_db,
    validate_model_selection,
)
from blade_agent.server.env_validation import coerce_runtime_env
from blade_agent.server.runtime_selection import parse_native_runtime_selection
from blade_agent.server.session_guards import guard_session_creation, record_sandbox_session
from blade_agent.server.routes._session_import_export import (
    import_session_zip,
    _resolve_import_target as _session_import_target,
)
from blade_agent.server.routes._session_preview_probe import preview_requires_proxy
from blade_agent.server.routes.sessions_helpers import (
    _get_owned_session,
    console_source,
    derive_run_state,
    _get_readable_session,
    _get_session_or_404,
    _get_session_turns,
    _search_hit_to_dict,
    _session_solution_subset,
    _session_to_dict,
)
from blade_agent.services.sandbox_port_pool import SandboxPortPoolExhausted
from ._agent_board_runtime_binding import ProjectRuntime, daemon_request, scope_daemon_session
from ._daemon_session_assets import materialize_daemon_session_assets

router = APIRouter(prefix="/api/sessions", tags=["sessions"])
log = logging.getLogger(__name__)

_DEFAULT_TURN_PAGE_SIZE = 40
_MAX_TURN_PAGE_SIZE = 100

# 消息导航目录要跳过内部提示。这套判据与 agent-client `schemas/message-utils.ts` 的
# `isHiddenInternalMessage` 同名同语义，两边必须一起改：客户端决定「这条渲染不渲染」，
# 服务端决定「这条进不进目录」，只改一边就会出现点了没有对应行的死条目，或者把内部
# 提示原文当标题露给用户。
_SYSTEM_REMINDER_RE = re.compile(
    r"^<system-reminder>\s*[\s\S]*?\s*</system-reminder>$", re.I
)
_SYSTEM_NOTIFICATION_RE = re.compile(
    r"^<system-notification>\s*[\s\S]*?\s*</system-notification>$", re.I
)
_LEGACY_FORK_CONTEXT_MARKERS = (
    "父智能体在派生你之前已经完成了一些操作。",
    "可通过 `read_file` 读取。",
    "# 你的任务",
)

#: 目录条目的标题长度上限，与前端 `contentPreview` 的口径保持一致。
_TURN_PREVIEW_MAX_LEN = 80

_resolve_import_target = _session_import_target


class SessionTurnsPage(BaseModel):
    turns: list[dict[str, Any]]
    next_before: str | None
    current_mode: Literal["planning", "executing"]


class SessionTurnIndexItem(BaseModel):
    """侧栏「消息历史」的一条：只够画目录和定位，不带消息体。"""

    #: 用户发言的 entry id，与 `/turns` 的 turn_id 同源，可直接当 before 锚点。
    entry_id: str
    preview: str
    #: 用户发言的墙钟起点；旧会话没有就留空，不拿落盘时刻冒充。
    created_at: str | None = None


class SessionTurnIndex(BaseModel):
    """当前分支上可导航的用户发言目录。"""

    session_id: str
    items: list[SessionTurnIndexItem]


class HistoricalCommand(BaseModel):
    delivery_id: str
    tool_call_id: str | None = None
    action: str
    payload: Any = None


class _ReadableHistoryView:
    """Projection-only view that removes private context before materialization."""

    def __init__(
        self,
        store: Any,
        *,
        include_context_content: bool,
        materialize_external: bool = True,
    ) -> None:
        self._store = store
        self._include_context_content = include_context_content
        #: False 时只回 `__FILE__:` 引用，不读工具结果文件。只看元数据的调用方
        #: （消息导航目录）不该为整份历史的工具结果付 IO。
        self._materialize_external = materialize_external

    def _safe(self, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for entry in entries:
            safe = strip_internal_context_fields(entry)
            if (
                not self._include_context_content
                and safe.get("kind") == "context"
                and "message" in safe
            ):
                safe = dict(safe)
                safe.pop("message", None)
            result.append(safe)
        return result

    def entries(
        self,
        *,
        branch_tip: str | None = None,
        materialize_external: bool = True,
    ) -> list[dict[str, Any]]:
        return self._safe(
            self._store.entries(
                branch_tip=branch_tip,
                materialize_external=materialize_external
                and self._materialize_external,
            )
        )

    def all_entries(self) -> list[dict[str, Any]]:
        if self._materialize_external:
            return self._safe(self._store.all_entries())
        return self._safe(self._store.all_entries(materialize_external=False))

    def annotations(self) -> list[dict[str, Any]]:
        return self._store.annotations()


async def _registry_token(auth: AuthenticatedUser) -> str | None:
    return (
        await get_registry_pat_for_user_async(
            auth.user_id,
            bearer_token=auth.token,
        )
        or auth.token
    )


class BuiltinSolutionRefRequest(BaseModel):
    model_config = {"extra": "forbid"}
    source: Literal["builtin"]
    name: str

    def to_domain(self) -> BuiltinSolutionRef:
        return BuiltinSolutionRef(name=self.name)


class HubSolutionRefRequest(BaseModel):
    model_config = {"extra": "forbid"}
    source: Literal["hub"]
    org: str
    name: str

    def to_domain(self) -> HubSolutionRef:
        return HubSolutionRef(org=self.org, name=self.name)


class McpSourceRequest(BaseModel):
    model_config = {"extra": "forbid"}
    id: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,31}$")
    url: str = Field(max_length=2048)
    bearer_token: str | None = Field(default=None, min_length=1, max_length=4096, repr=False)
    exposure: Literal["lazy", "eager"] = "lazy"
    include_tools: list[str] | None = Field(default=None, max_length=128)
    eager_tools: list[str] = Field(default_factory=list, max_length=128)

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        if value == "lazy":
            raise ValueError("MCP 来源 ID lazy 为内置工具保留")
        return value

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        parsed = urlparse(value)
        if parsed.username or parsed.password or parsed.fragment or parsed.query:
            raise ValueError("MCP URL 不允许凭据、query 或 fragment")
        if parsed.scheme == "https" and parsed.hostname:
            return value
        if parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}:
            return value
        raise ValueError("MCP URL 必须使用 HTTPS，或指向本机 HTTP")

    @field_validator("include_tools", "eager_tools")
    @classmethod
    def validate_tool_names(cls, value: list[str] | None) -> list[str] | None:
        if value is not None and (
            len(value) != len(set(value))
            or any(not name or len(name) > 128 for name in value)
        ):
            raise ValueError("MCP 工具名无效或重复")
        return value


class CreateSessionRequest(BaseModel):
    model_config = {"extra": "forbid"}
    intent: str = ""
    solution_ref: BuiltinSolutionRefRequest | HubSolutionRefRequest | None = Field(
        None,
        discriminator="source",
    )
    solution_id: str | None = None
    session_solution_asset_id: str | None = None
    solution_snapshot_session_id: str | None = None
    biz_role_id: str | None = None
    template_id: TemplateId | None = None
    primary_skill_id: str | None = None
    model: str | None = None
    enable_thinking: bool | None = None
    memory_enabled: bool | None = None
    env: dict[str, str] | None = None
    disable_tools: list[str] | None = None
    mcp_sources: list[McpSourceRequest] = Field(default_factory=list, max_length=8)
    skip_confirmations: bool = False
    compaction_ratio: float | None = Field(None, ge=0, lt=1)
    runtime_type: str | None = None  # "sandbox" | "daemon"，默认取用户偏好
    daemon_id: str | None = None  # runtime_type=daemon 时的实例 ID
    agent_runtime_id: str | None = None  # runtime_type=native 时的 daemon runtime ID
    chat_group_id: str | None = None
    parent_session_id: str | None = None

    @model_validator(mode="after")
    def validate_top_level_ids(self) -> CreateSessionRequest:
        ids = [source.id for source in self.mcp_sources]
        if len(ids) != len(set(ids)):
            raise ValueError("MCP 来源 ID 不能重复")
        if self.solution_ref and self.solution_id:
            raise ValueError("solution_ref 和 solution_id 不能同时填写")
        if self.solution_id and self.template_id:
            raise ValueError("solution_id 和 template_id 不能同时填写")
        if self.solution_ref and self.template_id:
            raise ValueError("solution_ref 和 template_id 不能同时填写")
        if (
            self.solution_id
            and self.solution_id
            not in (GENERAL_CHAT_SOLUTION_ID, TemplateId.DEFAULT.value)
            and self.primary_skill_id
        ):
            raise ValueError("solution_id 和 primary_skill_id 不能同时填写")
        if self.session_solution_asset_id:
            if (
                self.solution_id
                or self.solution_ref
                or self.solution_snapshot_session_id
            ):
                raise ValueError(
                    "session_solution_asset_id 不能与其他 Solution 参数同时填写"
                )
            if self.template_id:
                raise ValueError(
                    "session_solution_asset_id 和 template_id 不能同时填写"
                )
            if self.primary_skill_id:
                raise ValueError(
                    "session_solution_asset_id 和 primary_skill_id 不能同时填写"
                )
        if self.solution_snapshot_session_id:
            if self.solution_id or self.solution_ref:
                raise ValueError(
                    "solution_snapshot_session_id 不能与其他 Solution 引用同时填写"
                )
            if self.template_id:
                raise ValueError(
                    "solution_snapshot_session_id 和 template_id 不能同时填写"
                )
            if self.primary_skill_id:
                raise ValueError(
                    "solution_snapshot_session_id 和 primary_skill_id 不能同时填写"
                )
        if self.biz_role_id and not (
            self.solution_id
            or self.solution_ref
            or self.session_solution_asset_id
            or self.solution_snapshot_session_id
        ):
            raise ValueError(
                "填写 biz_role_id 时，必须提供 Solution 引用或临时上传的 Solution"
            )
        return self


class McpCredentialUpdate(BaseModel):
    model_config = {"extra": "forbid"}
    bearer_token: str | None = Field(min_length=1, max_length=4096, repr=False)


class ChannelContextUpdate(BaseModel):
    model_config = {"extra": "forbid"}
    client_request_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    context: ChannelContext | None = None


def _create_request_solution_ref(
    body: CreateSessionRequest,
    *,
    builtin_names: set[str] | frozenset[str],
) -> SolutionRef | None:
    if body.solution_ref is not None:
        return body.solution_ref.to_domain()
    if body.solution_id is None:
        return None
    return solution_ref_from_external_id(
        body.solution_id,
        builtin_names=builtin_names,
    )


RewindMode = Literal["both", "conversation", "code"]


class RewindRequest(BaseModel):
    checkpoint_id: str
    # Default "conversation" preserves the pre-existing rewind behavior for
    # callers that omit mode (e.g. the generic branch-graph UI). The skill
    # editor's picker passes "both"/"code" explicitly. File restore is a no-op
    # unless the skill-editor file-checkpoint feature is enabled.
    mode: RewindMode = "conversation"
    # linear=True permanently drops everything after the target (no branching);
    # the skill editor uses this for a fork-free timeline.
    linear: bool = False


class CheckoutRequest(BaseModel):
    checkpoint_id: str
    position: Literal["before", "turn_end"] = "before"
    mode: RewindMode = "conversation"
    linear: bool = False


class BgTaskOutputRequest(BaseModel):
    tail: int = 100


class RenameFileRequest(BaseModel):
    new_name: str


class ShareFileRequest(BaseModel):
    source_path: str
    link_name: str = ""
    share_folder: str = ""


class UpdateSessionRequest(BaseModel):
    # 旧字段名 `chat_project_id` 已清理。之前这里没有 extra=forbid，老接入方带上它
    # 会拿到 200 但什么都没改——静默失效比报错难查，所以现在多余字段一律 422。
    model_config = {"extra": "forbid"}
    intent: str | None = None
    chat_group_id: str | None = None


class UpdateSessionEnvRequest(BaseModel):
    env: dict[str, str]


def _validate_session_env(env: Any) -> dict[str, str]:
    cleaned = coerce_runtime_env(env)
    if cleaned is None:
        raise HTTPException(422, "Invalid env: expected a flat string-to-string object")
    return cleaned


class PinSessionRequest(BaseModel):
    pinned: bool


class CreateReplaySessionRequest(BaseModel):
    speed: Literal[1, 2, 5] = 5


class UpdateReplaySessionRequest(BaseModel):
    speed: Literal[1, 2, 5] | None = None
    status: Literal["autonomous"] | None = None


class TokenizePromptRequest(BaseModel):
    prompt: str
    model: str | None = None


class TokenizeMessagesRequest(BaseModel):
    messages: list[dict[str, Any]]
    model: str | None = None
    add_generation_prompt: bool = True
    enable_thinking: bool | None = None
    tools: list[dict[str, Any]] | None = None


class SharingRequest(BaseModel):
    shared: bool


class SessionMemoryRequest(BaseModel):
    memory_enabled: bool


FeedbackReason = Literal[
    "not_solved",
    "inaccurate",
    "incomplete",
    "needs_major_changes",
    "too_slow",
    "other",
]


class ResultFeedbackRequest(BaseModel):
    model_config = {"extra": "forbid"}
    helpful: bool
    reason: FeedbackReason | None = None

    @model_validator(mode="after")
    def validate_reason(self) -> ResultFeedbackRequest:
        if self.helpful and self.reason is not None:
            raise ValueError("helpful feedback cannot include a negative reason")
        return self


class RegisterSessionPreviewRequest(BaseModel):
    url: str


def _app_dev_port_scope(session_id: str) -> tuple[str, str]:
    project = get_agent_board_store().get_by_session(session_id)
    if project is not None:
        return "project", str(project.id)
    return "session", session_id


def _require_app_dev_owner(session_id: str, user_id: str):
    engine = get_engine()
    session = _get_owned_session(engine, session_id, user_id)
    if session.solution_id != "app-dev":
        raise HTTPException(409, "端口申请仅适用于应用开发会话")
    runtime_binding = get_session_runtime_index().get(session_id)
    if runtime_binding is not None and is_daemon_backed(runtime_binding.runtime_type):
        raise HTTPException(409, "桌面运行环境不支持平台端口申请")
    return session


async def _sandbox_listeners(session_id: str) -> tuple[PortListener, ...]:
    """Read listeners inside the user's shared sandbox.

    Host-side TCP probes are intentionally not used: Docker's published port
    proxy can accept connections even when no application is listening.
    """
    engine = get_engine()
    try:
        runtime = await asyncio.to_thread(
            engine._execution_runtime.runtime_for_session, session_id
        )
        result = await runtime.run_command(
            LISTENER_PROBE_COMMAND,
            cwd=".",
            timeout=10,
            env={
                "PATH": ("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
            },
        )
    except Exception as exc:
        raise HTTPException(503, "无法读取沙盒端口监听状态") from exc
    if result.timed_out or result.exit_code != 0:
        raise HTTPException(503, "无法读取沙盒端口监听状态")
    listeners = parse_listener_probe(result.output)
    if listeners is None:
        # 读不出来不能当成"没有服务在监听"，否则还在跑的服务会被判定为已停止。
        raise HTTPException(503, "无法读取沙盒端口监听状态")
    return listeners


def _port_lease_url(port: int, preview_path: str | None, session_id: str) -> str | None:
    if preview_path is None:
        return None
    return app_domain.sandbox_port_preview_url(port, session_id, preview_path)


def _registered_app_dev_preview_url(
    session_id: str, runtime_user_id: str
) -> str | None:
    scope_kind, scope_id = _app_dev_port_scope(session_id)
    lease = get_agent_board_store().get_registered_preview_lease(
        host_id=get_host_id(),
        scope_kind=scope_kind,
        scope_id=scope_id,
        runtime_user_id=runtime_user_id,
    )
    if lease is None:
        return None
    return _port_lease_url(lease.host_port, lease.preview_path, session_id)


def _allowed_preview_ports(session_id: str, session) -> set[int]:  # noqa: ANN001
    if session.solution_id != "app-dev":
        return _session_host_ports_for_user(session.user_id)
    scope_kind, scope_id = _app_dev_port_scope(session_id)
    return {
        lease.host_port
        for lease in get_agent_board_store().list_scope_port_leases(
            host_id=get_host_id(),
            scope_kind=scope_kind,
            scope_id=scope_id,
            runtime_user_id=session.user_id,
        )
    }


def _preview_probe_port(parsed) -> int | None:  # noqa: ANN001
    domain_port = app_domain.sandbox_port_from_host(parsed.hostname or "")
    if domain_port is not None:
        return domain_port
    if parsed.port is not None:
        return parsed.port

    first_label = (parsed.hostname or "").split(".", 1)[0].lower()
    if not first_label.endswith("-test"):
        return None
    port_str = first_label.split("-", 1)[0]
    if not port_str.isdigit():
        return None
    port = int(port_str)
    return port if 1 <= port <= 65535 else None


def _session_port_payload(
    session_id: str,
    runtime_user_id: str,
    listening_ports: set[int],
) -> dict[str, Any]:
    scope_kind, scope_id = _app_dev_port_scope(session_id)
    port_pool = get_sandbox_port_pool()
    bindings = port_pool.list_user_block(runtime_user_id)
    leases = get_agent_board_store().list_port_leases(
        host_id=get_host_id(),
        runtime_user_id=runtime_user_id,
    )
    leases_by_port = {lease.host_port: lease for lease in leases}
    ports: list[dict[str, Any]] = []
    for binding in bindings:
        port = binding.host_port
        lease = leases_by_port.get(port)
        current_scope = bool(
            lease and lease.scope_kind == scope_kind and lease.scope_id == scope_id
        )
        listening = port in listening_ports
        if current_scope:
            state = "assigned"
        elif lease is not None:
            state = "occupied"
        elif listening:
            state = "unregistered_listener"
        else:
            state = "available"
        preview_url = (
            _port_lease_url(port, lease.preview_path, session_id)
            if current_scope and lease
            else None
        )
        access_url = None
        if current_scope:
            access_url = preview_url or app_domain.sandbox_port_url(port, session_id)
        ports.append(
            {
                "port": port,
                "state": state,
                "listening": listening,
                # 只对自己的端口给出命令行：快照会进提示词，没必要把同一用户
                # 其他应用的运行细节喂给模型。
                "command": (
                    (lease.last_command or "") if current_scope and lease else ""
                ),
                "preview_url": preview_url,
                "access_url": access_url,
                "via_gateway": app_domain.is_sandbox_port_gateway_url(access_url),
            }
        )
    return {
        "scope": {"kind": scope_kind, "id": scope_id},
        "ports": ports,
    }


def _session_host_ports(session_id: str) -> set[int]:
    ports: set[int] = set()
    for host_port in _session_host_port_map(session_id).values():
        ports.add(host_port)
    return ports


def _session_host_ports_for_user(user_id: str) -> set[int]:
    return {
        binding.host_port
        for binding in get_sandbox_port_pool().list_user_block(user_id)
    }


def _session_host_port_map(session_id: str) -> dict[int, int]:
    ports: dict[int, int] = {}
    try:
        for binding in get_engine().session_manager.read_sandbox_ports(session_id):
            ports[int(binding["container_port"])] = int(binding["host_port"])
    except Exception:
        pass
    return ports


def _probe_local_host_port(host_port: int, path: str = "/") -> bool:
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{host_port}{path}", method="HEAD"
        )
        with internal_urlopen(req, timeout=2) as resp:
            return resp.status < 500
    except Exception:
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{host_port}{path}", method="GET"
            )
            with internal_urlopen(req, timeout=2) as resp:
                return resp.status < 500
        except Exception:
            return False


def _console_is_admin(auth: AuthenticatedUser) -> bool:
    return resolve_admin(get_user_db(), auth)


@router.get("/console/users")
def list_console_users(
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, list[dict[str, Any]]]:
    """List user choices for the admin-only console filter."""
    if not _console_is_admin(auth):
        raise HTTPException(403, "Admin required")
    return {
        "items": [
            {
                "id": user.id,
                "username": user.username,
                "display_name": user.display_name,
            }
            for user in get_user_db().list_users()
        ]
    }


@router.get("/console")
def list_console_sessions(
    run_state: str | None = Query(None),
    target_user_id: str | None = Query(None),
    q: str | None = Query(None),
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """Return the compact, REST-only view used by the lightweight console."""
    requested_state = (
        run_state.strip().lower() or None if isinstance(run_state, str) else None
    )
    search_query = q.strip().lower() or None if isinstance(q, str) else None
    allowed_states = {"running", "live", "stale", "interrupted", "waiting", "completed", "failed"}
    if requested_state is not None and requested_state not in allowed_states:
        raise HTTPException(422, "invalid run_state")
    is_admin = _console_is_admin(auth)
    requested_user_id = (target_user_id or "").strip()
    if requested_user_id and requested_user_id != auth.user_id and not is_admin:
        raise HTTPException(403, "Admin required")
    scope_user_id = (
        None
        if is_admin and requested_user_id == "all"
        else (requested_user_id or auth.user_id)
    )
    engine = get_engine()
    users_by_id = {user.id: user for user in get_user_db().list_users()} if is_admin else {}
    matching_owner_ids: set[str] = set()
    if search_query:
        if is_admin:
            matching_owner_ids = {
                user.id
                for user in users_by_id.values()
                if search_query in " ".join(
                    value
                    for value in (
                        getattr(user, "username", None),
                        getattr(user, "display_name", None),
                    )
                    if isinstance(value, str)
                ).lower()
            }
        elif search_query in auth.username.lower():
            matching_owner_ids.add(auth.user_id)

    live_session_ids = engine.running_chat_session_ids()
    query_kwargs = {
        "user_id": scope_user_id,
        "q": search_query,
        "owner_user_ids": matching_owner_ids,
        "run_state": requested_state,
        "live_session_ids": live_session_ids,
    }
    total = engine.count_console_sessions(**query_kwargs)
    sessions = engine.list_console_sessions(
        **query_kwargs,
        limit=limit,
        offset=offset,
    )
    session_ids = [session.id for session in sessions]
    board_store = get_agent_board_store_optional()
    board_links = (
        {
            linked.session_id: linked
            for linked in board_store.list_session_links(session_ids)
        }
        if board_store is not None
        else {}
    )
    runtime_by_id = {
        binding.session_id: binding
        for binding in get_session_runtime_index().list_by_session_ids(session_ids)
    }

    items: list[dict[str, Any]] = []
    for session in sessions:
        is_live = session.id in live_session_ids
        state = derive_run_state(session.status, is_live=is_live)
        owner = users_by_id.get(session.user_id or "")
        linked = board_links.get(session.id)
        runtime = runtime_by_id.get(session.id)
        item: dict[str, Any] = {
            "id": session.id,
            "intent": session.intent,
            "source": console_source(
                getattr(linked, "session_type", None),
                board_task_id=getattr(linked, "board_task_id", None),
            ),
            "run_state": state,
            "status": session.status.value,
            "created_at": session.created_at,
            "updated_at": session.updated_at,
            "model": getattr(session, "model", None),
            "solution_id": getattr(session, "solution_id", None),
            "runtime_type": getattr(runtime, "runtime_type", None),
            "daemon_id": getattr(runtime, "daemon_id", None),
        }
        if is_admin:
            item["user_id"] = session.user_id
            item["username"] = getattr(owner, "username", None)
            item["display_name"] = getattr(owner, "display_name", None)
        elif session.user_id == auth.user_id:
            item["username"] = auth.username
            item["display_name"] = None
        if is_live:
            item["elapsed_seconds"] = max(
                0.0,
                (
                    datetime.now(session.updated_at.tzinfo) - session.updated_at
                ).total_seconds(),
            )
        items.append(item)
    return {
        "items": items,
        "total": total,
        "limit": limit,
        "offset": offset,
    }


@router.get("")
def list_sessions(
    template_id_prefix: str | None = None,
    solution_id: str | None = Query(None),
    solution_registry_id: str | None = Query(None),
    q: str | None = Query(None),
    limit: int = Query(20, ge=1),
    offset: int = Query(0, ge=0),
    chat_group_id: str | None = Query(None),
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    ensure_user_examples_imported(
        user_id=user_id,
        engine=engine,
        user_db=get_user_db(),
        import_session_zip=import_session_zip,
    )
    normalized_q = (q or "").strip()
    if normalized_q and chat_group_id is not None:
        raise HTTPException(422, "q and chat_group_id cannot be combined")
    hub_solution_id = (solution_registry_id or "").strip()
    if normalized_q and hub_solution_id:
        raise HTTPException(422, "q and solution_registry_id cannot be combined")
    snapshot_solution_id = (solution_id or "").strip()
    snapshot_filter = (
        SolutionManifestIdFilter(snapshot_solution_id) if snapshot_solution_id else None
    )
    formal_solution_ref = None
    if hub_solution_id:
        try:
            formal_solution_ref = solution_ref_from_external_id(
                hub_solution_id,
                builtin_names=BUILTIN_SOLUTION_IDS,
            )
        except SolutionRefError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    if hub_solution_id:
        assert formal_solution_ref is not None
        source_filter = SolutionSourceFilter(formal_solution_ref)
        total = engine.count_sessions(
            user_id=user_id,
            template_id_prefix=template_id_prefix or None,
            solution_filter=source_filter,
            chat_group_id=chat_group_id,
        )
        page = engine.list_sessions(
            user_id=user_id,
            template_id_prefix=template_id_prefix or None,
            limit=limit,
            offset=offset,
            solution_filter=source_filter,
            chat_group_id=chat_group_id,
        )
        return {
            "items": [_session_to_dict(session, user_id) for session in page],
            "total": total,
            "limit": limit,
            "offset": offset,
        }
    if normalized_q:
        result = engine.search_sessions(
            q=normalized_q,
            user_id=user_id,
            template_id_prefix=template_id_prefix or None,
            limit=limit,
            offset=offset,
            solution_filter=snapshot_filter,
        )
        return {
            "items": [_search_hit_to_dict(hit, user_id) for hit in result.hits],
            "total": result.total,
            "limit": limit,
            "offset": offset,
            "content_match_truncated": result.content_match_truncated,
        }
    total = engine.count_sessions(
        user_id=user_id,
        template_id_prefix=template_id_prefix or None,
        solution_filter=snapshot_filter,
        chat_group_id=chat_group_id,
    )
    sessions = engine.list_sessions(
        user_id=user_id,
        template_id_prefix=template_id_prefix or None,
        limit=limit,
        offset=offset,
        solution_filter=snapshot_filter,
        chat_group_id=chat_group_id,
    )
    return {
        "items": [_session_to_dict(session, user_id) for session in sessions],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


def _solution_scope_id(engine: Any, solution: Solution) -> str:
    del engine
    if solution.ref is not None:
        return solution_ref_manifest_id(solution.ref)
    return solution.id


def _available_solution_roles(
    engine: Any, user_id: str, solution: Solution
) -> list[Any]:
    roles = list(getattr(solution, "roles", ()))
    whitelist = get_user_db().get_biz_role_whitelist(
        user_id,
        _solution_scope_id(engine, solution),
    )
    if whitelist is None:
        return roles
    allowed = set(whitelist)
    return [role for role in roles if role.id in allowed]


@dataclass(frozen=True, slots=True)
class _ResolvedSessionSolution:
    session_input: SessionSolutionInput | None
    biz_role_id: str | None
    staged_solution: Solution | None = None


def _session_solution_imports_skills(resolved: _ResolvedSessionSolution) -> bool:
    if resolved.session_input is None or isinstance(
        resolved.session_input, CreateFromSessionSnapshot
    ):
        return False
    package = resolved.staged_solution or getattr(
        resolved.session_input, "solution", None
    )
    if package is None:
        return False
    if getattr(package, "imported_skills", ()):
        return True
    role_id = resolved.biz_role_id or "default"
    return any(
        role.id == role_id and getattr(role, "imported_skills", ())
        for role in package.roles
    )


async def _release_staged_solution(engine: Any, solution: Solution | None) -> None:
    if solution is None:
        return
    release = getattr(engine, "release_staged_solution", None)
    if callable(release):
        await asyncio.to_thread(release, solution)


def _validate_formal_solution_role(
    engine: Any,
    user_id: str,
    solution: Solution,
    requested_role_id: str | None,
) -> str | None:
    available_roles = _available_solution_roles(engine, user_id, solution)
    if not available_roles:
        raise HTTPException(403, "当前 Solution 没有可用角色")
    if requested_role_id is None and len(available_roles) == 1:
        return available_roles[0].id
    if requested_role_id is None:
        raise HTTPException(422, "当前 Solution 必须填写 biz_role_id")
    if requested_role_id not in {role.id for role in available_roles}:
        raise HTTPException(403, "当前用户无权使用该角色")
    return requested_role_id


def _validate_snapshot_solution_role(
    solution: Solution,
    requested_role_id: str | None,
) -> str | None:
    roles = list(getattr(solution, "roles", ()))
    available_role_ids = {role.id for role in roles}
    if roles and requested_role_id is None and len(roles) == 1:
        return roles[0].id
    if roles and requested_role_id is None:
        raise HTTPException(422, "当前 Solution 必须填写 biz_role_id")
    if (
        requested_role_id is not None
        and available_role_ids
        and requested_role_id not in available_role_ids
    ):
        raise HTTPException(422, "当前 Solution 中不存在该角色")
    return requested_role_id


async def _resolve_session_solution_input(
    engine: Any,
    body: CreateSessionRequest,
    user_id: str,
) -> _ResolvedSessionSolution:
    """Resolve one explicit Engine input and the BizRole validated for that input."""
    solution_ref = _create_request_solution_ref(
        body,
        builtin_names=BUILTIN_SOLUTION_IDS,
    )
    requested_role_id = body.biz_role_id

    if body.solution_snapshot_session_id:
        source_session = engine.get_session(body.solution_snapshot_session_id)
        if source_session is None or source_session.user_id != user_id:
            raise HTTPException(404, "用于复制方案的会话不存在")
        session_input = await asyncio.to_thread(
            engine.get_session_solution_snapshot,
            body.solution_snapshot_session_id,
        )
        if session_input is None:
            raise HTTPException(422, "来源会话没有可复制的 Solution")
        role_id = _validate_snapshot_solution_role(
            session_input.solution,
            (
                requested_role_id
                if requested_role_id is not None
                else source_session.biz_role_id
            ),
        )
        return _ResolvedSessionSolution(session_input, role_id)

    if body.session_solution_asset_id:
        solution = engine.session_asset_store.load_solution(
            user_id,
            body.session_solution_asset_id,
        )
        role_id = _validate_snapshot_solution_role(solution, requested_role_id)
        return _ResolvedSessionSolution(
            CreateWithSolutionPackage(
                solution=solution,
                solution_identity=SessionSolutionIdentity.from_snapshot(solution.id),
            ),
            role_id,
        )

    if solution_ref is None:
        return _ResolvedSessionSolution(None, requested_role_id)

    resolve_latest = getattr(engine, "solution_for_new_session", None)
    if callable(resolve_latest):
        solution, is_builtin_solution = cast(
            tuple[Solution, bool],
            await asyncio.to_thread(resolve_latest, solution_ref),
        )
        should_resolve_in_engine = is_builtin_solution
    else:
        solution = engine.solution_registry.get(solution_ref.name)
        # Lightweight embedded Engines resolve the formal ref during create_session.
        should_resolve_in_engine = True
    staged_solution = (
        solution if callable(resolve_latest) and not should_resolve_in_engine else None
    )
    try:
        role_id = _validate_formal_solution_role(
            engine,
            user_id,
            solution,
            requested_role_id,
        )
        if should_resolve_in_engine:
            return _ResolvedSessionSolution(
                CreateWithLatestSolution(solution_ref),
                role_id,
            )
        return _ResolvedSessionSolution(
            CreateWithSolutionPackage(
                solution=solution,
                solution_identity=SessionSolutionIdentity.from_source_ref(solution_ref),
            ),
            role_id,
            staged_solution=staged_solution,
        )
    except Exception:
        await _release_staged_solution(engine, staged_solution)
        raise


def _validate_group_runtime(group_id: str | None, runtime_type: str) -> None:
    if group_id is not None and runtime_type != "sandbox":
        raise HTTPException(409, "共享分组仅支持沙盒会话")


def _resolve_create_runtime(
    body: CreateSessionRequest, user_id: str
) -> tuple[str, str | None, str | None]:
    runtime_type = body.runtime_type
    runtime_daemon_id = body.daemon_id
    runtime_agent_id = body.agent_runtime_id
    if runtime_type is None:
        pref = get_user_db().get_preference(user_id, "runtime.default")
        if pref and pref.startswith("dmi_"):
            runtime_type = "daemon"
            runtime_daemon_id = pref
        elif (native_selection := parse_native_runtime_selection(pref)) is not None:
            runtime_type = "native"
            runtime_daemon_id, runtime_agent_id = native_selection
        else:
            runtime_type = "sandbox"
    if runtime_type not in {"sandbox", "daemon", "native"}:
        raise HTTPException(422, "runtime_type 必须是 sandbox、daemon 或 native")
    if runtime_type == "native" and (body.mcp_sources or body.skip_confirmations):
        raise HTTPException(422, "原生运行环境暂不支持会话 MCP 或免确认策略")
    _validate_group_runtime(body.chat_group_id, runtime_type)
    return runtime_type, runtime_daemon_id, runtime_agent_id


def _base_create_kwargs(body: CreateSessionRequest, user_id: str, model: Any) -> dict[str, Any]:
    return {
        "user_id": user_id,
        "model": model,
        "enable_thinking": body.enable_thinking,
        "primary_skill_id": body.primary_skill_id,
        "session_env": _validate_session_env(body.env) if body.env is not None else None,
        "disable_tools": body.disable_tools,
        "mcp_sources": [source.model_dump() for source in body.mcp_sources],
        "skip_confirmations": body.skip_confirmations,
        "compaction_ratio": body.compaction_ratio,
        "chat_group_id": body.chat_group_id,
    }


@router.post("")
async def create_session(
    body: CreateSessionRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_id = auth.user_id
    engine = get_engine()
    if body.chat_group_id is not None:
        group_store = getattr(engine, "_chat_group_store", None)
        if group_store is None or await asyncio.to_thread(
            group_store.get, body.chat_group_id, user_id
        ) is None:
            raise HTTPException(404, "聊天分组不存在")

    async def _create_off_loop(*args: Any, **kwargs: Any) -> Any:
        """Finish a worker-thread create even if request cancellation arrives."""
        task = asyncio.create_task(asyncio.to_thread(engine.create_session, *args, **kwargs))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            # Cancelling to_thread leaves its worker running. Await it before cleanup so
            # staged solutions are not released while the worker still uses them.
            return await asyncio.shield(task)
    staged_solution: Solution | None = None
    try:
        default_resolver = getattr(engine, "resolve_default_model", None)
        selected_model = (
            await asyncio.to_thread(default_resolver, user_id)
            if callable(default_resolver)
            else None
        )
        if isinstance(body.model, str) and body.model.strip():
            selected_model = await asyncio.to_thread(
                validate_model_selection, body.model, user_id
            )
        resolved_solution = await _resolve_session_solution_input(
            engine,
            body,
            user_id,
        )
        staged_solution = resolved_solution.staged_solution
        template_id = body.template_id
        create_kwargs = _base_create_kwargs(body, user_id, selected_model)
        if resolved_solution.session_input is not None:
            create_kwargs["solution_input"] = resolved_solution.session_input
        if _session_solution_imports_skills(resolved_solution):
            create_kwargs["registry_token"] = await _registry_token(auth)
        memory_enabled = body.memory_enabled
        if memory_enabled is None:
            pref = get_user_db().get_preference(user_id, "memory.enabled")
            memory_enabled = pref != "false"
        create_kwargs["memory_enabled"] = memory_enabled
        if resolved_solution.biz_role_id is not None:
            create_kwargs["biz_role_id"] = resolved_solution.biz_role_id
        if template_id is not None:
            create_kwargs["template_id"] = template_id
        port_pool = get_sandbox_port_pool()

        def _ensure_user_sandbox_ports(sid: str, workspace: Path) -> None:
            del sid, workspace
            port_pool.ensure_user_block(user_id)

        create_kwargs["pre_init_hook"] = _ensure_user_sandbox_ports

        # Runtime 绑定
        runtime_type, runtime_daemon_id, runtime_agent_id = _resolve_create_runtime(
            body, user_id
        )
        session_depth = guard_session_creation(engine, user_id, body, runtime_type)
        if body.mcp_sources:
            try:
                create_kwargs["mcp_catalog"] = await discover_session_mcp_catalog(
                    create_kwargs["mcp_sources"]
                )
            except ValueError as exc:
                raise HTTPException(502, str(exc)) from exc
        if is_daemon_backed(runtime_type):
            if not runtime_daemon_id:
                raise HTTPException(
                    422, "daemon_id is required when runtime_type is daemon or native"
                )
            daemon_store = get_daemon_store()
            inst = daemon_store.get_instance(runtime_daemon_id)
            if inst is None or inst.user_id != user_id:
                raise HTTPException(404, "daemon 实例不存在")
            daemon_registry = get_daemon_registry()
            if not daemon_registry.is_online(runtime_daemon_id):
                raise HTTPException(409, f"daemon「{inst.label}」当前离线，请先启动")
            if runtime_type == "native":
                if not runtime_agent_id:
                    raise HTTPException(
                        422, "agent_runtime_id is required when runtime_type=native"
                    )
                runtime_row = next(
                    (
                        item
                        for item in inst.agent_runtimes
                        if item.get("id") == runtime_agent_id
                    ),
                    None,
                )
                if runtime_row is None or runtime_row.get("status") not in {
                    "ready",
                    "available",
                }:
                    raise HTTPException(409, "所选智能体当前不可用，请刷新运行时列表")

        if is_daemon_backed(runtime_type) and runtime_daemon_id:
            create_kwargs["sandbox_version"] = None
            session_id = short_session_id()
            registry = get_daemon_registry()
            workspace_path: str | None = None
            session_created = False
            try:
                rpc_result = await registry.send_request(
                    runtime_daemon_id,
                    "init_session",
                    {"session_id": session_id},
                    timeout=10,
                )
                if not rpc_result.get("ok"):
                    error = rpc_result.get("error") or "daemon 初始化会话失败"
                    raise HTTPException(502, str(error))
                result = rpc_result.get("result")
                if not isinstance(result, dict) or not result.get("workspace_path"):
                    raise HTTPException(502, "daemon 未返回会话工作目录")
                workspace_path = str(result["workspace_path"])
                provider_thread_id: str | None = None
                def _bind_daemon_runtime(
                    created_session_id: str,
                    _workspace: Path,
                ) -> None:
                    get_session_runtime_index().bind(
                        session_id=created_session_id,
                        runtime_type=runtime_type,
                        daemon_id=runtime_daemon_id,
                        agent_runtime_id=runtime_agent_id,
                        provider_thread_id=provider_thread_id,
                        blade_home=workspace_path,
                    )

                session_id = await _create_off_loop(
                    body.intent,
                    **create_kwargs,
                    session_id=session_id,
                    workspace_path=workspace_path,
                    materialize_workspace=False,
                    pre_workspace_hook=_bind_daemon_runtime,
                    defer_solution_init=True,
                )
                session_created = True
                scoped_runtime = await scope_daemon_session(ProjectRuntime(
                    runtime_type=runtime_type,
                    home_path=daemon_session_home(workspace_path),
                    daemon_id=runtime_daemon_id,
                    agent_runtime_id=runtime_agent_id,
                    daemon_os=inst.os,
                ), session_id)
                if runtime_type == "native":
                    native_payload = await daemon_request(scoped_runtime, "native_session_init", {
                        "session_id": session_id, "runtime_id": runtime_agent_id, "cwd": workspace_path,
                    }, timeout=45)
                    if not isinstance(native_payload, dict) or not native_payload.get("thread_id"):
                        raise HTTPException(502, "Codex 未返回 thread_id")
                    get_session_runtime_index().update_provider_thread(session_id, str(native_payload["thread_id"]))
                await materialize_daemon_session_assets(engine, session_id, scoped_runtime)
            except BaseException as exc:
                rollback_complete = not session_created
                if session_created:
                    try:
                        rollback_complete = await engine.delete_session_async(session_id)
                    except Exception:
                        log.warning(
                            "failed to roll back daemon session record",
                            exc_info=True,
                        )
                try:
                    if workspace_path is not None and rollback_complete:
                        await registry.send_request(
                            runtime_daemon_id,
                            "remove_directory",
                            {"path": workspace_path},
                            timeout=30,
                        )
                except Exception:
                    log.warning(
                        "failed to clean daemon workspace after session creation error",
                        exc_info=True,
                    )
                if isinstance(exc, (HTTPException, SolutionInitFailed, asyncio.CancelledError)):
                    raise
                raise HTTPException(502, f"daemon 初始化会话失败: {exc}") from exc
        else:
            await engine.ensure_user_home_async(user_id)
            session_id = await _create_off_loop(body.intent, **create_kwargs)
            try:
                get_session_runtime_index().bind(
                    session_id=session_id,
                    runtime_type="sandbox",
                )
            except Exception as exc:
                log.warning("session_runtime bind failed: %s", exc)
        if runtime_type == "sandbox":
            record_sandbox_session(engine, session_id, body.parent_session_id, session_depth)
    except RemoteSolutionManifestError as exc:
        log.warning(
            "invalid remote solution manifest while creating session: registry_id=%s",
            exc.registry_id,
        )
        raise HTTPException(422, exc.user_message) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    except SolutionInitFailed as exc:
        log.warning("solution init failed while creating session: %s", exc)
        raise HTTPException(422, exc.user_message) from exc
    except SolutionNotFound as exc:
        raise HTTPException(422, str(exc)) from exc
    except CorruptedSessionError as exc:
        raise HTTPException(409, str(exc)) from exc
    except SessionAssetError as exc:
        raise HTTPException(getattr(exc, "status_code", 400), str(exc)) from exc
    except SandboxPortPoolExhausted as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        # engine 抛 ValueError 主要场景：primary_skill_id 不在 registry
        raise HTTPException(422, str(exc)) from exc
    finally:
        await _release_staged_solution(engine, staged_solution)

    await broadcast_user_session_created(user_id, session_id)

    return {"session_id": session_id}


@router.get("/{session_id}/solution-files/{file_path:path}")
def get_session_solution_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
) -> PlainTextResponse:
    """从会话自己的 Solution 快照读取运行期配置文件。"""
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    solution = engine.get_session_solution(session_id)
    if solution is None:
        raise HTTPException(404, "找不到会话的 Solution")
    candidate = Path(file_path)
    if candidate.is_absolute():
        raise HTTPException(422, "Solution 文件路径必须是相对路径")
    resolved = (solution.source_dir / candidate).resolve()
    try:
        relative_path = resolved.relative_to(solution.source_dir.resolve()).as_posix()
    except ValueError as exc:
        raise HTTPException(
            422, "Solution 文件路径不能超出 Solution 目录"
        ) from exc
    if getattr(session, "user_id", None) != user_id:
        navigation_path = "workspace-nav.json"
        solution_data = getattr(solution, "data", None)
        if isinstance(solution_data, dict):
            navigation = solution_data.get("navigation")
            if isinstance(navigation, dict):
                configured_path = navigation.get("path")
                if isinstance(configured_path, str) and configured_path.strip():
                    navigation_path = configured_path.strip()

        public_paths = {"ui.json"}
        configured_navigation = (solution.source_dir / navigation_path).resolve()
        try:
            public_paths.add(
                configured_navigation.relative_to(
                    solution.source_dir.resolve()
                ).as_posix()
            )
        except ValueError:
            pass
        if relative_path not in public_paths:
            raise HTTPException(403, "无权访问该文件")
    if not resolved.is_file():
        raise HTTPException(404, f"找不到 Solution 文件：{file_path}")
    media_type = "application/json" if resolved.suffix == ".json" else "text/plain"
    return PlainTextResponse(
        resolved.read_text(encoding="utf-8"), media_type=media_type
    )


@router.post("/{session_id}/resume")
async def resume_session_rest(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """Resume a stale/interrupted session in the background."""
    engine = get_engine()
    session = _get_session_or_404(engine, session_id)
    if session.user_id != auth.user_id and not _console_is_admin(auth):
        raise HTTPException(403, "Access denied")
    background = get_background_sessions().get(session_id)
    if engine.has_running_chat(session_id) or (
        background is not None and not background.done()
    ):
        raise HTTPException(409, "会话正在运行")
    run_state = derive_run_state(session.status, is_live=False)
    if run_state not in {"stale", "interrupted"}:
        raise HTTPException(409, "只能继续未在运行或已中断的会话")

    board_store = get_agent_board_store_optional()
    linked = None
    if board_store is not None:
        for project in board_store.list_all_projects():
            for item in board_store.list_sessions(project.id):
                if item.session_id == session_id:
                    linked = (project, item)
                    break
            if linked is not None:
                break
    recovery_message = "<system-reminder>服务已恢复，请从当前历史和工作目录继续未完成的工作。</system-reminder>"

    if linked is not None and linked[1].board_task_id is not None:
        board_store_for_task = board_store
        if board_store_for_task is None:
            raise HTTPException(409, "看板存储不可用")
        project, board_session = linked
        board_task_id = board_session.board_task_id
        if board_task_id is None:
            raise HTTPException(409, "看板任务不存在")
        task = board_store_for_task.get_task(board_task_id, project.id)
        run = (
            board_store_for_task.get_active_task_run(task.id, project.id)
            if task is not None
            else None
        )
        if task is None or run is None or not run.session_id:
            raise HTTPException(409, "看板任务没有可恢复的执行记录")
        from ._agent_board_runtime_binding import project_runtime
        from ._agent_board_task_runs import _start_run_background

        runtime = await project_runtime(project.id, project.user_id)
        await _start_run_background(
            task=task,
            run=run,
            runtime=runtime,
            initialize_solution=False,
            recovery_message=recovery_message,
        )
        return {"status": "resumed", "source": "board_task"}

    sio = get_socketio_server()
    bridge = create_socket_bridge(sio, engine, session_id)
    token = await _registry_token(auth)

    async def _run(capacity_release) -> None:
        try:
            await engine._chat(
                session_id,
                recovery_message,
                _operation_reserved=True,
                _capacity_release=capacity_release,
                event_handler=bridge,
                registry_token=token,
            )
            pending_title = engine.take_pending_session_title(session_id)
            pending_memory = engine.take_pending_memory_extraction(session_id)
            new_intent = await engine.finalize_pending_session_title(
                session_id, pending_title
            )
            if isinstance(new_intent, str) and new_intent.strip():
                from blade_agent.server.socketio_chat_handlers import (
                    _broadcast_session_intent_updated,
                )

                await _broadcast_session_intent_updated(
                    sio, engine, session_id, new_intent
                )
            await engine.finalize_pending_memory_extraction(session_id, pending_memory)
        except asyncio.CancelledError:
            engine.stop(session_id)
            raise
        finally:
            await engine.release_session_runtime_after_chat(session_id)
            get_background_sessions().pop(session_id, None)

    ready = asyncio.get_running_loop().create_future()

    async def _run_reserved() -> None:
        try:
            with engine._chat_operation(session_id):
                async with engine._chat_capacity(session_id) as capacity_release:
                    ready.set_result(None)
                    await _run(capacity_release)
        except Exception as exc:
            if not ready.done():
                ready.set_exception(exc)
            else:
                log.exception("session resume failed: %s", session_id)
        finally:
            if get_background_sessions().get(session_id) is asyncio.current_task():
                get_background_sessions().pop(session_id, None)

    task = asyncio.create_task(_run_reserved(), name=f"session-resume:{session_id}")
    get_background_sessions()[session_id] = task

    def settle_cancelled_start(done_task):
        if not ready.done() and done_task.cancelled():
            ready.set_exception(RuntimeError("会话启动已取消，请重试"))

    task.add_done_callback(settle_cancelled_start)
    try:
        await asyncio.shield(ready)
    except asyncio.CancelledError:
        ready.cancel()
        task.cancel()
        raise
    except (RuntimeError, ValueError) as exc:
        get_background_sessions().pop(session_id, None)
        raise HTTPException(409, str(exc)) from exc
    return {"status": "resumed", "source": "chat"}


@router.post("/{session_id}/stop")
async def stop_session_rest(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """Stop a session without requiring a chat Socket.IO connection."""
    engine = get_engine()
    session = _get_session_or_404(engine, session_id)
    if session.user_id != auth.user_id and not _console_is_admin(auth):
        raise HTTPException(403, "Access denied")
    from blade_agent.server.socketio_handlers import stop_session

    result = await stop_session(
        session_id,
        sio=get_socketio_server(),
    )
    # A DB running row without a live task is a stale run. Converge it while
    # keeping the endpoint idempotent for already terminal sessions.
    if result.get("status") in {"idle", "done"} and session.status in {
        SessionStatus.CREATED,
        SessionStatus.RUNNING,
    }:
        engine.session_manager.index.update_status(
            session_id, SessionStatus.INTERRUPTED
        )
        return {"status": "not_running"}
    return result


@router.get("/{session_id}")
async def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    # Session detail performs filesystem reads (snapshots/preview metadata). Keep all
    # synchronous work off the event-loop so a slow disk cannot stall other sessions.
    def _read_detail() -> dict[str, Any]:
        engine = get_engine()
        session = _get_readable_session(engine, session_id, user_id)
        detail = _session_to_dict(session, user_id, include_env=True)
        detail["solution"] = _session_solution_subset(engine, session, user_id)
        detail["primary_skill_snapshot"] = engine.session_manager.read_primary_skill_snapshot(
            session_id,
        )
        if detail["viewer_role"] == "owner":
            detail["session_setup"] = engine.session_manager.read_session_setup_snapshot(
                session_id
            )
        else:
            detail["session_setup"] = None
        if session.solution_id == "app-dev":
            detail["preview_url"] = _registered_app_dev_preview_url(
                session_id, session.user_id
            )
        elif detail["viewer_role"] == "owner":
            detail["preview_url"] = engine.session_manager.read_preview_url(session_id)
        else:
            detail["preview_url"] = None
        return detail

    return await asyncio.to_thread(_read_detail)


@router.get("/{session_id}/mcp-sources")
async def get_session_mcp_sources(session_id: str, user_id: str = Depends(get_current_user_id)):
    def read() -> list[dict[str, Any]]:
        engine = get_engine()
        session = _get_session_or_404(engine, session_id)
        if session.user_id != user_id:
            raise HTTPException(403, "Access denied")
        return engine.session_manager.read_mcp_sources(session_id)

    return await asyncio.to_thread(read)


@router.put("/{session_id}/mcp-sources/{source_id}/credential")
async def update_session_mcp_credential(
    session_id: str,
    source_id: str,
    body: McpCredentialUpdate,
    user_id: str = Depends(get_current_user_id),
):
    def update() -> dict[str, bool]:
        engine = get_engine()
        session = _get_session_or_404(engine, session_id)
        if session.user_id != user_id:
            raise HTTPException(403, "Access denied")
        try:
            engine.session_manager.replace_mcp_credential(session_id, source_id, body.bearer_token)
        except KeyError:
            raise HTTPException(404, "MCP 来源不存在") from None
        return {"configured": bool(body.bearer_token)}

    return await asyncio.to_thread(update)


@router.put("/{session_id}/channel-context")
async def update_session_channel_context(
    session_id: str,
    body: ChannelContextUpdate,
    user_id: str = Depends(get_current_user_id),
):
    def update() -> dict[str, bool]:
        engine = get_engine()
        session = _get_session_or_404(engine, session_id)
        if session.user_id != user_id:
            raise HTTPException(403, "Access denied")
        try:
            engine.session_manager.write_channel_context(session_id, body.client_request_id, body.context)
        except KeyError:
            raise HTTPException(404, "Session not found") from None
        except ChannelContextLimitError as exc:
            raise HTTPException(429, str(exc)) from exc
        return {"configured": body.context is not None}

    return await asyncio.to_thread(update)


@router.post("/{session_id}/refresh")
async def refresh_session(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    """Reload the capabilities fixed at creation: MCP tool catalogs and skills.

    Channel adapters call this after they add tools, so existing sessions get
    them from the next run without losing history.
    """
    engine = get_engine()

    def read_sources() -> list[dict[str, Any]]:
        session = _get_session_or_404(engine, session_id)
        if session.user_id != user_id:
            raise HTTPException(403, "Access denied")
        return engine.session_manager.read_mcp_sources(session_id, include_credentials=True)

    sources = await asyncio.to_thread(read_sources)
    if sources:
        try:
            catalog = await discover_session_mcp_catalog(sources)
        except ValueError as exc:
            raise HTTPException(502, str(exc)) from exc
        try:
            await asyncio.to_thread(engine.session_manager.replace_mcp_catalog, session_id, catalog)
        except KeyError:
            raise HTTPException(404, "Session not found") from None
    skills = await asyncio.to_thread(engine.resync_session_skills, session_id)
    return {"mcp_sources": len(sources), "skills": skills}


@router.get("/{session_id}/ports")
async def list_session_ports(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    session = await run_in_threadpool(_require_app_dev_owner, session_id, user_id)
    await run_in_threadpool(
        _ensure_session_port_bindings,
        session_id,
        session.user_id,
    )
    listeners = await _sandbox_listeners(session_id)
    await run_in_threadpool(
        _sync_port_observations,
        session_id,
        session.user_id,
        listeners,
    )
    return await run_in_threadpool(
        _session_port_payload,
        session_id,
        session.user_id,
        {listener.port for listener in listeners},
    )


def _port_owner_scopes(
    session_id: str,
    runtime_user_id: str,
) -> tuple[PortScope, ...]:
    """能持有端口的应用，以及各自的工作目录。

    项目的工作目录来自项目本身；还没登记成项目的会话用它自己的工作目录。别的会话
    不参与匹配——那些会话自己读取端口现状时会记录自己的归属。

    用 list_for_member 而不是 list_for_user：项目会话不限于创建者，成员在别人建的
    项目下开会话时，scope 就是那个项目。只查自己创建的项目会让成员的端口一个候选
    都匹配不上，归属判定对他们完全失效。
    """
    scopes = [
        PortScope(
            kind="project",
            id=str(project.id),
            workspace=str(getattr(project, "workspace_path", "") or ""),
        )
        for project in get_agent_board_store().list_for_member(runtime_user_id)
    ]
    scope_kind, scope_id = _app_dev_port_scope(session_id)
    if scope_kind == "session":
        session = get_engine().session_manager.index.get(session_id)
        workspace = str(getattr(session, "workspace_path", "") or "")
        if workspace:
            scopes.append(
                PortScope(kind="session", id=str(scope_id), workspace=workspace)
            )
    return tuple(scopes)


def _sync_port_observations(
    session_id: str,
    runtime_user_id: str,
    listeners: Sequence[PortListener],
) -> None:
    """把沙盒里看到的情况写回端口记录：谁在跑、跑的是什么、属于哪个应用。

    沙盒按用户共享，一次探测就覆盖这个用户的全部服务，所以按用户同步。
    """
    observations = observe_port_owners(
        listeners,
        _port_owner_scopes(session_id, runtime_user_id),
    )
    get_agent_board_store().sync_port_observations(
        host_id=get_host_id(),
        runtime_user_id=runtime_user_id,
        managed_ports=_session_host_ports_for_user(runtime_user_id),
        observations=observations,
    )


def _app_dev_port_probe_sessions() -> dict[str, str]:
    """Collect one sandbox session per user; all database reads stay off-loop."""
    engine = get_engine()
    sessions_by_user: dict[str, str] = {}
    candidates = [
        session
        for session in engine.session_manager.index.list_all(
            solution_filter=SolutionManifestIdFilter("app-dev")
        )
        if session.solution_id == "app-dev"
    ]
    bindings = {
        binding.session_id: binding
        for binding in get_session_runtime_index().list_by_session_ids(
            [session.id for session in candidates]
        )
    }
    for session in candidates:
        binding = bindings.get(session.id)
        if binding is not None and is_daemon_backed(binding.runtime_type):
            continue
        sessions_by_user.setdefault(session.user_id, session.id)
    return sessions_by_user


async def reconcile_app_dev_port_leases() -> None:
    """Probe existing app-dev sandboxes and reclaim long-idle port leases.

    Port leases are user-scoped while a user may have several app-dev sessions.
    A failed probe is treated as unknown and left occupied. The background task
    must never start an idle container or reclaim a live service.
    """
    sessions_by_user = await asyncio.to_thread(_app_dev_port_probe_sessions)

    store = get_agent_board_store()
    for runtime_user_id, session_id in sessions_by_user.items():
        try:
            runtime = await asyncio.to_thread(
                get_engine()._execution_runtime.runtime_for_session, session_id
            )
            probe = getattr(runtime.sandbox.provider, "probe_existing_container", None)
            if not callable(probe):
                continue
            probe_state, result = await cast(Any, probe)(
                LISTENER_PROBE_COMMAND,
                cwd=".",
                env={"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"},
            )
            if probe_state == "unknown":
                continue
            listeners = () if probe_state == "stopped" else parse_listener_probe(
                result.output if result is not None else ""
            )
            if listeners is None:
                continue
            await asyncio.to_thread(
                _sync_port_observations,
                session_id,
                runtime_user_id,
                listeners,
            )
            reclaimed = await asyncio.to_thread(
                store.reclaim_idle_port_leases,
                host_id=get_host_id(),
                runtime_user_id=runtime_user_id,
                listening_ports={listener.port for listener in listeners},
            )
            if reclaimed:
                log.info(
                    "periodic app-dev port reconciliation reclaimed %d lease(s) for %s",
                    len(reclaimed),
                    runtime_user_id,
                )
        except Exception:  # noqa: BLE001 — one user's probe must not block others
            log.debug(
                "periodic app-dev port reconciliation failed for %s",
                runtime_user_id,
                exc_info=True,
            )


def _ensure_session_port_bindings(
    session_id: str,
    runtime_user_id: str,
):
    port_pool = get_sandbox_port_pool()
    bindings = port_pool.list_user_block(runtime_user_id)
    if bindings:
        return bindings
    bindings = port_pool.ensure_user_block(runtime_user_id)
    drop = getattr(get_engine()._execution_runtime, "drop_cached_runtime", None)
    if callable(drop):
        drop(session_id)
    return bindings


def _acquire_session_port_sync(
    session_id: str,
    runtime_user_id: str,
    listeners: Sequence[PortListener],
) -> Any:
    engine = get_engine()
    _get_owned_session(engine, session_id, runtime_user_id)
    bindings = _ensure_session_port_bindings(session_id, runtime_user_id)
    scope_kind, scope_id = _app_dev_port_scope(session_id)
    store = get_agent_board_store()
    listening_ports = {listener.port for listener in listeners}
    # 先按当前监听情况归还早已停掉的服务端口，再分配。否则停用的应用会一直
    # 占着名额，直到十个端口全部用完才回收一个。调用方必须已经同步过观测结果。
    reclaimed = store.reclaim_idle_port_leases(
        host_id=get_host_id(),
        runtime_user_id=runtime_user_id,
        listening_ports=listening_ports,
        keep_scope=(scope_kind, str(scope_id)),
    )
    if reclaimed:
        log.info(
            "reclaimed idle app dev ports for %s: %s",
            runtime_user_id,
            ", ".join(
                f"{item.host_port}({item.last_command or '未知'})" for item in reclaimed
            ),
        )
    lease = store.acquire_port_lease(
        host_id=get_host_id(),
        scope_kind=scope_kind,
        scope_id=scope_id,
        runtime_user_id=runtime_user_id,
        candidate_ports=[binding.host_port for binding in bindings],
        listening_ports=listening_ports,
    )
    try:
        _get_owned_session(engine, session_id, runtime_user_id)
    except HTTPException:
        if scope_kind == "session":
            store.delete_session_port_leases(
                host_id=get_host_id(),
                session_id=session_id,
                runtime_user_id=runtime_user_id,
            )
        else:
            store.delete_port_lease(
                host_id=get_host_id(),
                lease_id=lease.id,
                runtime_user_id=runtime_user_id,
            )
        raise
    final_scope_kind, final_scope_id = _app_dev_port_scope(session_id)
    if (scope_kind, str(scope_id)) == (final_scope_kind, str(final_scope_id)):
        return lease
    if scope_kind == "session" and final_scope_kind == "project":
        # 端口不变，只改归属，碰不上端口唯一约束，所以这里不需要冲突处理。
        store.transfer_session_port_leases_to_project(
            host_id=get_host_id(),
            session_id=session_id,
            project_id=int(final_scope_id),
            runtime_user_id=runtime_user_id,
        )
        return lease
    store.delete_port_lease(
        host_id=get_host_id(),
        lease_id=lease.id,
        runtime_user_id=runtime_user_id,
    )
    raise HTTPException(409, "项目挂载状态已变化；请重新申请端口")


def _held_port_summaries(
    session_id: str,
    runtime_user_id: str,
    exclude_port: int,
) -> list[dict[str, Any]]:
    scope_kind, scope_id = _app_dev_port_scope(session_id)
    return [
        {"port": lease.host_port, "command": lease.last_command or ""}
        for lease in get_agent_board_store().list_scope_port_leases(
            host_id=get_host_id(),
            scope_kind=scope_kind,
            scope_id=scope_id,
            runtime_user_id=runtime_user_id,
        )
        if lease.host_port != exclude_port
    ]


@router.post("/{session_id}/ports/acquire")
async def acquire_session_port(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    session = await run_in_threadpool(_require_app_dev_owner, session_id, user_id)
    await run_in_threadpool(
        _ensure_session_port_bindings,
        session_id,
        session.user_id,
    )
    listeners = await _sandbox_listeners(session_id)
    await run_in_threadpool(
        _sync_port_observations,
        session_id,
        session.user_id,
        listeners,
    )
    try:
        lease = await run_in_threadpool(
            _acquire_session_port_sync,
            session_id,
            session.user_id,
            listeners,
        )
    except PortLeaseExhaustedError as exc:
        raise HTTPException(
            409,
            "没有可安全分配的端口；请停止不再使用的服务并归还它的端口后重试",
        ) from exc
    # 配了对外域名就用域名地址(nginx 反代到沙盒端口);没配则维持原来「从请求头
    # 推导的 {HOST}:port」行为,离线部署无感。
    access_url = app_domain.sandbox_port_url(lease.host_port, session_id)
    if access_url is None:
        access_host = get_session_access_host_store().get(session_id)
        access_url = (
            f"{access_host.scheme}://{access_host.host}:{lease.host_port}"
            if access_host is not None
            else None
        )
    held = await run_in_threadpool(
        _held_port_summaries,
        session_id,
        session.user_id,
        lease.host_port,
    )
    # 沙盒里服务监听的端口号和 host_port 一致，所以智能体在沙盒内自测就用回环地址。
    # 它和给用户的访问地址是两个用途：回环地址只在沙盒里可达，对外地址由平台按当前
    # 环境算好，智能体不该自己拼。
    local_url = f"http://127.0.0.1:{lease.host_port}"
    message = f"这个应用可以使用端口 {lease.host_port}。"
    if access_url:
        message += (
            f"给用户看的访问地址是 {access_url}，它由平台按当前环境算好；"
            "交给用户和 blade ui --url 都用它，不要自己拼 host:port。"
        )
    else:
        message += "平台暂时算不出对外访问地址，按角色提示里没有访问地址时的说明处理。"
    message += (
        f"你自己在沙盒里用浏览器或 curl 自测时用 {local_url}，"
        "这个地址只在沙盒内可达，不要发给用户。"
    )
    if held:
        # 智能体想重启已有服务时也可能来申请。把它已经持有的端口摆出来，让它
        # 自己判断该复用哪个，而不是拿着新端口把老服务再起一份。
        running = "；".join(
            f"{item['port']}（{item['command'] or '暂无运行记录'}）" for item in held
        )
        message += f"这个应用已经持有：{running}。要重启其中某个服务就直接用它的端口。"
    return {
        "port": lease.host_port,
        "access_url": access_url,
        "via_gateway": app_domain.is_sandbox_port_gateway_url(access_url),
        "local_url": local_url,
        "held_ports": held,
        "message": message,
    }


def _release_session_port_sync(
    session_id: str,
    runtime_user_id: str,
    host_port: int,
    listening_ports: set[int],
) -> dict[str, Any]:
    engine = get_engine()
    _get_owned_session(engine, session_id, runtime_user_id)
    scope_kind, scope_id = _app_dev_port_scope(session_id)
    store = get_agent_board_store()
    if host_port in listening_ports:
        raise HTTPException(
            409,
            f"端口 {host_port} 上还有服务在运行；请先停止它再归还端口",
        )
    released = store.release_port_lease(
        host_id=get_host_id(),
        scope_kind=scope_kind,
        scope_id=scope_id,
        runtime_user_id=runtime_user_id,
        host_port=host_port,
    )
    if released is None:
        raise HTTPException(404, f"端口 {host_port} 不属于当前应用")
    return {
        "port": released.host_port,
        "message": (f"已归还端口 {released.host_port}，它现在可以被其他应用申请。"),
    }


@router.delete("/{session_id}/ports/{host_port}")
async def release_session_port(
    session_id: str,
    host_port: int,
    user_id: str = Depends(get_current_user_id),
):
    session = await run_in_threadpool(_require_app_dev_owner, session_id, user_id)
    listeners = await _sandbox_listeners(session_id)
    await run_in_threadpool(
        _sync_port_observations,
        session_id,
        session.user_id,
        listeners,
    )
    return await run_in_threadpool(
        _release_session_port_sync,
        session_id,
        session.user_id,
        host_port,
        {listener.port for listener in listeners},
    )


@router.post("/{session_id}/preview-url")
async def register_session_preview(
    session_id: str,
    body: RegisterSessionPreviewRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = _get_owned_session(engine, session_id, user_id)
    preview_url = body.url.strip()
    parsed = urlparse(preview_url)
    # blade ui 传进来的可能是 acquire 的域名 access_url(配了 BLADE_APP_DOMAIN 时)——
    # 这种形态真正的沙盒端口在子域标签里,URL 自己的 :端口是 nginx 端口,要按标签换算。
    # 没配域名(domain_port 为 None)时走原来的「URL 自带端口」逻辑,行为完全不变。
    domain_port = app_domain.sandbox_port_from_host(parsed.hostname or "")
    if domain_port is not None:
        if parsed.scheme not in {"http", "https"}:
            raise HTTPException(400, "预览地址必须包含 http(s) 协议")
        port: int | None = domain_port
    else:
        try:
            port = parsed.port
        except ValueError as exc:
            raise HTTPException(400, "无效的预览地址") from exc
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or port is None
        ):
            raise HTTPException(400, "预览地址必须包含 http(s) 协议和端口")
    if parsed.username is not None or parsed.password is not None:
        raise HTTPException(400, "预览地址不能包含账号信息")
    if port not in _session_host_ports(session_id):
        raise HTTPException(403, "只能登记当前用户可用的预览端口")
    normalized_url = parsed._replace(
        scheme="http",
        netloc=f"{{HOST}}:{port}",
        path=parsed.path or "/",
    ).geturl()
    if session.solution_id == "app-dev":
        scope_kind, scope_id = _app_dev_port_scope(session_id)
        listeners = await _sandbox_listeners(session_id)
        await run_in_threadpool(
            _sync_port_observations,
            session_id,
            session.user_id,
            listeners,
        )
        listening_ports = {listener.port for listener in listeners}
        if port not in listening_ports:
            raise HTTPException(409, "该端口当前没有应用在监听")
        preview_path = parsed.path or "/"
        if parsed.query:
            preview_path += f"?{parsed.query}"
        if parsed.fragment:
            preview_path += f"#{parsed.fragment}"
        lease = get_agent_board_store().register_port_preview(
            host_id=get_host_id(),
            scope_kind=scope_kind,
            scope_id=scope_id,
            runtime_user_id=session.user_id,
            host_port=port,
            preview_path=preview_path,
        )
        if lease is None:
            raise HTTPException(409, "请先用 blade port acquire 申请这个端口")
        normalized_url = _port_lease_url(port, preview_path, session_id)
        assert normalized_url is not None
    else:
        engine.session_manager.write_preview_url(session_id, normalized_url)
    return {"preview_url": normalized_url}


@router.put("/{session_id}/env")
def update_session_env(
    session_id: str,
    body: UpdateSessionEnvRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    updated = engine.set_session_env(session_id, _validate_session_env(body.env))
    if updated is None:
        raise HTTPException(404, "Session not found")
    return _session_to_dict(updated, user_id, include_env=True)


@router.patch("/{session_id}")
async def update_session(
    session_id: str,
    body: UpdateSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()

    def validate_move():
        _get_owned_session(engine, session_id, user_id)
        current = engine.get_session(session_id)
        if current is None:
            raise HTTPException(404, "Session not found")
        if "chat_group_id" in body.model_fields_set:
            if (
                body.chat_group_id is not None
                and get_agent_board_store().get_by_session(session_id) is not None
            ):
                raise HTTPException(409, "工厂项目会话不能移动到聊天分组")
            try:
                validate_group_session(body.chat_group_id, current.solution_id, current.template_id)
            except ValueError as exc:
                raise HTTPException(409, str(exc)) from exc
            if body.chat_group_id is not None:
                group_store = getattr(engine, "_chat_group_store", None)
                if (
                    group_store is None
                    or group_store.get(body.chat_group_id, user_id) is None
                ):
                    raise HTTPException(404, "聊天分组不存在")
        return current

    current = await asyncio.to_thread(validate_move)
    if (
        "chat_group_id" in body.model_fields_set
        and body.chat_group_id != current.chat_group_id
    ):
        binding = await asyncio.to_thread(get_session_runtime_index().get, session_id)
        if binding is not None and is_daemon_backed(binding.runtime_type):
            raise HTTPException(409, "共享分组仅支持沙盒会话")
        if (
            current.status.value == "running"
            or session_id in engine.running_chat_session_ids()
        ):
            raise HTTPException(409, "请等待当前对话运行结束后再移动分组")
        await engine.ensure_user_home_async(user_id)

        def move():
            manager = engine.session_manager
            target = (
                manager.group_workspace(user_id, body.chat_group_id)
                if body.chat_group_id
                else manager.default_workspace_for_session(session_id)
            )
            if target is None or target.is_symlink():
                raise ValueError("工作目录不是可用的普通文件夹")
            target.mkdir(parents=True, exist_ok=True)
            updated = manager.update_chat_group_id(session_id, body.chat_group_id)
            try:
                engine.rebind_session_workspace(session_id)
            except Exception:
                manager.index.update_chat_group_id(
                    session_id,
                    current.chat_group_id,
                    workspace_path=current.workspace_path,
                )
                engine.rebind_session_workspace(session_id)
                raise
            return updated

        try:
            updated = await asyncio.to_thread(move)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        if updated is None:
            raise HTTPException(404, "Session not found")
        from blade_agent.server.deps import get_socketio_server

        sio = get_socketio_server()
        await sio.emit(
            "session:updated",
            {
                "session_id": session_id,
                "chat_group_id": updated.chat_group_id,
                "workspace_path": updated.workspace_path,
            },
            room=session_id,
        )
        await sio.emit(
            "workspace:files_changed", {"session_id": session_id}, room=session_id
        )
        from blade_agent.server.workspace_watchers import rebind_active_workspace_watcher

        workspace = await asyncio.to_thread(engine.get_session_sandbox, session_id)
        if isinstance(workspace, Path):
            await rebind_active_workspace_watcher(session_id, workspace)
    if body.intent is not None:
        await asyncio.to_thread(
            engine.session_manager.update_intent, session_id, body.intent.strip()
        )

    def response():
        return _session_to_dict(_get_session_or_404(engine, session_id), user_id)

    return await asyncio.to_thread(response)


@router.patch("/{session_id}/pin")
def pin_session(
    session_id: str,
    body: PinSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    updated = engine.set_session_pinned(session_id, body.pinned)
    if updated is None:
        raise HTTPException(404, "Session not found")
    return _session_to_dict(updated, user_id)


@router.delete("/{session_id}")
async def delete_session(
    session_id: str,
    delete_workspace: bool = Query(False),
    user_id: str = Depends(get_current_user_id),
):
    return await delete_session_owned(session_id, delete_workspace=delete_workspace, user_id=user_id)


async def delete_session_owned(
    session_id: str, *, delete_workspace: bool, user_id: str,
    expected_chat_group_id: str | None = None,
):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    if expected_chat_group_id is not None and session.chat_group_id != expected_chat_group_id:
        raise HTTPException(409, "会话已移出分组，请刷新后重试")
    from ._agent_board_project_fs import reject_board_task_session_deletion

    board_store = get_agent_board_store_optional()
    await reject_board_task_session_deletion(board_store, session_id)
    workspace_to_delete: Path | None = None
    daemon_workspace_to_delete: tuple[str, str] | None = None
    if delete_workspace:
        expected = (container_group_workspace_path(session.chat_group_id)
                    if session.chat_group_id and session.workspace_path == container_group_workspace_path(session.chat_group_id)
                    else container_workspace_path(session_id))
        runtime_binding = get_session_runtime_index().get(session_id)
        if (
            runtime_binding is not None
            and is_daemon_backed(runtime_binding.runtime_type)
            and runtime_binding.daemon_id
            and runtime_binding.blade_home
        ):
            expected = runtime_binding.blade_home
        if (
            engine.session_manager.project_workspace_path(session_id) is not None
            or session.workspace_path != expected
        ):
            raise HTTPException(
                409,
                "只能同时删除这个会话自己的默认工作文件夹",
            )
        if runtime_binding is not None and is_daemon_backed(
            runtime_binding.runtime_type
        ):
            assert runtime_binding.daemon_id is not None
            daemon_workspace_to_delete = (runtime_binding.daemon_id, expected)
        else:
            await engine.ensure_user_home_async(user_id)
            if session.chat_group_id and expected == container_group_workspace_path(session.chat_group_id):
                try:
                    workspace_to_delete = await asyncio.to_thread(
                        engine.session_manager.group_workspace, user_id, session.chat_group_id
                    )
                except ValueError as exc:
                    raise HTTPException(409, str(exc)) from exc
            else:
                workspace_to_delete = engine.session_manager.default_workspace_for_session(session_id)
            if workspace_to_delete is None or workspace_to_delete.is_symlink():
                raise HTTPException(
                    409,
                    "默认工作文件夹不是可直接删除的普通文件夹",
                )
    workspace_deleted = False
    # 这个对话如果有自己的任务看板，先把还在跑的智能体任务停掉。任务记录保留，
    # 但不能让它继续往一个主人已经没了、甚至马上要被删掉的工作目录里写。
    container = (
        board_store.get_by_owner_session(session_id)
        if board_store is not None
        else None
    )
    if expected_chat_group_id is not None and container is not None:
        raise HTTPException(409, "项目会话不能通过聊天分组删除，请先移出分组")
    if container is not None:
        from ._agent_board_task_runs import stop_container_board_work

        _stopped, stop_failures = await stop_container_board_work(
            container.id, session_id
        )
        if stop_failures:
            # 停不下来就整个拒绝，不只是不删目录：对话一旦没了，这个 run 的来源
            # 会话也就没了，看板上那条正常的停止入口再也授权不了它，只能一直跑。
            raise HTTPException(
                409,
                "还有任务没能停下来，请先在看板上停止它再删除这个对话",
            )
    # 关掉该会话在沙盒浏览器里的标签组：持久沙盒的 Chrome 按用户共享，删会话不清
    # 标签的话，这些无人再可见的 tab（renderer 进程）会一直吃内存。尽力而为不阻塞。
    if expected_chat_group_id is None:
        await _close_session_browser_tabs(session_id, user_id)
    try:
        condition = ({"expected_chat_group_id": expected_chat_group_id} if expected_chat_group_id is not None else {})
        deleted = await engine.delete_session_async(session_id, **condition)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except RuntimeLifecycleError as exc:
        raise HTTPException(503, str(exc)) from exc
    if deleted:
        if expected_chat_group_id is not None:
            await _close_session_browser_tabs(session_id, user_id)
        # A failed close leaves the session usable; do not revoke its runtime
        # inputs before the database deletion has actually committed.
        get_runtime_env_store().clear(session_id)
        # 会话没了，等待消息也不能留下：它们再也不会被执行，留着只会让队列快照
        # 指向一个不存在的会话。
        await get_session_message_queue().delete_session_queue(session_id)
    if deleted and session.solution_id == "app-dev":
        get_agent_board_store().delete_session_port_leases(
            host_id=get_host_id(),
            session_id=session_id,
            runtime_user_id=session.user_id,
        )
    if deleted and daemon_workspace_to_delete is not None:
        daemon_id, daemon_path = daemon_workspace_to_delete
        try:
            response = await get_daemon_registry().send_request(
                daemon_id,
                "remove_directory",
                {"path": daemon_path},
                timeout=30,
            )
        except Exception as exc:
            log.exception("failed to delete daemon session workspace: %s", session_id)
            raise HTTPException(
                502,
                "会话已删除，但桌面工作文件夹删除失败，请在本机手动清理",
            ) from exc
        if not response.get("ok"):
            raise HTTPException(
                502,
                str(response.get("error") or "会话已删除，但桌面工作文件夹删除失败"),
            )
        workspace_deleted = True
    if deleted and workspace_to_delete is not None:
        def remove_workspace_files() -> bool:
            if not workspace_to_delete.exists():
                return False
            if session.chat_group_id and session.workspace_path == container_group_workspace_path(session.chat_group_id):
                # Other sessions still use this cwd and watch this directory.
                # Explicit file deletion clears its contents, not the group root.
                return remove_group_workspace(workspace_to_delete, keep_root=True)
            else:
                shutil.rmtree(workspace_to_delete)
            return True
        workspace_deleted = await asyncio.to_thread(remove_workspace_files)
    if deleted:
        try:
            from ..deps import get_search_index_runtime

            get_search_index_runtime().index.delete_session(session_id)
        except Exception:
            log.debug("failed to delete search projection", exc_info=True)
    return {"deleted": deleted, "workspace_deleted": workspace_deleted}


async def _close_session_browser_tabs(session_id: str, user_id: str) -> None:
    """删除会话时关闭其沙盒浏览器标签组（尽力而为，失败静默不阻塞删除）。"""
    try:
        from blade_agent.host.sandbox._docker_browserd import BrowserdDormant
        from blade_agent.server.routes.session_browser import _PROXY_HOST, _resolve_endpoint_sync

        try:
            endpoint = await asyncio.to_thread(_resolve_endpoint_sync, session_id, user_id)
        except BrowserdDormant:
            return
        if endpoint is None:
            return
        base = f"http://{_PROXY_HOST}:{endpoint.host_port}"
        q = f"session={quote(session_id, safe='')}"
        # 必须带 browserd 鉴权 token：经宿主发布端口的连接对 browserd 是非 loopback 来源，
        # 不带 token 会被 403，tab 关不掉、Chrome 标签泄漏在共享持久浏览器里（与代理路径
        # session_browser._browserd_base 同源推导端点）。
        headers = {"X-Browserd-Token": endpoint.token} if endpoint.token else {}
        async with internal_async_client(timeout=5.0) as client:
            resp = await client.get(f"{base}/tabs?{q}", headers=headers)
            tabs = (resp.json() or {}).get("data") or []
            for tab in tabs:
                tab_id = tab.get("id")
                if tab_id:
                    await client.delete(f"{base}/tabs/{tab_id}?{q}", headers=headers)
    except Exception:
        log.debug("close session browser tabs failed (non-fatal)", exc_info=True)


# The standard image routes these paths through Go's nginx include.  Keep the
# handlers registered for the cluster/mess worker examples, which intentionally
# override the image entrypoint with direct uvicorn and therefore do not run
# that nginx/Go pair.  This makes the cutover safe for both supported topologies:
# one Go owner behind the standard entrypoint, or a direct Python worker.
@router.get("/{session_id}/messages")
def get_session_messages(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    return _get_session_turns(
        engine,
        session_id,
        include_context_content=session.user_id == user_id,
    )


@router.get("/{session_id}/turns", response_model=SessionTurnsPage)
def get_session_turns_page(
    session_id: str,
    limit: int = Query(_DEFAULT_TURN_PAGE_SIZE, ge=1, le=_MAX_TURN_PAGE_SIZE),
    before: str | None = Query(None),
    from_entry_id: str | None = Query(None),
    user_id: str = Depends(get_current_user_id),
) -> SessionTurnsPage:
    """历史窗口。``before`` 向后翻页，``from_entry_id`` 从某条发言定位到最新。

    定位只改变切片起点，复用同一份分支投影和响应类型：``from_entry_id`` 命中的
    turn_id 就是目录里那条发言的 entry_id，窗口从它往后取。`next_before` 仍然是目标本身，
    所以接下来往上翻页和普通窗口一样。

    窗口必须**包含目标及其后的最新消息**（验收要求）：定位后无需再点一次就能滚到目标，列表
    也不会在目标之后留一段取不到的空白。`limit` 不参与定位窗口；一次定位的响应因此可能比一页大，
    这是这条接口的既定取舍。
    """
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    store = engine.session_manager.history_store(session_id)
    # Projection and mode must observe the same timeline even if a rewind lands
    # while this request is materializing a long history.
    branch_tip = store.active_branch
    readable_store = _ReadableHistoryView(
        store,
        include_context_content=session.user_id == user_id,
    )
    turns = ProjectionBuilder(engine.display_name_for_tool).from_history(
        readable_store,
        branch_tip=branch_tip,
    )
    end = len(turns)
    if from_entry_id is not None:
        if before is not None:
            raise HTTPException(
                400,
                detail={
                    "code": "invalid_history_query",
                    "message": "before and from_entry_id cannot be combined",
                },
            )
        anchor = next(
            (index for index, turn in enumerate(turns) if turn.turn_id == from_entry_id),
            None,
        )
        if anchor is None:
            raise _unlocatable_entry_error(store, from_entry_id)
        start = anchor
    else:
        if before is not None:
            anchor = next(
                (index for index, turn in enumerate(turns) if turn.turn_id == before),
                None,
            )
            if anchor is None:
                raise HTTPException(
                    409,
                    detail={
                        "code": "cursor_invalid",
                        "message": "History cursor is no longer valid",
                    },
                )
            end = anchor
        start = max(0, end - limit)
    page = turns[start:end]
    return SessionTurnsPage(
        turns=[turn.model_dump(mode="json") for turn in page],
        next_before=page[0].turn_id if start > 0 and page else None,
        current_mode=cast(
            Literal["planning", "executing"],
            str(engine.get_mode(session_id, branch_tip=branch_tip)),
        ),
    )


def _unlocatable_entry_error(store: Any, entry_id: str) -> HTTPException:
    """定位目标不在当前分支时，区分「历史里根本没有」和「属于被丢弃的分支」。

    两者对客户端是两件事：后者说明目录已经过期（rewind / checkout 换了分支），
    客户端该重新拉目录再让用户点；前者说明这个 id 本身不存在。都不回空窗口——
    空窗口会被前端当成"这段历史就是空的"。
    """
    exists = getattr(store, "entry_exists", None)
    if callable(exists) and exists(entry_id):
        return HTTPException(
            409,
            detail={
                "code": "entry_not_in_branch",
                "message": "Entry is not on the current branch",
            },
        )
    return HTTPException(
        404,
        detail={
            "code": "entry_not_found",
            "message": "Entry not found in this session",
        },
    )


def _text_from_content(content: Any) -> str:
    """把一条发言的 content 压成纯文本，口径对齐前端 ``getTextContent``。

    带上下文卡片 / 附件发出的消息，content 存的是 ``MessageContentPart[]``
    （``[{"type": "text", "text": ...}, {"type": "image_url", ...}]``），不是字符串。
    前端只取 ``type == "text"`` 的 part 拼接，所以这类发言在时间线里渲染得出来，
    这里若只认 str，目录就会凭空少一条、用户点不回去。
    """
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    texts: list[str] = []
    for part in content:
        if not isinstance(part, dict) or part.get("type") != "text":
            continue
        text = part.get("text")
        if isinstance(text, str):
            texts.append(text)
    return "".join(texts)


def _turn_plain_text(turn: Any, store: Any, *, materialize: bool = True) -> str:
    """这条发言投影成消息时的正文原文（**不**折叠空白），口径对齐前端 ``getTextContent``。

    内部提示判据与它在客户端是同一个函数（`isHiddenInternalMessage`）：客户端只做
    ``trim()`` + ``includes()``，中间的空白是判据的一部分。这里若先折叠空白再判，
    会把客户端照旧渲染的发言从目录里抹掉（例如旧版 fork 上下文标记中间多一个空格）。
    引用（``__FILE__:``）读回原文：客户端拿到的是 ``/turns`` 物化后的正文。只有可能进目录、
    或者要拿来做相邻比较的轮才需要物化（``materialize=False`` 直接返回引用本身）——助手轮的
    长回答也会被外部化，但它们永远进不了目录，为它们读盘会把这条"轻量"接口拖重。
    """
    text = "".join(
        _text_from_content(getattr(block, "content", None))
        for block in turn.blocks or []
        if getattr(block, "type", None) == "text"
    )
    return _materialized_text(store, text) if materialize else text


def _turn_text(turn: Any) -> str:
    """整条发言的正文（未截断、空白已折叠）。

    拼接**全部**文本块而不是只取第一块：内部提示判据要按整条发言匹配（正则带
    ``^...$``），只取首块会漏判被拆成多块的那种。
    """
    parts: list[str] = []
    for block in turn.blocks or []:
        text = _text_from_content(getattr(block, "content", None))
        if text.strip():
            parts.append(text.strip())
    return " ".join(" ".join(parts).split())


def _materialized_text(store: Any, text: str) -> str:
    """外部化的正文读回原文；读不回来（文件不在）就当没有正文。不是引用就原样返回。"""
    if not text.startswith(FILE_REF_PREFIX):
        return text
    return store.read_externalized(text) or ""


def _turn_preview(text: str, max_len: int = _TURN_PREVIEW_MAX_LEN) -> str:
    """把正文变成目录标题（标题是单行展示，空白折叠掉）。

    正文在 :func:`_projected_message` 那一步已经物化过（引用读回原文、读不回来就是空串），
    所以这里不再需要挡 ``__FILE__:``：真正的引用到不了这里，而**字面量**以它开头的回答
    是用户自己写的正文，得照常当标题显示。
    """
    if not text:
        return ""
    normalized = " ".join(text.split())
    if len(normalized) <= max_len:
        return normalized
    return f"{normalized[:max_len]}…"


def _ask_user_answer_text(turn: Any) -> str:
    """助手轮里的"用户回答"（AskUserQuestion 的回答）正文，逐字返回不裁剪。

    这类回答在消息列表里渲染成一条**用户**消息（agent-client ``projectionToMessage``
    就是这么映射的），entry id 用的是这一轮的 turn_id——目录要按用户发言一样列，
    否则用户点不回去自己答过的那一问。
    """
    for block in turn.blocks or []:
        if getattr(block, "type", None) != "ask_user_answer":
            continue
        content = getattr(block, "content", None)
        if not isinstance(content, dict):
            continue
        answer = content.get("answer")
        if isinstance(answer, str) and answer.strip():
            return answer
    return ""


def _is_hidden_internal_message(text: str) -> bool:
    """这条用户发言是不是不该露出来的内部提示。

    与前端 ``isHiddenInternalMessage`` 同一判据：平台自己往里写的
    ``<system-reminder>`` / ``<system-notification>``，以及旧版 fork 上下文模板。
    它们在消息列表里都被过滤掉，目录也不该列——列进去就是点了没反应的死条目，
    还会把内部提示原文当标题暴露给用户。
    """
    normalized = text.strip()
    if _SYSTEM_REMINDER_RE.match(normalized) or _SYSTEM_NOTIFICATION_RE.match(
        normalized
    ):
        return True
    # 旧版 fork 上下文：三个标记同时出现才算。
    return all(marker in normalized for marker in _LEGACY_FORK_CONTEXT_MARKERS)


@dataclass(frozen=True)
class _ProjectedTurn:
    """一条轮投影成消息后的样子（见 :func:`_projected_message`）。"""

    role: str
    content: str | None
    text: str


def _projected_message(turn: Any, store: Any) -> _ProjectedTurn | None:
    """这条轮投影成消息后的样子，逐字对齐 agent-client 的 ``projectionToMessage``。

    返回 ``None`` 表示它根本不进消息序列（没有正文、也没有工具调用的 ``system`` 轮，例如
    ``bg:started`` 这类系统通知）。

    分支顺序也照抄那支函数：context / compaction / mode_change|plan_status / ask_user_answer
    都**先于**角色判断被投影出来（服务端这边它们可能是 ``role == "system"``）。目录的相邻去重
    和条目筛选都按这个口径走——客户端先投影成消息、再做相邻去重、最后才在 UI 里过滤子循环，
    服务端必须同序同判据，否则会把客户端明明去重掉的那条标记留在目录里（点过去只有
    "没能滚动到它"），或者反过来把还画着的那行从目录里抹掉。

    ``content`` 是客户端拿来比较的那个值（``None`` 表示结构化 content，按引用比较永不等于
    字符串）；``text`` 是 ``getTextContent`` 口径的原文，可见性判据与预览用它。引用
    （``__FILE__:``）只在这里读回一次，三处共用——目录每次刷新都会扫完整段历史，同一条
    发言不该读两遍盘。
    """
    kind = getattr(turn, "kind", None)
    if kind == "context":
        # 客户端给 context 投影出的正文是空串，永远不等于一条回答。
        return _ProjectedTurn(role="assistant", content="", text="")
    if kind == "compaction" and getattr(turn, "compaction_id", None):
        preview = getattr(turn, "summary_preview", None)
        text = preview if isinstance(preview, str) else ""
        return _ProjectedTurn(role="assistant", content=text, text=text)
    blocks = list(turn.blocks or [])
    planning = next(
        (
            block
            for block in blocks
            if getattr(block, "type", None) in ("mode_change", "plan_status")
        ),
        None,
    )
    if planning is not None:
        content = getattr(planning, "content", None)
        role = "tool" if getattr(planning, "type", None) == "plan_status" else "assistant"
        # 结构化内容不模拟 JS 的 JSON.stringify 格式（那是客户端才有的细节）：它不是字符串，
        # 也就永远不等于一条回答正文，对去重来说"按不等处理"就够了。这一轮也不会进目录
        # （目录只收渲染成用户发言的根循环轮）。
        return _ProjectedTurn(
            role=role,
            content=content if isinstance(content, str) else None,
            text=content if isinstance(content, str) else "",
        )
    answer = _ask_user_answer_text(turn)
    if answer:
        # 回答标记在消息列表里是一条**用户**消息，内容就是回答正文本身。
        # 回答正文**不会**被外部化（JsonlHistoryStore 只外部化消息正文）：不能因为它的字面量
        # 恰好以 `__FILE__:` 开头就当引用去读文件——读不到会把可见的回答变成空标题，读到同名的
        # 别的文件更糟（拿无关内容去比、把客户端还画着的标记去重掉）。
        return _ProjectedTurn(role="user", content=answer, text=answer)
    # 只有会渲染成**用户**消息的轮才需要正文：它们可能是目录条目，也是相邻去重要比较的那一侧。
    # 助手轮的正文（可能被外部化成引用）永远进不了目录，读回它只是白付 IO。
    materialize = turn.role == "user"
    text = _turn_plain_text(turn, store, materialize=materialize)
    if turn.role == "system" and not turn.tool_calls and not text:
        # workspace_change 通知是唯一会被渲染成正文的 system 通知。
        for block in blocks:
            if getattr(block, "type", None) != "system_notification":
                continue
            content = getattr(block, "content", None)
            if (
                isinstance(content, dict)
                and content.get("notification_type") == "workspace_change"
            ):
                break
        else:
            return None
    return _ProjectedTurn(
        role="assistant" if turn.role == "system" else str(turn.role),
        # 非用户轮的 content 只可能被"相邻去重"拿去比较，而那一侧要求 role == "user"：
        # 这里给它一个不参与比较的值就够（未物化的引用也不会被当成回答正文）。
        content=None if _has_structured_text(blocks) else text,
        text=text,
    )


def _has_structured_text(blocks: list[Any]) -> bool:
    """文本块里有没有 ``MessageContentPart[]`` 这类结构化 content。

    客户端那边数组按引用比较、永不等于字符串；多块时它把非字符串块 JSON.stringify 后拼接，
    拼出来的串也不可能等于一条回答正文——两种情况都按"不等于"处理。
    """
    texts = [block for block in blocks if getattr(block, "type", None) == "text"]
    if len(texts) > 1:
        return any(not isinstance(getattr(block, "content", None), str) for block in texts)
    return bool(texts) and not isinstance(getattr(texts[0], "content", None), str)


def _navigable_turn_items(
    turns: list[Any],
    store: Any,
) -> list[SessionTurnIndexItem]:
    """把投影出的当前分支历史压成"能画出来、且能定位"的用户发言目录。

    覆盖两种在消息列表里渲染成用户发言的轮：根循环的 ``role == "user"`` 轮，以及
    AskUserQuestion 的回答标记轮。子循环的发言不在根时间线上，不进目录。
    """
    # 第一趟按渲染顺序把"消息轮"排出来：用户发言、用户回答，以及位于两者之间的其它轮
    # （它们本身不进目录，但会打断"相邻"这个判据）。**不**在这一趟里筛子循环：客户端的
    # 相邻去重跑在 UI 过滤子循环之前，夹在中间的子循环消息在那边就是会打断相邻，这里也得一样，
    # 否则会把客户端留着的那一行从目录里抹掉。根循环的筛选放到生成条目那一趟。
    rendered: list[tuple[Any, _ProjectedTurn, bool]] = []
    for turn in turns:
        projected = _projected_message(turn, store)
        if projected is None:
            continue
        # 判据必须跑在**未截断、也未折叠空白**的原文上：两个正则都带 ^...$，先截成 80 字会让
        # 长一点的内部提示匹配不上（后台任务完成提醒就有 130+ 字）；折叠空白会让"标记中间
        # 多一些空白"那种发言被判成内部提示，而客户端照旧渲染它——目录少一条、点不到。
        is_answer = turn.role != "user"
        rendered.append((turn, projected, is_answer))

    items: list[SessionTurnIndexItem] = []
    for index, (turn, projected, is_answer) in enumerate(rendered):
        if turn.loop_id != "root":
            # 子循环的发言不在根时间线上，不进目录；但它在上面那一趟里参与过相邻判定。
            continue
        if projected.role != "user":
            # 渲染得出来但不是用户发言（普通助手轮）：不进目录，只打断相邻关系。
            continue
        text = projected.text
        if is_answer:
            following = rendered[index + 1] if index + 1 < len(rendered) else None
            # 非原生恢复路径会把同一个回答同时写成 ask_user_answer 标记和紧随其后的
            # 一条用户消息；消息列表只留后者（agent-client / chat-store 的 materialize()
            # 相邻去重），目录也不能两条都列——标记那条没有对应的行，点了只会报加载失败。
            # 判据必须**逐字**对齐客户端：只差空白时客户端两行都渲染，这里也得两条都列。
            # 客户端的相邻去重查的是"下一条**投影出来的消息**是不是 user 角色"：
            # 这里同样只看紧随那条是不是用户发言。拿"不是回答标记"当用户角色的替身会漏掉
            # 紧随其后的助手消息——客户端留着那一行，目录里却没有它，点了只会报加载失败。
            following_message = following[1] if following is not None else None
            if (
                following_message is not None
                and following_message.role == "user"
                and following_message.content is not None
                and following_message.content == text
            ):
                continue
        # 只排除内部提示，**不**排除"没有文字"的发言：只发一张图的发言在时间线里
        # 渲染得出来，丢掉的话导航会凭空少一条、用户点不回去。
        if text and _is_hidden_internal_message(text):
            continue
        items.append(
            SessionTurnIndexItem(
                entry_id=turn.turn_id,
                preview=_turn_preview(text),
                created_at=turn.started_at,
            )
        )
    return items


@router.get("/{session_id}/turn-index", response_model=SessionTurnIndex)
def get_session_turn_index(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> SessionTurnIndex:
    """只列用户发言的轻量目录，供消息导航一次拿全。

    导航侧栏原先是从前端已加载窗口里推出来的，看不到还没翻页加载的旧发言；真要看
    全只能一页页把消息体拉回来，长会话代价很大。"有哪些用户发言"是纯元数据问题，
    单独给一条只回 entry id + 摘要的接口，客户端就能一次把目录画全，点哪条再用
    ``/turns?from_entry_id=`` 定位到哪条。

    与 ``/turns`` 共用同一份分支投影，两者的 turn_id 因此一致——这里的 entry_id
    可以原样当 ``before`` 游标用。
    """
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    store = engine.session_manager.history_store(session_id)
    # 投影与分支必须看同一条 timeline：构造期间发生 rewind 时也不能串。
    branch_tip = store.active_branch
    readable_store = _ReadableHistoryView(
        store,
        include_context_content=session.user_id == user_id,
        # 目录只要发言的标题和 id：不要把每条外部化的工具结果都读进内存，
        # 长会话里那是整份历史的 IO，跟"轻量索引"正好相反。
        materialize_external=False,
    )
    turns = ProjectionBuilder(engine.display_name_for_tool).from_history(
        readable_store,
        branch_tip=branch_tip,
    )
    return SessionTurnIndex(
        session_id=session_id,
        items=_navigable_turn_items(turns, store),
    )


@router.get("/{session_id}/turn-commands", response_model=list[HistoricalCommand])
def get_session_turn_commands(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> list[HistoricalCommand]:
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    store = engine.session_manager.history_store(session_id)
    branch_tip = store.active_branch
    commands: list[HistoricalCommand] = []
    for entry in visible_history_entries(store, branch_tip):
        if entry.get("kind") != "tool_bridge":
            continue
        data = entry.get("data")
        if not isinstance(data, dict):
            continue
        bridge = data.get("bridge")
        if not isinstance(bridge, dict):
            continue
        action = bridge.get("action")
        if not isinstance(action, str) or not action:
            continue
        commands.append(
            HistoricalCommand(
                delivery_id=str(entry.get("id") or ""),
                tool_call_id=(
                    str(data["tool_call_id"])
                    if isinstance(data.get("tool_call_id"), str)
                    else None
                ),
                action=action,
                payload=bridge.get("payload"),
            )
        )
    return commands


def _result_feedback_to_dict(feedback: Any) -> dict[str, Any]:
    return {
        "session_id": feedback.session_id,
        "assistant_entry_id": feedback.assistant_entry_id,
        "surface": feedback.surface,
        "project_id": feedback.project_id,
        "helpful": feedback.helpful,
        "reason": feedback.reason,
        "created_at": feedback.created_at.isoformat(),
        "updated_at": feedback.updated_at.isoformat(),
    }


@router.get("/{session_id}/feedback")
def list_result_feedback(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return [
        _result_feedback_to_dict(item)
        for item in engine.session_manager.index.list_result_feedback(
            session_id,
            user_id,
        )
    ]


@router.put("/{session_id}/turns/{assistant_entry_id}/feedback")
def put_result_feedback(
    session_id: str,
    assistant_entry_id: str,
    body: ResultFeedbackRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = _get_owned_session(engine, session_id, user_id)

    project = None
    board_store = get_agent_board_store_optional()
    if board_store is not None:
        project = board_store.get_by_session(session_id)
    is_factory = project is not None or session.solution_id == "app-dev"
    feedback = engine.session_manager.index.upsert_result_feedback(
        user_id=user_id,
        session_id=session_id,
        assistant_entry_id=assistant_entry_id,
        surface="software_factory" if is_factory else "chat",
        project_id=str(project.id) if project is not None else None,
        helpful=body.helpful,
        reason=body.reason,
    )
    if feedback is None:
        raise HTTPException(409, "只能评价当前最新的可评价结果")
    return _result_feedback_to_dict(feedback)


@router.post("/{session_id}/replay")
def create_replay_session(
    session_id: str,
    body: CreateReplaySessionRequest,
    background_tasks: BackgroundTasks,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        replay_session_id = engine.create_replay_session(
            session_id,
            user_id=user_id,
            speed=body.speed,
        )
    except ReplayModeError as exc:
        raise HTTPException(422, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    background_tasks.add_task(
        broadcast_user_session_created,
        user_id,
        replay_session_id,
    )
    return {"session_id": replay_session_id}


@router.patch("/{session_id}/replay")
def update_replay_session(
    session_id: str,
    body: UpdateReplaySessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        replay_state = engine.update_replay_session(
            session_id,
            speed=body.speed,
            status=body.status,
        )
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    if replay_state is None:
        raise HTTPException(404, "Replay mode is not enabled for this session")
    return {"replay_state": replay_state}


@router.get("/{session_id}/replay/preview")
def get_replay_preview(session_id: str, user_id: str = Depends(get_current_user_id)):
    """能不能把这个会话当回放来源。

    这里必须和 ``POST /replay`` 检查同样的条件——它就是给界面提前禁用入口用的，
    少查一项就会出现"按钮能点、点了报错"。曾经漏过两项：只能回放自己的对话
    （POST 走 ``_get_owned_session``，项目协作者点了拿 403），以及运行快照
    是否完整（缺 Skill 快照要到真正创建时才炸）。
    """
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)

    def unsupported(reason: str):
        return {
            "session_id": session_id,
            "intent": session.intent,
            "supported": False,
            "reason": reason,
        }

    if getattr(session, "user_id", None) != user_id:
        return unsupported("只能回放自己的对话")
    try:
        validate_replay_source(engine.session_manager, session_id)
    except ReplayModeError as exc:
        return unsupported(str(exc))
    except Exception:
        # 校验本身出意外时放行，让真正创建那步把关，不要凭一次读取失败就禁掉入口。
        return {
            "session_id": session_id,
            "intent": session.intent,
            "supported": True,
            "reason": None,
        }
    try:
        engine.get_session_solution_snapshot(session_id)
    except CorruptedSessionError as exc:
        return unsupported(str(exc))
    except Exception:
        pass
    return {
        "session_id": session_id,
        "intent": session.intent,
        "supported": True,
        "reason": None,
    }


@router.get("/{session_id}/context-stats")
def get_session_context_stats(
    session_id: str, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.get_context_stats(session_id)


@router.get("/{session_id}/stats")
def get_session_stats(session_id: str, user_id: str = Depends(get_current_user_id)):
    """开发者视图的全会话耗时与用量统计。

    同步 handler：FastAPI 会把它放到工作线程执行，全历史读取不会阻塞事件循环。
    授权沿用会话读取规则（owner 或已分享），不因 developer 模式放宽。
    """
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.get_session_stats(session_id)


@router.get("/{session_id}/history")
def get_session_history(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    payload = engine.list_history(session_id)
    return payload


@router.post("/tokenize/prompt")
def tokenize_prompt(
    body: TokenizePromptRequest,
):
    engine = get_engine()
    try:
        return engine.tokenize_prompt(body.prompt, model=body.model)
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/tokenize/messages")
def tokenize_messages(
    body: TokenizeMessagesRequest,
):
    engine = get_engine()
    try:
        return engine.tokenize_messages_detail(
            body.messages,
            model=body.model,
            add_generation_prompt=body.add_generation_prompt,
            enable_thinking=body.enable_thinking,
            tools=body.tools,
        )
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/{session_id}/rewind")
async def rewind(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    result = await engine.rewind(
        session_id, body.checkpoint_id, mode=body.mode, linear=body.linear
    )
    try:
        from ..deps import get_search_index_runtime

        await get_search_index_runtime().request_async(
            session_id,
            conversation=True,
            files=body.mode == "both" or body.mode == "code",
        )
    except Exception:
        log.debug("failed to enqueue rewind search index rebuild", exc_info=True)
    return result


@router.post("/{session_id}/compact")
async def compact_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.run_manual_compaction(session_id)
    except CompactionSkipped as exc:
        # 切不出摘要段、历史太短、planning 模式等都是正常结果，不是服务端错误；
        # 与 Socket.IO 的 chat:compact 返回同一形状
        return {"status": "skipped", "message": f"无需整理：{exc}"}
    except ManualCompactionConflictError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc


@router.post("/{session_id}/checkout")
async def checkout(
    session_id: str, body: CheckoutRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        result = await engine.checkout(
            session_id,
            body.checkpoint_id,
            body.position,
            mode=body.mode,
            linear=body.linear,
        )
        try:
            from ..deps import get_search_index_runtime

            await get_search_index_runtime().request_async(
                session_id,
                conversation=True,
                files=body.mode in {"both", "code"},
            )
        except Exception:
            log.debug("failed to enqueue checkout search index rebuild", exc_info=True)
        return result
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/{session_id}/switch-branch")
async def switch_branch(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        result = await engine.switch_branch(session_id, body.checkpoint_id)
        try:
            from ..deps import get_search_index_runtime

            await get_search_index_runtime().request_async(
                session_id, conversation=True, files=True
            )
        except Exception:
            log.debug("failed to enqueue branch search index rebuild", exc_info=True)
        return result
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/{session_id}/tasks")
def get_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.get_tasks(session_id)


@router.patch("/{session_id}/sharing")
def update_sharing(
    session_id: str,
    body: SharingRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    engine.update_session_shared(session_id, body.shared)
    from blade_agent.server.socketio_handlers import update_active_bridge_shared

    update_active_bridge_shared(session_id, body.shared)
    return {"shared": body.shared}


@router.patch("/{session_id}/memory")
def update_session_memory(
    session_id: str,
    body: SessionMemoryRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    engine.update_session_memory_enabled(session_id, body.memory_enabled)
    return {"memory_enabled": body.memory_enabled}


@router.get("/{session_id}/background-tasks")
async def list_background_tasks(
    session_id: str,
    debug: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return await engine.list_background_tasks(session_id, debug=debug)


@router.get("/{session_id}/skill-stats")
async def get_skill_stats(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, auth.user_id)
    return await engine.get_skill_stats(
        session_id, registry_token=await _registry_token(auth)
    )


@router.get("/{session_id}/skills")
async def list_session_skills(
    session_id: str, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return await engine.list_session_skills(session_id)


@router.get("/{session_id}/background-tasks/{task_id}")
async def get_background_task(
    session_id: str,
    task_id: str,
    tail: int = 100,
    debug: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    task = await engine.get_background_task_output(
        session_id, task_id, tail=tail, debug=debug
    )
    if not task:
        raise HTTPException(404, "Task not found")
    return task


@router.post("/{session_id}/background-tasks/{task_id}/stop")
async def stop_background_task(
    session_id: str,
    task_id: str,
    debug: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    task = await engine.stop_background_task(session_id, task_id, debug=debug)
    if not task:
        raise HTTPException(404, "Task not found")
    return task


@router.get("/{session_id}/probe-url")
def probe_session_url(
    session_id: str,
    url: str,
    request: Request,
    user_id: str = Depends(get_current_user_id),
):
    """Probe one of this session's mapped preview URLs from the server side."""
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    if session.solution_id != "app-dev" and session.user_id != user_id:
        raise HTTPException(403, "只有会话属主可以检测这个访问地址")
    parsed = urlparse(url)
    try:
        port = _preview_probe_port(parsed)
    except ValueError as exc:
        raise HTTPException(400, "无效的访问地址") from exc
    if parsed.scheme not in {"http", "https"} or port is None:
        raise HTTPException(400, "无效的访问地址")
    if port not in _allowed_preview_ports(session_id, session):
        raise HTTPException(400, "无效的访问地址")

    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    # 探测走本机回环:沙盒端口在宿主上只有明文 HTTP,TLS 由外层网关终结。
    # 带上公网 URL 的 https 去打 127.0.0.1 只会得到 TLS 握手错误,永远 unreachable。
    target = f"http://127.0.0.1:{port}{path}"
    requires_proxy = False
    try:
        req = urllib.request.Request(target, method="HEAD")
        with internal_urlopen(req, timeout=3) as resp:
            reachable = resp.status < 500
            parent_origin = request.headers.get("origin")
            if not parent_origin and (referer := request.headers.get("referer")):
                parent = urlparse(referer)
                if parent.scheme in {"http", "https"} and parent.netloc:
                    parent_origin = f"{parent.scheme}://{parent.netloc}"
            target_origin = f"{parsed.scheme}://{parsed.netloc}"
            requires_proxy = preview_requires_proxy(
                resp.headers,
                parent_origin=parent_origin,
                target_origin=target_origin,
            )
    except Exception:
        reachable = False
    return {"reachable": reachable, "requires_proxy": requires_proxy}
