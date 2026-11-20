"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import asyncio
import functools
import logging
import os
import shutil
import urllib.request
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from collections.abc import Callable, Sequence
from typing import Any, Literal, cast
from urllib.parse import quote, urlparse

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator, model_validator
from starlette.concurrency import run_in_threadpool
from starlette.responses import PlainTextResponse

from ._group_workspace_files import remove_group_workspace

from blade_agent.host import app_domain
from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.container_paths import container_workspace_path, container_group_workspace_path
from blade_agent.host.db import get_host_id
from blade_agent.host.agent_board import (
    PortLeaseExhaustedError,
    PortScope,
    observe_port_owners,
)
from blade_agent.host.sessions.compaction import CompactionSkipped
from blade_agent.host.sessions.chat_groups import validate_group_session
from blade_agent.host.sessions.manager import ChannelContextLimitError
from blade_agent.host.sessions.channel_context import ChannelContext
from blade_agent.host.solutions.constants import (
    BUILTIN_SOLUTION_IDS,
)
from blade_agent.host.orchestrator.replay import ReplayModeError, validate_replay_source
from blade_agent.host.session_asset_store import SessionAssetError
from blade_agent.host.skills import SessionSkillFile
from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.tool_host.session_mcp import discover_session_mcp_catalog
from blade_agent.host.sessions.mcp_sources import eager_mcp_sources
from blade_agent.host.resources.store import ResourceStore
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
)
from blade_agent.server.deps import get_current_auth, get_current_user_id, get_agent_board_store, get_agent_board_store_optional, get_background_sessions, get_engine, get_registry_pat_for_user_async, get_runtime_env_store, get_session_message_queue, get_socketio_server, get_session_access_host_store, get_sandbox_port_pool, get_user_db, validate_model_selection
from blade_agent.server.deps import get_daemon_store, get_session_computer_store
from blade_agent.server.env_validation import coerce_runtime_env
from blade_agent.server.session_guards import guard_session_creation, record_sandbox_session
from blade_agent.server.routes._session_import_export import (
    _resolve_import_target as _session_import_target,
)
from blade_agent.server.routes._session_preview_probe import preview_requires_proxy
from blade_agent.server.routes.sessions_helpers import (
    _get_owned_session,
    derive_run_state,
    _get_readable_session,
    _get_session_or_404,
    _session_to_dict,
)
from blade_agent.services.sandbox_port_pool import SandboxPortPoolExhausted

router = APIRouter(prefix="/api/sessions", tags=["sessions"])
log = logging.getLogger(__name__)

_resolve_import_target = _session_import_target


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
    description: str = Field(default="", max_length=4000)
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
        if parsed.scheme in {"http", "https"} and parsed.hostname:
            return value
        if parsed.scheme == "blade-rpc" and parsed.hostname and not parsed.path:
            import re
            if re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", parsed.netloc):
                return value
        raise ValueError("MCP URL 必须使用 HTTP、HTTPS 或应用 RPC 来源")

    @field_validator("include_tools", "eager_tools")
    @classmethod
    def validate_tool_names(cls, value: list[str] | None) -> list[str] | None:
        if value is not None and (
            len(value) != len(set(value))
            or any(not name or len(name) > 128 for name in value)
        ):
            raise ValueError("MCP 工具名无效或重复")
        return value


@functools.lru_cache(maxsize=6)
def _warn_deprecated_create_parameter(parameter: str) -> None:
    logging.getLogger(__name__).warning(
        "Deprecated session create parameter %s; use Solution references and sandbox execution",
        parameter,
    )


