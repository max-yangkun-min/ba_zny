"""Owner-only, all-or-nothing configuration upgrades for sandbox sessions."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from contextlib import ExitStack, contextmanager
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, model_validator

from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.skills import SessionSkillFile
from blade_agent.host.sessions.chat_groups import validate_group_session
from blade_agent.host.sessions.mcp_sources import eager_mcp_sources, private_file_lock, write_private_json
from blade_agent.host.session_skill_mutation import SessionSkillMutationCoordinator
from blade_agent.host.session_asset_store import SessionAssetError
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CreateWithLatestSolution,
    SessionSolutionIdentity,
    SolutionNotFound,
    session_solution_identity_to_json,
)
from blade_agent.host.solutions.remote_sync import (
    RemoteSolutionError,
    SolutionNotVisibleError,
)
from blade_agent.host.tool_host.session_mcp import (
    SessionMcpConfigurationError,
    SessionMcpDiscoveryError,
    discover_session_mcp_catalog,
)
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import validate_model_selection
from .sessions_helpers import ensure_session_user_home
from .sessions import (
    BuiltinSolutionRefRequest,
    SessionSolutionSelection,
    HubSolutionRefRequest,
    McpSourceRequest,
    _get_session_or_404,
    _registry_token,
    _release_staged_solution,
    _resolve_session_solution_input,
    _validate_session_env,
    _validate_formal_solution_role,
)

router = APIRouter(prefix="/api/sessions", tags=["sessions"])
logger = logging.getLogger(__name__)


class UpdateSessionConfigurationRequest(BaseModel):
    model_config = {"extra": "forbid"}
    version: str = Field(min_length=1, max_length=128)
    expected_revision: int | None = Field(None, ge=0)
    solution_ref: BuiltinSolutionRefRequest | HubSolutionRefRequest | None = Field(
        None, discriminator="source"
    )
    solution_id: str | None = None
    session_solution_asset_id: str | None = None
    session_solution_files: list[SessionSkillFile] | None = Field(None, min_length=1, max_length=10_000)
    biz_role_id: str | None = None
    model: str | None = None
    enable_thinking: bool | None = None
    memory_enabled: bool | None = None
    env: dict[str, str] | None = None
    disable_tools: list[str] | None = None
    mcp_sources: list[McpSourceRequest] | None = Field(None, max_length=8)
    skip_confirmations: bool | None = None
    compaction_ratio: float | None = Field(None, ge=0, lt=1)
    compaction_preference: Literal["default", "economical"] = "default"

    @model_validator(mode="after")
    def validate_patch(self) -> UpdateSessionConfigurationRequest:
        nullable = {"enable_thinking", "compaction_ratio", "expected_revision"}
        for name in self.model_fields_set - nullable:
            if getattr(self, name) is None:
                raise ValueError(f"{name} 不允许 null；保留原值请省略该字段")
        selectors = (
            self.solution_ref,
            self.solution_id,
            self.session_solution_asset_id,
            self.session_solution_files,
        )
        if sum(value is not None for value in selectors) > 1:
            raise ValueError("只能指定一个 Solution 来源")
        ids = [source.id for source in self.mcp_sources or []]
        if len(ids) != len(set(ids)):
            raise ValueError("MCP 来源 ID 不能重复")
        return self


class EffectiveSessionConfiguration(BaseModel):
    solution_identity: dict[str, Any] | None
    solution_version: str | None
    biz_role_id: str | None
    biz_role_version: str | None
    model: str | None
    enable_thinking: bool | None
    memory_enabled: bool
    env: dict[str, str]
    disable_tools: list[str]
    mcp_sources: list[dict[str, Any]]
    skip_confirmations: bool
    compaction_ratio: float | None
    compaction_preference: Literal["default", "economical"]


class SessionConfigurationResponse(BaseModel):
    session_id: str
    version: str | None
    revision: int
    configuration: EffectiveSessionConfiguration


def _owned_sandbox(engine: Any, sid: str, user: str) -> Any:
    info = _get_session_or_404(engine, sid)
    if info.user_id != user:
        raise HTTPException(403, "Access denied")
    if info.replay_state is not None:
        raise HTTPException(422, "回放会话不支持配置升级")
    ensure_session_user_home(engine, info)
    return info


def _metadata(manager: Any, sid: str) -> dict[str, Any]:
    path = manager.resource_meta_dir(sid) / "session-configuration.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


def _configuration(engine: Any, sid: str) -> dict[str, Any]:
    manager = engine.session_manager
    info = engine.get_session(sid)
    setup = manager.read_session_setup_snapshot(sid) or {}
    if isinstance(info.solution_ref, BuiltinSolutionRef):
        solution = engine.solution_registry.get(info.solution_ref.name)
        setup = {
            **setup,
            "solution_version": solution.version,
            "biz_role_version": solution.role(info.biz_role_id).version,
        }
    runtime = manager.get_session_config(sid)
    return {
        "solution_identity": setup.get("solution_identity"),
        "solution_version": setup.get("solution_version"),
        "biz_role_id": info.biz_role_id,
        "biz_role_version": setup.get("biz_role_version"),
        "model": runtime.model,
        "enable_thinking": runtime.enable_thinking,
        "memory_enabled": info.memory_enabled,
        "env": info.session_env or {},
        "disable_tools": list(info.disable_tools or ()),
        "mcp_sources": manager.read_mcp_sources(sid),
        "skip_confirmations": manager.skip_confirmations(sid),
        "compaction_ratio": info.compaction_ratio,
        "compaction_preference": info.compaction_preference,
    }


def read_configuration(engine: Any, sid: str, user: str) -> dict[str, Any]:
    _owned_sandbox(engine, sid, user)
    manager = engine.session_manager
    with (
        SessionSkillMutationCoordinator().lock(manager.sandbox_skill_root(sid)),
        private_file_lock(manager.resource_meta_dir(sid), "configuration.lock"),
    ):
        _owned_sandbox(engine, sid, user)
        meta = _metadata(manager, sid)
        return {
            "session_id": sid,
            "version": meta.get("version"),
            "revision": meta.get("revision", 0),
            "configuration": _configuration(engine, sid),
        }


@router.get("/{session_id}/configuration", response_model=SessionConfigurationResponse)
async def get_configuration(
    session_id: str, auth: AuthenticatedUser = Depends(deps.get_current_auth)
):
    return await asyncio.to_thread(
        read_configuration, deps.get_engine(), session_id, auth.user_id
    )


@router.patch(
    "/{session_id}/configuration", response_model=SessionConfigurationResponse
)
async def update_configuration(
    session_id: str,
    body: UpdateSessionConfigurationRequest,
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
):
    await asyncio.to_thread(_owned_sandbox, deps.get_engine(), session_id, auth.user_id)
    try:
        return await deps.get_runner_internal_client().request(
            "history/configuration",
            {
                "session_id": session_id,
                "user_id": auth.user_id,
                "configuration": body.model_dump(mode="json", exclude_unset=True),
                "auth_token": auth.token,
            },
            timeout=120,
        )
    except httpx.HTTPStatusError as exc:
        response = exc.response
        if response.status_code == 422:
            try:
                error = await asyncio.to_thread(response.json)
            except ValueError:
                error = None
            # Go only sets detail for explicitly approved configuration guidance.
            if isinstance(error, dict) and isinstance(error.get("detail"), str):
                raise HTTPException(422, error["detail"]) from exc
        raise HTTPException(response.status_code, "配置升级失败：" + response.text) from exc


async def upgrade_configuration_owned(
    engine: Any, payload: dict[str, Any]
) -> dict[str, Any]:
    """Go holds the session writer until this entire callback has finished."""
    sid, user = payload["session_id"], payload["user_id"]
    body = UpdateSessionConfigurationRequest.model_validate(payload["configuration"])
    info = await asyncio.to_thread(_owned_sandbox, engine, sid, user)
    patch = body.model_dump(
        mode="json", exclude_unset=True, exclude={"expected_revision"}
    )
    digest = await asyncio.to_thread(
        lambda: hashlib.sha256(
            json.dumps(patch, sort_keys=True, ensure_ascii=False).encode()
        ).hexdigest()
    )
    previous = await asyncio.to_thread(_metadata, engine.session_manager, sid)
    if previous.get("version") == body.version:
        if previous.get("request_digest") != digest:
            raise HTTPException(409, "同一配置版本不能提交不同内容")
        return await asyncio.to_thread(read_configuration, engine, sid, user)
    applied_versions = dict(previous.get("applied_versions", {}))
    if previous.get("version") is not None:
        applied_versions[previous["version"]] = previous["request_digest"]
    if body.version in applied_versions:
        raise HTTPException(
            409, "该配置版本已被后续升级覆盖，请查询当前配置后提交新版本"
        )
    if body.expected_revision is not None and body.expected_revision != previous.get(
        "revision", 0
    ):
        raise HTTPException(409, "会话配置已变化，请重新查询后提交")
    settings: dict[str, Any] = {}
    if "model" in patch:
        assert body.model is not None
        settings["model"] = await asyncio.to_thread(
            validate_model_selection, body.model, user
        )
    for name in ("memory_enabled", "compaction_ratio", "compaction_preference"):
        if name in patch:
            settings[name] = patch[name]
    if "env" in patch:
        settings["session_env"] = json.dumps(
            _validate_session_env(body.env), ensure_ascii=False
        )
    if "disable_tools" in patch:
        settings["disable_tools_json"] = json.dumps(body.disable_tools)

    sources = None
    catalog = None
    old_sources = None
    if "mcp_sources" in patch:
        old_sources = await asyncio.to_thread(
            engine.session_manager.read_mcp_sources_snapshot, sid
        )
        old_by_id = {source["id"]: source for source in old_sources}
        sources = []
        for source in body.mcp_sources or []:
            value = source.model_dump()
            if "bearer_token" not in source.model_fields_set:
                old = old_by_id.get(source.id, {})
                value["bearer_token"] = old.get("bearer_token")
                if old.get("credential_revoked"):
                    raise HTTPException(422, "已撤销的 MCP 来源需要显式提交新凭据")
            sources.append(value)
        try:
            eager_sources = eager_mcp_sources(sources)
            catalog = await discover_session_mcp_catalog(eager_sources, user_id=user) if eager_sources else {}
        except SessionMcpConfigurationError as exc:
            detail = {
                "code": "mcp_configured_tools_missing",
                "source_id": exc.source_id,
                "missing_tools": exc.missing_tools,
                "missing_count": exc.missing_count,
            }
            logger.warning(
                "mcp_configured_tools_missing %s",
                json.dumps({**detail, "session_id": sid, "discovered_count": exc.discovered_count}),
            )
            raise HTTPException(422, detail) from exc
        except SessionMcpDiscoveryError as exc:
            raise HTTPException(502, str(exc)) from exc

    solution = None
    identity = None
    resolved = None
    solution_scope = ExitStack()
    role = body.biz_role_id if "biz_role_id" in patch else info.biz_role_id
    try:
        if any(
            name in patch
            for name in ("solution_ref", "solution_id", "session_solution_asset_id", "session_solution_files")
        ):
            request = SessionSolutionSelection(
                **{
                    name: patch[name]
                    for name in (
                        "solution_ref",
                        "solution_id",
                        "session_solution_asset_id",
                        "session_solution_files",
                    )
                    if name in patch
                },
                biz_role_id=role,
            )
            resolved = await _resolve_session_solution_input(
                engine,
                request,
                user,
                solution_scope=solution_scope,
                auth=AuthenticatedUser(
                    user_id=user,
                    username="",
                    avatar_url=None,
                    token=payload.get("auth_token")
                    or payload.get("registry_token")
                    or "",
                ),
            )
            if isinstance(resolved.session_input, CreateWithLatestSolution):
                solution, _ = await asyncio.to_thread(
                    engine.solution_for_new_session,
                    resolved.session_input.solution_ref,
                    viewer_token=resolved.viewer_token,
                )
                identity = SessionSolutionIdentity.from_source_ref(
                    resolved.session_input.solution_ref
                )
            else:
                assert resolved.session_input is not None
                solution = resolved.session_input.solution
                identity = resolved.session_input.solution_identity
        elif "biz_role_id" in patch:
            solution = await asyncio.to_thread(engine.get_session_solution, sid)
            identity = info.solution_identity
            if solution is None:
                raise HTTPException(422, "会话没有可更新角色的 Solution")
            if identity is not None and identity.source_ref is not None:
                role = await asyncio.to_thread(
                    _validate_formal_solution_role, engine, user, solution, role
                )
        if solution is not None:
            validate_group_session(
                info.chat_group_id, solution.id, solution_identity=identity
            )
            original = await asyncio.to_thread(engine.get_session_solution, sid)

            def system_policy(value: Any) -> tuple[bool, bool, bool]:
                return (
                    getattr(value, "skill_tools_enabled", True),
                    getattr(value, "layout_type", "default") == "solution-app",
                    getattr(value, "id", "") == "night_build",
                )

            if system_policy(original) != system_policy(solution):
                raise HTTPException(
                    422,
                    "配置升级不能改变 system 前缀：请保留方案的 Skill 开关、应用界面类型和 night_build 安全策略",
                )
        token = payload.get("registry_token")
        if solution is not None:
            resolved_role = engine._resolve_solution_biz_role(solution, role)
            if token is None and (
                solution.imported_skills or solution.role(resolved_role).imported_skills
            ):
                token = resolved.viewer_token if resolved is not None else None
                if token is None:
                    token = await _registry_token(
                        AuthenticatedUser(
                            user_id=user,
                            username="",
                            avatar_url=None,
                            token=payload.get("auth_token") or "",
                        )
                    )
        return await run_sync_cancellation_safe(
            _commit,
            engine,
            sid,
            user,
            body,
            digest,
            previous,
            settings,
            sources,
            catalog,
            solution,
            identity,
            role,
            token,
            old_sources,
        )
    except SessionAssetError as exc:
        raise HTTPException(getattr(exc, "status_code", 422), str(exc)) from exc
    except SolutionNotVisibleError as exc:
        raise HTTPException(404, str(exc)) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    except SolutionNotFound as exc:
        raise HTTPException(422, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        try:
            if resolved is not None:
                await _release_staged_solution(engine, resolved.staged_solution)
        finally:
            await run_sync_cancellation_safe(solution_scope.close)


def _commit(
    engine: Any,
    sid: str,
    user: str,
    body: UpdateSessionConfigurationRequest,
    digest: str,
    previous: dict[str, Any],
    settings: dict[str, Any],
    sources: Any,
    catalog: Any,
    solution: Any,
    identity: Any,
    role: str | None,
    token: str | None,
    old_sources: list[dict[str, Any]] | None,
) -> dict[str, Any]:
    manager = engine.session_manager
    root = manager.resource_meta_dir(sid)
    result: dict[str, Any] = {}

    @contextmanager
    def publication():
        with (
            private_file_lock(root.parent, "mcp-lifecycle.lock"),
            private_file_lock(root, "configuration.lock"),
            private_file_lock(manager.blade_meta_dir(sid), "configuration.lock"),
        ):
            yield

    def publish(_solution: Any = None, resolved_role: str | None = None) -> None:
        nonlocal result
        current = _owned_sandbox(engine, sid, user)
        if solution is not None:
            validate_group_session(
                current.chat_group_id, solution.id, solution_identity=identity
            )
        if (
            old_sources is not None
            and manager.read_mcp_sources(sid, include_credentials=True) != old_sources
        ):
            raise HTTPException(409, "MCP 来源或凭据已变化，请重新提交配置升级")
        files = [
            root / name
            for name in (
                "mcp-sources.json",
                "mcp-credentials.json",
                "mcp-tool-catalog.json",
                "skip-confirmations",
                "session-configuration.json",
            )
        ]
        backups = {
            path: path.read_bytes() if path.is_file() else None for path in files
        }
        generation = previous.get("publication_generation", 0) + 1
        metadata = {
            **previous,
            "publication_generation": generation,
            "version": body.version,
            "request_digest": digest,
            "applied_versions": {
                **previous.get("applied_versions", {}),
                **(
                    {previous["version"]: previous["request_digest"]}
                    if previous.get("version") is not None
                    else {}
                ),
                body.version: digest,
            },
            "revision": previous.get("revision", 0) + 1,
        }
        if "enable_thinking" in body.model_fields_set:
            metadata["enable_thinking"] = body.enable_thinking

        def commit(_solution: Any = None, resolved_role: str | None = None) -> None:
            if solution is not None:
                settings.update(
                    solution_identity_json=session_solution_identity_to_json(identity),
                    biz_role_id=resolved_role,
                )
            if sources is not None:
                write_private_json(
                    root / "mcp-sources.json",
                    [
                        {
                            key: value
                            for key, value in source.items()
                            if key != "bearer_token"
                        }
                        for source in sources
                    ],
                )
                write_private_json(
                    root / "mcp-credentials.json",
                    {
                        source["id"]: source["bearer_token"]
                        for source in sources
                        if source.get("bearer_token")
                    },
                )
                manager.save_mcp_catalog(sid, catalog)
            if "skip_confirmations" in body.model_fields_set:
                if body.skip_confirmations:
                    manager.save_skip_confirmations(sid)
                else:
                    (root / "skip-confirmations").unlink(missing_ok=True)
            write_private_json(root / "session-configuration.json", metadata)
            manager.index.update_configuration(sid, settings)

        try:
            write_private_json(
                root / "session-configuration.json",
                {**previous, "publication_generation": generation},
            )
            commit(_solution, resolved_role)
        except BaseException:
            for path, content in backups.items():
                if path.name == "session-configuration.json":
                    continue
                if content is None:
                    path.unlink(missing_ok=True)
                else:
                    path.write_bytes(content)
            write_private_json(
                root / "session-configuration.json",
                {**previous, "publication_generation": generation + 1},
            )
            raise
        result = {
            "session_id": sid,
            "version": body.version,
            "revision": metadata["revision"],
        }

    with SessionSkillMutationCoordinator().lock(manager.sandbox_skill_root(sid)):
        if solution is not None:
            engine.replace_session_solution_snapshot(
                sid,
                solution,
                solution_identity=identity,
                biz_role_id=role,
                registry_token=token,
                preserve_user_skills=True,
                commit_configuration=publish,
                publication_context=publication,
            )
        else:
            with publication():
                publish()
        with private_file_lock(root, "configuration.lock"):
            result["configuration"] = _configuration(engine, sid)
        return result
