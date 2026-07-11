"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import logging
import urllib.request
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, model_validator

from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.example_sessions import ensure_user_examples_imported
from blade_agent.host.sessions import TemplateId
from blade_agent.host.orchestrator.replay import ReplayModeError, validate_replay_source
from blade_agent.host.session_asset_store import SessionAssetError
from blade_agent.host.solutions import SolutionNotFound
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth, get_current_user_id, get_current_user_id_with_query_token,
    get_engine, get_registry_pat_for_user, get_runtime_env_store,
    get_sandbox_port_pool, get_software_factory_store, get_user_db,
)
from blade_agent.server.env_validation import coerce_runtime_env
from blade_agent.server.model_options import validate_allowed_model
from blade_agent.server.routes._session_workspace_helpers import (
    link_session_workspace_to_group,
    normalize_workspace_id,
)
from blade_agent.server.routes._session_import_export import (
    import_session_zip,
    _resolve_import_target as _session_import_target,
)
from blade_agent.server.routes._session_preview_proxy import session_preview_proxy_response
from blade_agent.server.routes.sessions_helpers import (
    _fallback_history_token_breakdown,
    _get_owned_session,
    _get_readable_session,
    _get_session_or_404,
    _get_session_turns,
    _search_hit_to_dict,
    _session_solution_subset,
    _session_to_dict,
)
from blade_agent.services.sandbox_port_pool import SandboxPortPoolExhausted

router = APIRouter(prefix="/api/sessions", tags=["sessions"])
log = logging.getLogger(__name__)

_resolve_import_target = _session_import_target


def _registry_token(auth: AuthenticatedUser) -> str | None:
    return get_registry_pat_for_user(auth.user_id, bearer_token=auth.token) or auth.token


class CreateSessionRequest(BaseModel):
    intent: str = ""
    solution_id: str | None = None
    session_solution_asset_id: str | None = None
    biz_role_id: str | None = None
    template_id: TemplateId | None = None
    primary_skill_id: str | None = None
    model: str | None = None
    enable_thinking: bool | None = None
    software_factory_id: int | None = None
    memory_enabled: bool | None = None
    is_persistent: bool = False
    env: dict[str, str] | None = None
    workspace_id: str | None = None
    disable_tools: list[str] | None = None
    compaction_ratio: float | None = Field(None, ge=0, lt=1)

    @model_validator(mode="after")
    def validate_top_level_ids(self) -> CreateSessionRequest:
        if self.solution_id and self.template_id:
            raise ValueError("solution_id and template_id are mutually exclusive")
        if self.solution_id and self.primary_skill_id:
            raise ValueError("solution_id and primary_skill_id are mutually exclusive")
        if self.session_solution_asset_id:
            if self.solution_id:
                raise ValueError(
                    "session_solution_asset_id and solution_id are mutually exclusive"
                )
            if self.template_id:
                raise ValueError(
                    "session_solution_asset_id and template_id are mutually exclusive"
                )
            if self.primary_skill_id:
                raise ValueError(
                    "session_solution_asset_id and primary_skill_id are mutually exclusive"
                )
        if self.biz_role_id and not (self.solution_id or self.session_solution_asset_id):
            raise ValueError("biz_role_id requires solution_id or session_solution_asset_id")
        return self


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
    intent: str | None = None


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


_VIBE_CODING_V2_ID = "vibe-coding-v2"
_VIBE_CODING_V2_RUNNING_TASK_STATUSES = {"queued", "starting", "running"}
_VIBE_CODING_V2_FRONTEND_PORT = 5000
_VIBE_CODING_V2_BACKEND_PORT = 5001


def _require_vibe_coding_v2_session(engine: Any, session_id: str, user_id: str) -> Any:
    session = _get_owned_session(engine, session_id, user_id)
    if getattr(session, "solution_id", None) != _VIBE_CODING_V2_ID:
        raise HTTPException(404, "Not a Vibe Coding V2 session")
    return session