class CreateSessionRequest(BaseModel):
    model_config = {"extra": "forbid"}
    intent: str = ""
    # Application ownership, independent of interactive/headless execution.
    initiator: Literal["ui", "sdk"] = "sdk"
    anonymous: bool = False
    solution_ref: BuiltinSolutionRefRequest | HubSolutionRefRequest | None = Field(
        None,
        discriminator="source",
    )
    solution_id: str | None = None
    session_solution_asset_id: str | None = None
    session_solution_files: list[SessionSkillFile] | None = Field(None, min_length=1, max_length=10_000)
    solution_snapshot_session_id: str | None = None
    biz_role_id: str | None = None
    model: str | None = None
    enable_thinking: bool | None = None
    memory_enabled: bool | None = None
    env: dict[str, str] | None = None
    disable_tools: list[str] | None = None
    mcp_sources: list[McpSourceRequest] = Field(default_factory=list, max_length=8)
    skip_confirmations: bool = False
    compaction_ratio: float | None = Field(None, ge=0, lt=1)
    compaction_preference: Literal["default", "economical"] = "default"
    chat_group_id: str | None = None
    parent_session_id: str | None = None
    enabled_plugin_ids: list[str] = Field(default_factory=list)
    disabled_plugin_ids: list[str] = Field(default_factory=list)
    excluded_computers: list[str] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def normalize_legacy_parameters(cls, value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        body = dict(value)
        if isinstance(body.get("solution_id"), str) and body["solution_id"].strip() == "default":
            _warn_deprecated_create_parameter("solution_id=default")
            body["solution_id"] = "general_chat"
        for name in ("runtime_type", "daemon_id", "agent_runtime_id", "primary_skill_id"):
            if name not in body:
                continue
            legacy = body.pop(name)
            _warn_deprecated_create_parameter(name)
            if name == "runtime_type":
                if legacy not in (None, "sandbox"):
                    raise ValueError("runtime_type 已废弃；智能体仅支持 sandbox，请通过远程电脑工具访问 Daemon")
            elif legacy not in (None, ""):
                raise ValueError(f"{name} 已废弃，无法保持旧执行语义，请改用 Solution 和沙盒工具")
        if "template_id" in body:
            template = body.pop("template_id")
            _warn_deprecated_create_parameter("template_id")
            if template not in (None, ""):
                aliases = {"default": "general_chat", "skill_editor": "skill_editor"}
                if not isinstance(template, str) or template.strip() not in aliases:
                    raise ValueError("template_id 已废弃且无等价 Solution，请指定 solution_ref")
                if any(body.get(name) is not None for name in (
                    "solution_ref", "solution_id", "session_solution_asset_id",
                    "session_solution_files", "solution_snapshot_session_id",
                )):
                    raise ValueError("template_id 不能与其他 Solution 来源同时填写")
                body["solution_ref"] = {"source": "builtin", "name": aliases[template.strip()]}
        return body

    @model_validator(mode="after")
    def validate_top_level_ids(self) -> CreateSessionRequest:
        if self.anonymous:
            if self.chat_group_id or self.parent_session_id:
                raise ValueError("匿名会话不能绑定已有分组或父会话")
            if self.memory_enabled:
                raise ValueError("匿名会话不使用个人记忆")
        ids = [source.id for source in self.mcp_sources]
        if len(ids) != len(set(ids)):
            raise ValueError("MCP 来源 ID 不能重复")
        if self.solution_ref and self.solution_id:
            raise ValueError("solution_ref 和 solution_id 不能同时填写")
        if self.session_solution_files is not None and any((
            self.solution_ref, self.solution_id, self.session_solution_asset_id,
            self.solution_snapshot_session_id,
        )):
            raise ValueError("只能指定一个 Solution 来源")
        if self.session_solution_asset_id:
            if (
                self.solution_id
                or self.solution_ref
                or self.solution_snapshot_session_id
            ):
                raise ValueError(
                    "session_solution_asset_id 不能与其他 Solution 参数同时填写"
                )
        if self.solution_snapshot_session_id:
            if self.solution_id or self.solution_ref:
                raise ValueError(
                    "solution_snapshot_session_id 不能与其他 Solution 引用同时填写"
                )
        if self.biz_role_id and not (
            self.solution_id
            or self.solution_ref
            or self.session_solution_asset_id
            or self.session_solution_files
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


class RenameFileRequest(BaseModel):
    new_name: str


class ShareFileRequest(BaseModel):
    source_path: str
    link_name: str = ""
    share_folder: str = ""


class UpdateSessionRequest(BaseModel):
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
        state, result = await runtime.sandbox.provider.probe_existing_container(
            LISTENER_PROBE_COMMAND,
            cwd=".",
            env={"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"},
        )
        if state == "stopped":
            return ()
        if state != "running" or result is None:
            raise OSError("existing sandbox listener state is unknown")
    except Exception as exc:
        raise HTTPException(503, "无法读取沙盒端口监听状态") from exc
    if result.timed_out or result.exit_code != 0:
        raise HTTPException(503, "无法读取沙盒端口监听状态")
    listeners = parse_listener_probe(result.output)
    if listeners is None:
        raise HTTPException(503, "无法读取沙盒端口监听状态")
    return listeners


def _session_preview_origin(session_id: str) -> str:
    # Read the browser's stored origin, never the sandbox CLI request's Host.
    # Sync consumers run in a threadpool; async callers use to_thread below.
    if app_domain.app_domain() or app_domain.sandbox_preview_origin():
        return ""
    if not (os.environ.get("BLADE_SANDBOX_CLUSTER_URL") or os.environ.get("BLADE_SERVICE_SANDBOX_URL")):
        return ""
    from blade_agent.host.orchestrator.port_context import build_access_origin

    return build_access_origin(get_session_access_host_store().get(session_id))


def _port_lease_url(port: int, preview_path: str | None, session_id: str, *, request_origin: str = "") -> str | None:
    if preview_path is None:
        return None
    return app_domain.sandbox_port_preview_url(port, session_id, preview_path, request_origin=request_origin)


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


def _preview_probe_port(parsed, *, request_origin: str = "") -> int | None:  # noqa: ANN001
    domain_port = app_domain.sandbox_port_from_url(parsed.geturl(), request_origin=request_origin)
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
    origin = _session_preview_origin(session_id)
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
            _port_lease_url(port, lease.preview_path, session_id, request_origin=origin)
            if current_scope and lease
            else None
        )
        access_url = None
        if current_scope:
            access_url = preview_url or app_domain.sandbox_port_url(port, session_id, request_origin=origin)
        ports.append(
            {
                "port": port,
                "state": state,
                "listening": listening,
                "command": (
                    (lease.last_command or "") if current_scope and lease else ""
                ),
                "preview_url": preview_url,
                "access_url": access_url,
                "via_gateway": app_domain.is_sandbox_port_gateway_url(access_url, request_origin=origin),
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
    viewer_token: str | None = None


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
    *,
    auth: AuthenticatedUser,
    solution_scope: ExitStack | None = None,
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

    if body.session_solution_files is not None:
        assert solution_scope is not None
        solution = await run_sync_cancellation_safe(
            solution_scope.enter_context,
            engine.session_asset_store.prepare_solution_files(
                user_id, [(item.path, item.content) for item in body.session_solution_files]
            ),
        )
        role_id = _validate_snapshot_solution_role(solution, requested_role_id)
        return _ResolvedSessionSolution(
            CreateWithSolutionPackage(
                solution=solution,
                solution_identity=SessionSolutionIdentity.from_snapshot(solution.id),
            ),
            role_id,
        )

    if body.session_solution_asset_id:
        solution = await asyncio.to_thread(
            engine.session_asset_store.load_solution, user_id, body.session_solution_asset_id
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
    viewer_token: str | None = None
    if callable(resolve_latest):
        viewer_token = (
            None if isinstance(solution_ref, BuiltinSolutionRef) else await _registry_token(auth)
        )
        solution, is_builtin_solution = cast(
            tuple[Solution, bool],
            await asyncio.to_thread(
                functools.partial(resolve_latest, solution_ref, viewer_token=viewer_token)
            ),
        )
        should_resolve_in_engine = is_builtin_solution
    else:
        solution = engine.solution_registry.get(solution_ref.name)
        should_resolve_in_engine = True
    staged_solution = (
        solution if callable(resolve_latest) and not should_resolve_in_engine else None
    )
    try:
        role_id = await asyncio.to_thread(
            _validate_formal_solution_role,
            engine,
            user_id,
            solution,
            requested_role_id,
        )
        if should_resolve_in_engine:
            return _ResolvedSessionSolution(
                CreateWithLatestSolution(solution_ref),
                role_id,
                viewer_token=viewer_token,
            )
        return _ResolvedSessionSolution(
            CreateWithSolutionPackage(
                solution=solution,
                solution_identity=SessionSolutionIdentity.from_source_ref(solution_ref),
            ),
            role_id,
            staged_solution=staged_solution,
            viewer_token=viewer_token,
        )
    except Exception:
        await _release_staged_solution(engine, staged_solution)
        raise


def _base_create_kwargs(body: CreateSessionRequest, user_id: str, model: Any) -> dict[str, Any]:
    return {
        "user_id": user_id,
        "model": model,
        "enable_thinking": body.enable_thinking,
        "session_env": _validate_session_env(body.env) if body.env is not None else None,
        "disable_tools": body.disable_tools,
        "mcp_sources": [source.model_dump() for source in body.mcp_sources],
        "skip_confirmations": body.skip_confirmations,
        "compaction_ratio": body.compaction_ratio,
        "compaction_preference": body.compaction_preference,
        "chat_group_id": body.chat_group_id,
    }


async def _create_off_loop(
    create: Callable[..., Any], *args: Any, **kwargs: Any
) -> Any:
    """Finish a worker-thread create even if request cancellation arrives."""
    task = asyncio.create_task(asyncio.to_thread(create, *args, **kwargs))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        return await asyncio.shield(task)


async def _create_sandbox_with_cleanup(
    engine: Any, create: Callable[[], str], anonymous_id: str | None, user_id: str,
) -> str:
    from blade_agent.host.sessions.anonymous import AnonymousSessionStore, OWNER_PREFIX
    from blade_agent.host._async_io import run_async_cancellation_safe
    try:
        await engine.ensure_user_home_async(user_id)
        return await _create_off_loop(create)
    except BaseException:
        if anonymous_id:
            try:
                registered = await asyncio.to_thread(
                    AnonymousSessionStore(engine._workspace / ".sessions.db").creator, anonymous_id
                )
                if registered is not None:
                    await run_async_cancellation_safe(delete_session_owned(
                        anonymous_id, user_id=OWNER_PREFIX + anonymous_id, delete_workspace=False,
                    ))
                else:
                    await run_async_cancellation_safe(asyncio.to_thread(
                        engine.session_manager.purge_persistent_user_workspace, user_id,
                    ))
            except Exception:
                log.warning("匿名会话初始化清理失败: %s", anonymous_id, exc_info=True)
        raise


def _validate_anonymous_solution(resolved: _ResolvedSessionSolution) -> None:
    source = resolved.session_input
    if source is None:
        return
    identity = (SessionSolutionIdentity.from_source_ref(source.solution_ref)
                if isinstance(source, CreateWithLatestSolution) else source.solution_identity)
    if identity.solution_id == "app-dev":
        raise HTTPException(422, "匿名会话暂不支持软件工厂，请创建普通对话")


async def _prepare_anonymous_model(engine: Any, model: str | None, auth: AuthenticatedUser) -> None:
    if model:
        from .. import personal_models

        if personal_models.owns_model(auth.user_id, model):
            raise HTTPException(422, "匿名会话无法使用个人模型，请选择平台模型")
    profile = await asyncio.to_thread(engine.resolve_model_profile, model)
    if profile.model_auth_mode != "current_user":
        return
    await get_registry_pat_for_user_async(auth.user_id, bearer_token=auth.token)
    from .. import deps
    store = deps._api_key_store
    token = await asyncio.to_thread(store.first_active_v3_plaintext, auth.user_id) if store is not None else None
    if not token:
        raise HTTPException(422, "当前账号没有可用访问令牌，暂时无法创建匿名会话，请先在设置页面生成访问令牌")


async def _make_anonymous_session_room(engine: Any, creator_id: str) -> None:
    from blade_agent.host.sessions.anonymous import AnonymousSessionStore, MAX_ANONYMOUS_SESSIONS, OWNER_PREFIX
    from blade_agent.host._async_io import run_async_cancellation_safe

    sessions = await asyncio.to_thread(
        lambda: AnonymousSessionStore(engine._workspace / ".sessions.db").list_for_creator(creator_id),
    )
    if len(sessions) < MAX_ANONYMOUS_SESSIONS:
        return
    for session in reversed(sessions):
        state = await engine.runner.state(session["id"])
        if state.running or state.busy:
            continue
        # Never stop a live run to make room. The engine rechecks before entering
        # the runner's history-locked delete; concurrent admission can reject it.
        result = await run_async_cancellation_safe(delete_session_owned(
            session["id"], user_id=OWNER_PREFIX + session["id"], delete_workspace=False,
            require_idle=True,
        ))
        if not result["deleted"]:
            raise HTTPException(409, "旧匿名对话清理未完成，请稍后重试")
        return
    raise HTTPException(409, "匿名对话已达上限，当前都在运行，请先停止一个后重试")


@router.post("")
async def create_session(
    body: CreateSessionRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    from uuid import uuid4
    from blade_agent.host.sessions.anonymous import AnonymousSessionStore, AnonymousSessionLimitError, OWNER_PREFIX

    creator_id = auth.user_id
    if body.anonymous and (body.enabled_plugin_ids or body.disabled_plugin_ids or body.excluded_computers):
        raise HTTPException(422, "匿名会话不能配置个人插件或电脑")
    anonymous_id = str(uuid4()) if body.anonymous else None
    user_id = OWNER_PREFIX + anonymous_id if anonymous_id else creator_id
    engine = get_engine()
    if body.chat_group_id is not None:
        group_store = getattr(engine, "_chat_group_store", None)
        if group_store is None or await asyncio.to_thread(
            group_store.get, body.chat_group_id, user_id
        ) is None:
            raise HTTPException(404, "聊天分组不存在")

    staged_solution: Solution | None = None
    solution_scope = ExitStack()
    try:
        if isinstance(body.model, str) and body.model.strip():
            selected_model = await asyncio.to_thread(
                validate_model_selection, body.model, creator_id
            )
        else:
            default_resolver = getattr(engine, "resolve_default_model", None)
            selected_model = (
                await asyncio.to_thread(cast(Callable[[str], str | None], default_resolver), creator_id)
                if callable(default_resolver)
                else None
            )
        if anonymous_id:
            await _prepare_anonymous_model(engine, selected_model, auth)
        resolved_solution = await _resolve_session_solution_input(
            engine,
            body,
            creator_id,
            auth=auth,
            solution_scope=solution_scope,
        )
        staged_solution = resolved_solution.staged_solution
        if anonymous_id:
            _validate_anonymous_solution(resolved_solution)
        create_kwargs = _base_create_kwargs(body, user_id, selected_model)
        if body.enabled_plugin_ids or body.disabled_plugin_ids:
            enabled = {ResourceStore.validate_resource_name("plugins", name) for name in body.enabled_plugin_ids}
            disabled = {ResourceStore.validate_resource_name("plugins", name) for name in body.disabled_plugin_ids}
            create_kwargs["enabled_plugin_ids"] = tuple(sorted(
                name for name in enabled - disabled
                if name.startswith(("connector.builtin.", "connector.personal."))
            ))
        if anonymous_id:
            create_kwargs["session_id"] = anonymous_id
        if resolved_solution.session_input is not None:
            create_kwargs["solution_input"] = resolved_solution.session_input
        if _session_solution_imports_skills(resolved_solution):
            create_kwargs["registry_token"] = (
                resolved_solution.viewer_token or await _registry_token(auth)
            )
        memory_enabled = False if anonymous_id else body.memory_enabled
        if memory_enabled is None:
            pref = await asyncio.to_thread(
                lambda: get_user_db().get_preference(user_id, "memory.enabled")
            )
            memory_enabled = pref != "false"
        create_kwargs["memory_enabled"] = memory_enabled
        if resolved_solution.biz_role_id is not None:
            create_kwargs["biz_role_id"] = resolved_solution.biz_role_id
        port_pool = get_sandbox_port_pool()

        def _prepare_session_resources(sid: str, workspace: Path) -> None:
            del workspace
            engine.session_manager.index.record_initiator(sid, body.initiator)
            if anonymous_id:
                AnonymousSessionStore(engine._workspace / ".sessions.db").register(sid, creator_id)
            port_pool.ensure_user_block(user_id)
            if body.excluded_computers:
                excluded = set(body.excluded_computers)
                for computer in get_daemon_store().list_instances(user_id):
                    if computer.id in excluded:
                        get_session_computer_store().set_enabled(sid, computer.id, user_id, False)

        create_kwargs["pre_init_hook"] = _prepare_session_resources

        session_depth = guard_session_creation(engine, user_id, body)
        eager_sources = eager_mcp_sources(create_kwargs.get("mcp_sources", []))
        if eager_sources:
            try:
                create_kwargs["mcp_catalog"] = await discover_session_mcp_catalog(
                    eager_sources, user_id=user_id
                )
            except ValueError as exc:
                raise HTTPException(502, str(exc)) from exc
        def create_sandbox():
            created_session_id = engine.create_session(body.intent, **create_kwargs)
            record_sandbox_session(
                engine, created_session_id, body.parent_session_id, session_depth
            )
            return created_session_id

        if anonymous_id:
            await _make_anonymous_session_room(engine, creator_id)
        session_id = await _create_sandbox_with_cleanup(engine, create_sandbox, anonymous_id, user_id)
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
    except AnonymousSessionLimitError as exc:
        raise HTTPException(409, str(exc)) from exc
    except SandboxPortPoolExhausted as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        try:
            await _release_staged_solution(engine, staged_solution)
        finally:
            await run_sync_cancellation_safe(solution_scope.close)

    if not anonymous_id:
        from blade_agent.host.resources.default_plugins import enable_default_plugins

        await enable_default_plugins(
            engine.resources, engine._workspace / ".sessions.db", session_id, user_id,
            registry_token_for=lambda: _registry_token(auth),
            enabled_plugin_ids=frozenset(body.enabled_plugin_ids),
            disabled_plugin_ids=frozenset(body.disabled_plugin_ids),
        )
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
    session = await asyncio.to_thread(_get_session_or_404, engine, session_id)
    if session.user_id != auth.user_id and not _console_is_admin(auth):
        raise HTTPException(403, "Access denied")
    background = get_background_sessions().get(session_id)
    if await engine.has_running_chat(session_id) or (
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

    token = await _registry_token(auth)
    ready = asyncio.get_running_loop().create_future()

    class AdmissionObserver:
        def on_event(self, event: Any) -> None:
            if event.type == "chat:start" and not ready.done():
                ready.set_result(None)

    async def _run() -> None:
        try:
            result = await engine._chat(
                session_id, recovery_message, event_handler=AdmissionObserver(),
                registry_token=token,
            )
            if not ready.done():
                ready.set_exception(RuntimeError(getattr(result, "error", None) or "助手没有接受恢复请求"))
        finally:
            if get_background_sessions().get(session_id) is asyncio.current_task():
                get_background_sessions().pop(session_id, None)

    async def _run_reserved() -> None:
        try:
            await _run()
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
    session = await asyncio.to_thread(_get_session_or_404, engine, session_id)
    if session.user_id != auth.user_id and not _console_is_admin(auth):
        raise HTTPException(403, "Access denied")
    from blade_agent.server.socketio_handlers import stop_session

    result = await stop_session(
        session_id,
        sio=get_socketio_server(),
    )
    return result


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
    """Reload the capabilities fixed at creation: eager MCP catalogs and skills.

    Channel adapters call this after they add tools, so existing sessions get
    them from the next run without losing history.
    """
    engine = get_engine()

    def read_sources() -> list[dict[str, Any]]:
        session = _get_session_or_404(engine, session_id)
        if session.user_id != user_id:
            raise HTTPException(403, "Access denied")
        return engine.session_manager.read_mcp_sources_snapshot(session_id)

    try:
        sources = await asyncio.to_thread(read_sources)
    except KeyError:
        raise HTTPException(404, "Session not found") from None
    eager_sources = eager_mcp_sources(sources)
    if eager_sources:
        try:
            catalog = await discover_session_mcp_catalog(eager_sources, user_id=user_id)
        except ValueError as exc:
            raise HTTPException(502, str(exc)) from exc
        try:
            await asyncio.to_thread(engine.session_manager.replace_mcp_catalog, session_id, catalog, expected_sources=sources)
        except KeyError:
            raise HTTPException(404, "Session not found") from None
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
    def read_skills():
        skill_root = engine.session_manager.sandbox_skill_root(session_id)
        engine.skill_registry.invalidate_session_skills(skill_root)
        return len(engine.skill_registry.get_session_skills(skill_root))

    skills = {"copied": 0, "removed": 0, "preserved": await engine.with_session_skills_async(session_id, read_skills)}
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
    for session in candidates:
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
    origin = await asyncio.to_thread(_session_preview_origin, session_id)
    access_url = app_domain.sandbox_port_url(lease.host_port, session_id, request_origin=origin)
    if access_url is None:
        access_host = await asyncio.to_thread(
            lambda: get_session_access_host_store().get(session_id)
        )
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
    local_url = f"http://127.0.0.1:{lease.host_port}"
    message = f"这个应用可以使用端口 {lease.host_port}。"
    if access_url:
        message += (
            f"给用户看的访问地址是 {access_url}，它由平台按当前环境算好；"
            "交给用户和平台 ui.show 都用它，不要自己拼 host:port。"
        )
    else:
        message += "平台暂时算不出对外访问地址，按角色提示里没有访问地址时的说明处理。"
    message += (
        f"你自己在沙盒里用浏览器或 curl 自测时用 {local_url}，"
        "这个地址只在沙盒内可达，不要发给用户。"
    )
    if held:
        running = "；".join(
            f"{item['port']}（{item['command'] or '暂无运行记录'}）" for item in held
        )
        message += f"这个应用已经持有：{running}。要重启其中某个服务就直接用它的端口。"
    return {
        "port": lease.host_port,
        "access_url": access_url,
        "via_gateway": app_domain.is_sandbox_port_gateway_url(access_url, request_origin=origin),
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
    session = await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)
    preview_url = body.url.strip()
    parsed = urlparse(preview_url)
    origin = await asyncio.to_thread(_session_preview_origin, session_id)
    domain_port = app_domain.sandbox_port_from_url(preview_url, request_origin=origin)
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
    try:
        app_path = app_domain.sandbox_port_local_path(preview_url, session_id, port, request_origin=origin)
    except ValueError as exc:
        raise HTTPException(400, "无效的会话预览地址") from exc
    normalized_url = parsed._replace(
        scheme="http",
        netloc=f"{{HOST}}:{port}",
        path=app_path,
    ).geturl()
    if session.solution_id == "app-dev":
        scope_kind, scope_id = await asyncio.to_thread(_app_dev_port_scope, session_id)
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
        preview_path = app_path
        if parsed.query:
            preview_path += f"?{parsed.query}"
        if parsed.fragment:
            preview_path += f"#{parsed.fragment}"
        lease = await asyncio.to_thread(
            lambda: get_agent_board_store().register_port_preview(
                host_id=get_host_id(),
                scope_kind=scope_kind,
                scope_id=scope_id,
                runtime_user_id=session.user_id,
                host_port=port,
                preview_path=preview_path,
            )
        )
        if lease is None:
            raise HTTPException(409, "请先调用平台 ports.acquire 申请这个端口")
        normalized_url = _port_lease_url(port, preview_path, session_id, request_origin=origin)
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
                validate_group_session(
                    body.chat_group_id, current.solution_id,
                    solution_identity=current.solution_identity,
                )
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
        if (
            current.status.value == "running"
            or await engine.has_running_chat(session_id)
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
    require_idle: bool = False,
):
    engine = get_engine()
    session = await asyncio.to_thread(engine.get_session, session_id)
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
    if delete_workspace:
        expected = (container_group_workspace_path(session.chat_group_id)
                    if session.chat_group_id and session.workspace_path == container_group_workspace_path(session.chat_group_id)
                    else container_workspace_path(session_id))
        if (
            engine.session_manager.project_workspace_path(session_id) is not None
            or session.workspace_path != expected
        ):
            raise HTTPException(
                409,
                "只能同时删除这个会话自己的默认工作文件夹",
            )
        await engine.ensure_user_home_async(user_id)
        if session.chat_group_id and expected == container_group_workspace_path(session.chat_group_id):
            try:
                workspace_to_delete = await asyncio.to_thread(
                    engine.session_manager.group_workspace, user_id, session.chat_group_id
                )
            except ValueError as exc:
                raise HTTPException(409, str(exc)) from exc
        else:
            workspace_to_delete = await asyncio.to_thread(
                engine.session_manager.default_workspace_for_session, session_id
            )
        if workspace_to_delete is None or workspace_to_delete.is_symlink():
            raise HTTPException(
                409,
                "默认工作文件夹不是可直接删除的普通文件夹",
            )
    workspace_deleted = False
    container = (
        await asyncio.to_thread(board_store.get_by_owner_session, session_id)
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
            raise HTTPException(
                409,
                "还有任务没能停下来，请先在看板上停止它再删除这个对话",
            )
    if expected_chat_group_id is None and not require_idle:
        await _close_session_browser_tabs(session_id, user_id)
    try:
        condition: dict[str, Any] = ({"expected_chat_group_id": expected_chat_group_id} if expected_chat_group_id is not None else {})
        if require_idle:
            condition["require_idle"] = True
        deleted = await engine.delete_session_async(session_id, **condition)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    if deleted:
        # Idle-only cleanup must not close tabs before the engine can reject a
        # session that resumed after quota candidate selection.
        if expected_chat_group_id is not None or require_idle:
            await _close_session_browser_tabs(session_id, user_id)
        get_runtime_env_store().clear(session_id)
        await get_session_message_queue().delete_session_queue(session_id)
    if deleted and session.solution_id == "app-dev":
        get_agent_board_store().delete_session_port_leases(
            host_id=get_host_id(),
            session_id=session_id,
            runtime_user_id=session.user_id,
        )
    if deleted and workspace_to_delete is not None:
        def remove_workspace_files() -> bool:
            if not workspace_to_delete.exists():
                return False
            if session.chat_group_id and session.workspace_path == container_group_workspace_path(session.chat_group_id):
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
        from blade_agent.host.sandbox.browser_state import BrowserdDormant
        from blade_agent.host.sandbox._bss_mirror import mirror_target

        engine = get_engine()
        provider = await asyncio.to_thread(
            engine._build_sandbox_service_provider, user_id, session_id=session_id
        )
        try:
            endpoint = await provider.resolve_browserd_endpoint()
        except BrowserdDormant:
            return
        finally:
            await provider.disconnect()
        if endpoint is None:
            return
        base, headers = mirror_target("browser", provider._sandbox_user_id, binding=provider.runner_route)
        q = f"session={quote(session_id, safe='')}"
        async with internal_async_client(timeout=5.0) as client:
            resp = await client.get(f"{base}/tabs?{q}", headers=headers)
            tabs = (resp.json() or {}).get("data") or []
            for tab in tabs:
                tab_id = tab.get("id")
                if tab_id:
                    await client.delete(f"{base}/tabs/{tab_id}?{q}", headers=headers)
    except Exception:
        log.debug("close session browser tabs failed (non-fatal)", exc_info=True)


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
    session = _get_readable_session(engine, session_id, user_id)
    from .. import personal_models

    if session.model and personal_models.owns_model(session.user_id, session.model):
        profile = personal_models.configured_profile(session.user_id, session.model)
        if profile is None:
            raise HTTPException(422, personal_models.UNAVAILABLE)
        return engine.get_context_stats(
            session_id, context_window=profile.context_window,
            supports_vision=profile.supports_vision,
        )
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


@router.post("/{session_id}/rewind")
async def rewind(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)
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
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)
    try:
        return await engine.run_manual_compaction(session_id)
    except CompactionSkipped as exc:
        return {"status": "skipped", "message": f"无需整理：{exc}"}
    except ManualCompactionConflictError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc


@router.post("/{session_id}/checkout")
async def checkout(
    session_id: str, body: CheckoutRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)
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
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)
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




@router.get("/{session_id}/skill-stats")
async def get_skill_stats(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    return await engine.get_skill_stats(
        session_id, registry_token=await _registry_token(auth)
    )


@router.get("/{session_id}/skills")
async def list_session_skills(
    session_id: str, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)
    return await engine.list_session_skills(session_id)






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
    origin = _session_preview_origin(session_id)
    try:
        port = _preview_probe_port(parsed, request_origin=origin)
    except ValueError as exc:
        raise HTTPException(400, "无效的访问地址") from exc
    if parsed.scheme not in {"http", "https"} or port is None:
        raise HTTPException(400, "无效的访问地址")
    if port not in _allowed_preview_ports(session_id, session):
        raise HTTPException(400, "无效的访问地址")

    try:
        path = app_domain.sandbox_port_local_path(url, session_id, port, request_origin=origin)
    except ValueError as exc:
        raise HTTPException(400, "无效的会话预览地址") from exc
    if parsed.query:
        path = f"{path}?{parsed.query}"
    target = f"http://127.0.0.1:{port}{path}"
    requires_proxy = False
    try:
        headers = {}
        if os.environ.get("BLADE_SANDBOX_CLUSTER_URL") or os.environ.get("BLADE_SERVICE_SANDBOX_URL"):
            # Domain mode also supports remote BSS: probe the owning node,
            # never the BA host's development port.
            from blade_agent.host.sandbox._bss_mirror import preview_target
            base, headers = preview_target(engine._sandbox_subject_for_user(session.user_id), port)
            target = base + path
        req = urllib.request.Request(target, method="HEAD", headers=headers)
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

def _console_is_admin(auth: AuthenticatedUser) -> bool:
    return resolve_admin(get_user_db(), auth)