def _find_vibe_coding_v2_project(workspace: Path, requested_path: str | None = None) -> Path:
    workspace = workspace.resolve()
    if requested_path:
        raw = Path(requested_path)
        if raw.is_absolute():
            raise HTTPException(400, "项目目录必须是工作区内的相对路径")
        candidate = (workspace / raw).resolve()
        try:
            candidate.relative_to(workspace)
        except ValueError as exc:
            raise HTTPException(400, "项目目录必须位于工作区内") from exc
        candidates = [candidate]
    else:
        candidates = [workspace]
        candidates.extend(
            sorted(
                (
                    child.resolve()
                    for child in workspace.iterdir()
                    if child.is_dir() and not child.name.startswith(".")
                ),
                key=lambda item: item.name,
            )
        )

    for candidate in candidates:
        frontend_package = candidate / "frontend" / "package.json"
        backend_app = candidate / "backend" / "app.py"
        if frontend_package.is_file() and backend_app.is_file():
            return candidate
    raise HTTPException(400, "未找到可启动的应用项目，请先让智能体创建 React + FastAPI 项目")


def _task_status_is_running(task: dict[str, Any]) -> bool:
    return str(task.get("status") or "") in _VIBE_CODING_V2_RUNNING_TASK_STATUSES


def _is_vibe_coding_v2_task(task: dict[str, Any], port: int) -> bool:
    description = str(task.get("description") or "")
    command = str(task.get("command") or "")
    return f"应用调试服务:{port}" in description or f"--port {port}" in command


def _session_host_ports(session_id: str) -> set[int]:
    ports: set[int] = set()
    for host_port in _session_host_port_map(session_id).values():
        ports.add(host_port)
    return ports


def _session_host_port_map(session_id: str) -> dict[int, int]:
    ports: dict[int, int] = {}
    try:
        for binding in get_sandbox_port_pool().list_by_session(session_id):
            ports[binding.container_port] = binding.host_port
    except AssertionError:
        pass
    return ports


def _probe_local_host_port(host_port: int, path: str = "/") -> bool:
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{host_port}{path}", method="HEAD")
        with urllib.request.urlopen(req, timeout=2) as resp:
            return resp.status < 500
    except Exception:
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{host_port}{path}", method="GET")
            with urllib.request.urlopen(req, timeout=2) as resp:
                return resp.status < 500
        except Exception:
            return False


def _vibe_coding_v2_debug_ports_reachable(session_id: str) -> bool:
    host_ports = _session_host_port_map(session_id)
    frontend_host_port = host_ports.get(_VIBE_CODING_V2_FRONTEND_PORT)
    backend_host_port = host_ports.get(_VIBE_CODING_V2_BACKEND_PORT)
    if frontend_host_port is None or backend_host_port is None:
        return False
    return _probe_local_host_port(frontend_host_port) and _probe_local_host_port(
        backend_host_port,
        "/health",
    )


@router.get("")
def list_sessions(
    template_id_prefix: str | None = None,
    solution_id: str | None = Query(None),
    q: str | None = Query(None),
    limit: int = Query(20, ge=1),
    offset: int = Query(0, ge=0),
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
    if normalized_q:
        result = engine.search_sessions(
            q=normalized_q,
            user_id=user_id,
            template_id_prefix=template_id_prefix or None,
            limit=limit,
            offset=offset,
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
        solution_id=solution_id or None,
    )
    sessions = engine.list_sessions(
        user_id=user_id,
        template_id_prefix=template_id_prefix or None,
        limit=limit,
        offset=offset,
        solution_id=solution_id or None,
    )
    return {
        "items": [_session_to_dict(session, user_id) for session in sessions],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


@router.post("")
def create_session(body: CreateSessionRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    try:
        validate_allowed_model(body.model)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    try:
        solution_id = body.solution_id
        session_solution = None
        biz_role_id = body.biz_role_id
        workspace_id = normalize_workspace_id(body.workspace_id)
        if workspace_id is not None and body.is_persistent:
            raise HTTPException(422, "workspace_id and is_persistent are mutually exclusive")
        if body.session_solution_asset_id:
            session_solution = engine.session_asset_store.load_solution(
                user_id,
                body.session_solution_asset_id,
            )
        if solution_id:
            solution = engine.solution_registry.get(solution_id)
            roles = list(getattr(solution, "roles", ()))
            whitelist = get_user_db().get_biz_role_whitelist(user_id, solution_id)
            available_roles = (
                roles
                if whitelist is None
                else [role for role in roles if role.id in set(whitelist)]
            )
            if not available_roles:
                raise HTTPException(403, "No available BizRole for this solution")
            if biz_role_id is None and len(available_roles) == 1:
                biz_role_id = available_roles[0].id
            elif biz_role_id is None:
                raise HTTPException(422, "biz_role_id is required for this solution")
            if biz_role_id not in {role.id for role in available_roles}:
                raise HTTPException(403, "BizRole is not available for this user")
        elif session_solution is not None:
            roles = list(getattr(session_solution, "roles", ()))
            available_role_ids = {role.id for role in roles}
            if roles and biz_role_id is None and len(roles) == 1:
                biz_role_id = roles[0].id
            elif roles and biz_role_id is None:
                raise HTTPException(422, "biz_role_id is required for this solution")
            if biz_role_id is not None and available_role_ids and biz_role_id not in available_role_ids:
                raise HTTPException(422, "BizRole does not exist in this solution")
        template_id = body.template_id
        enable_thinking = body.enable_thinking
        if enable_thinking is None:
            pref = get_user_db().get_preference(user_id, "llm.enable_thinking")
            if pref in {"true", "false"}:
                enable_thinking = pref == "true"
        create_kwargs = {
            "user_id": user_id,
            "model": body.model,
            "enable_thinking": enable_thinking,
            "solution_id": solution_id,
            "primary_skill_id": body.primary_skill_id,
            "is_persistent": body.is_persistent,
            "session_env": _validate_session_env(body.env) if body.env is not None else None,
            "workspace_id": workspace_id,
            "disable_tools": body.disable_tools,
            "compaction_ratio": body.compaction_ratio,
        }
        if session_solution is not None:
            create_kwargs["session_solution"] = session_solution
        memory_enabled = body.memory_enabled
        if memory_enabled is None:
            pref = get_user_db().get_preference(user_id, "memory.enabled")
            memory_enabled = pref != "false"
        create_kwargs["memory_enabled"] = memory_enabled
        if biz_role_id is not None:
            create_kwargs["biz_role_id"] = biz_role_id
        if template_id is not None:
            create_kwargs["template_id"] = template_id
        if workspace_id is not None:

            def _pre_workspace_hook(sid: str, workspace: Path) -> None:
                del sid
                link_session_workspace_to_group(workspace, workspace_id)

            create_kwargs["pre_workspace_hook"] = _pre_workspace_hook
        pre_init_hooks = []
        allocated_port_session_id: str | None = None
        port_pool = get_sandbox_port_pool()

        def _allocate_sandbox_ports(sid: str, workspace: Path) -> None:
            nonlocal allocated_port_session_id
            port_pool.allocate(sid)
            allocated_port_session_id = sid

        pre_init_hooks.append(_allocate_sandbox_ports)

        if body.software_factory_id is not None:
            sf_store = get_software_factory_store()
            sf_id = body.software_factory_id

            def _pre_init_hook(sid: str, workspace: Path) -> None:
                sf_store.ensure_session_share_link(sf_id, workspace)

            pre_init_hooks.append(_pre_init_hook)

        if pre_init_hooks:

            def _run_pre_init_hooks(sid: str, workspace: Path) -> None:
                for hook in pre_init_hooks:
                    hook(sid, workspace)

            create_kwargs["pre_init_hook"] = _run_pre_init_hooks
        session_id = engine.create_session(body.intent, **create_kwargs)
    except SolutionNotFound as exc:
        if "allocated_port_session_id" in locals() and allocated_port_session_id:
            get_sandbox_port_pool().release(allocated_port_session_id)
        raise HTTPException(422, str(exc)) from exc
    except SessionAssetError as exc:
        if "allocated_port_session_id" in locals() and allocated_port_session_id:
            get_sandbox_port_pool().release(allocated_port_session_id)
        raise HTTPException(getattr(exc, "status_code", 400), str(exc)) from exc
    except SandboxPortPoolExhausted as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        if "allocated_port_session_id" in locals() and allocated_port_session_id:
            get_sandbox_port_pool().release(allocated_port_session_id)
        # engine 抛 ValueError 主要场景：primary_skill_id 不在 registry
        raise HTTPException(422, str(exc)) from exc
    except Exception:
        if "allocated_port_session_id" in locals() and allocated_port_session_id:
            get_sandbox_port_pool().release(allocated_port_session_id)
        raise

    return {"session_id": session_id}


@router.get("/{session_id}")
def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    detail = _session_to_dict(session, user_id, include_env=True)
    detail["solution"] = _session_solution_subset(engine, session, user_id)
    # v2：单个 session detail 带上主 skill 快照，供 ship-attack 页面渲染骨架使用
    detail["primary_skill_snapshot"] = engine.session_manager.read_primary_skill_snapshot(
        session_id,
    )
    if detail["viewer_role"] == "owner":
        detail["session_setup"] = engine.session_manager.read_session_setup_snapshot(session_id)
    else:
        detail["session_setup"] = None
    return detail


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
def update_session(
    session_id: str,
    body: UpdateSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    if body.intent is not None:
        engine.session_manager.update_intent(session_id, body.intent.strip())
    session = _get_session_or_404(engine, session_id)
    return _session_to_dict(session, user_id)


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
async def delete_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    # 清理会话级临时环境变量，避免已删除会话的 runtime_env（可能含敏感值）长期驻留内存。
    get_runtime_env_store().clear(session_id)
    is_persistent = bool(getattr(session, "is_persistent", False))
    deleted = await engine.delete_session_async(session_id)
    # 持久会话的 docker 容器不随 delete_session_async 移除（仍在运行、宿主端口仍被占用）。
    # 此时若立刻释放端口池行，后续会话可能分配到同一宿主端口，导致 docker 启动新沙盒时端口冲突。
    # 因此保留端口池行，待容器被 reaper 回收 / reset 后，由 reconcile（按 sessions 表存在性）兜底释放。
    if deleted and not is_persistent:
        get_sandbox_port_pool().release(session_id)
    return {"deleted": deleted}


@router.get("/{session_id}/messages")
def get_session_messages(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return _get_session_turns(engine, session_id)


@router.post("/{session_id}/replay")
def create_replay_session(
    session_id: str,
    body: CreateReplaySessionRequest,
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
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    try:
        validate_replay_source(engine.session_manager, session_id)
    except ReplayModeError as exc:
        return {
            "session_id": session_id,
            "intent": session.intent,
            "supported": False,
            "reason": str(exc),
        }
    except Exception:
        return {
            "session_id": session_id,
            "intent": session.intent,
            "supported": True,
            "reason": None,
        }
    return {
        "session_id": session_id,
        "intent": session.intent,
        "supported": True,
        "reason": None,
    }
@router.get("/{session_id}/context-stats")
def get_session_context_stats(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.get_context_stats(session_id)


@router.get("/{session_id}/checkpoints")
def list_checkpoints(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.list_checkpoints(session_id)


@router.get("/{session_id}/history")
def get_session_history(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    payload = engine.list_history(session_id)
    nodes = payload.get("nodes", [])
    try:
        system_stats = engine.get_session_system_prompt_tokens(session_id)
        tools_stats = engine.estimate_session_tools_tokens(session_id)
        system_tokens = system_stats.get("system_prompt_tokens")
        tools_tokens = tools_stats.get("tools_tokens_estimate")
        if (
            not isinstance(system_tokens, int) or system_tokens < 0
            or not isinstance(tools_tokens, int) or tools_tokens < 0
        ):
            raise ValueError("invalid history token breakdown")
        payload["system_prompt_tokens"] = system_tokens
        payload["tools_tokens"] = tools_tokens
        payload["tokenizer_model"] = system_stats.get("model")
    except Exception:
        payload.update(_fallback_history_token_breakdown(nodes))
        payload["tokenizer_model"] = None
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
async def rewind(session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return await engine.rewind(
        session_id, body.checkpoint_id, mode=body.mode, linear=body.linear
    )


@router.post("/{session_id}/compact")
async def compact_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.run_manual_compaction(session_id)
    except ManualCompactionConflictError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc


@router.post("/{session_id}/checkout")
async def checkout(session_id: str, body: CheckoutRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.checkout(
            session_id,
            body.checkpoint_id,
            body.position,
            mode=body.mode,
            linear=body.linear,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/{session_id}/switch-branch")
async def switch_branch(session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.switch_branch(session_id, body.checkpoint_id)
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
    session = _get_owned_session(engine, session_id, user_id)
    if body.shared and bool(getattr(session, "is_persistent", False)):
        raise HTTPException(400, "持久会话不支持分享")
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
def list_background_tasks(
    session_id: str,
    debug: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.list_background_tasks(session_id, debug=debug)


@router.get("/{session_id}/skill-stats")
async def get_skill_stats(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    _get_owned_session(engine, session_id, auth.user_id)
    return await engine.get_skill_stats(session_id, registry_token=_registry_token(auth))


@router.get("/{session_id}/skills")
async def list_session_skills(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return await engine.list_session_skills(session_id)


@router.get("/{session_id}/background-tasks/{task_id}")
def get_background_task(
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
    task = engine.get_background_task_output(session_id, task_id, tail=tail, debug=debug)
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
def probe_session_url(session_id: str, url: str, user_id: str = Depends(get_current_user_id)):
    """Probe one of this session's mapped preview URLs from the server side."""
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or parsed.port is None:
        raise HTTPException(400, "无效的访问地址")
    if parsed.port not in _session_host_ports(session_id):
        raise HTTPException(403, "只能检测当前会话的访问地址")

    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    target = f"{parsed.scheme}://127.0.0.1:{parsed.port}{path}"
    try:
        req = urllib.request.Request(target, method="HEAD")
        with urllib.request.urlopen(req, timeout=3) as resp:
            reachable = resp.status < 500
    except Exception:
        reachable = False
    return {"reachable": reachable}


def _proxy_session_preview(
    session_id: str,
    host_port: int,
    proxy_path: str,
    request: Request,
    user_id: str,
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    if host_port not in _session_host_ports(session_id):
        raise HTTPException(403, "只能预览当前会话的访问地址")
    return session_preview_proxy_response(host_port, proxy_path, request)


@router.get("/{session_id}/preview-proxy/{host_port}/{proxy_path:path}")
def proxy_session_preview(
    session_id: str,
    host_port: int,
    proxy_path: str,
    request: Request,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Serve a mapped preview app through Blade and inject selection support."""
    return _proxy_session_preview(session_id, host_port, proxy_path, request, user_id)


@router.head("/{session_id}/preview-proxy/{host_port}/{proxy_path:path}", include_in_schema=False)
def head_proxy_session_preview(
    session_id: str,
    host_port: int,
    proxy_path: str,
    request: Request,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Check a mapped preview app through Blade without adding a second OpenAPI operation."""
    return _proxy_session_preview(session_id, host_port, proxy_path, request, user_id)

