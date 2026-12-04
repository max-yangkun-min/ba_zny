"""Specialized session preparation for the Go-owned public create endpoint."""

from __future__ import annotations

import asyncio
import re
import shutil
from contextlib import ExitStack
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.session_asset_store import SessionAssetError
from blade_agent.host.sessions.anonymous import anonymous_session_id
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CorruptedSessionError,
    CreateFromSessionSnapshot,
    CreateWithLatestSolution,
    SessionSolutionIdentity,
    SolutionInitFailed,
    SolutionNotFound,
    session_solution_identity_to_dict,
)
from blade_agent.host.solutions.remote_sync import RemoteSolutionError, RemoteSolutionManifestError
from blade_agent.host.tool_host.session_mcp import discover_session_mcp_catalog
from blade_agent.server import service_auth
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_engine
from .sessions import (
    SessionSolutionSelection,
    McpSourceRequest,
    _prepare_anonymous_model,
    _registry_token,
    _release_staged_solution,
    _resolve_session_solution_input,
    _session_solution_imports_skills,
    _validate_anonymous_solution,
)

router = APIRouter(
    prefix="/internal/runner/session-creation",
    include_in_schema=False,
    dependencies=[Depends(service_auth.require_service_auth)],
)


class CreationIdentity(BaseModel):
    session_id: str
    user_id: str
    token: str = Field(default="", repr=False)

    def auth(self) -> AuthenticatedUser:
        return AuthenticatedUser(user_id=self.user_id, username="", avatar_url=None, token=self.token)


class SolutionPreparation(CreationIdentity):
    creator_id: str
    request: SessionSolutionSelection


class EagerDiscovery(BaseModel):
    user_id: str
    sources: list[McpSourceRequest]


class SessionActivation(CreationIdentity):
    enabled_plugin_ids: list[str]
    disabled_plugin_ids: list[str]


class AnonymousModelCheck(CreationIdentity):
    model: str | None = None


def _owned_session(engine: Any, lookup: CreationIdentity) -> Any:
    session = engine.get_session(lookup.session_id)
    if session is None or session.user_id != lookup.user_id:
        raise HTTPException(404, "找不到会话")
    return session


@router.post("/solution")
async def prepare_solution(lookup: SolutionPreparation) -> dict[str, Any]:
    sid, owner, body = lookup.session_id, lookup.user_id, lookup.request
    if not (
        re.fullmatch(r"[0-9]{4}-[0-9]{4}-[0-9]{4}-[a-f0-9]{8}", sid)
        or anonymous_session_id(owner) == sid
    ):
        raise HTTPException(422, "无效的会话编号")
    engine = get_engine()
    scope = ExitStack()
    creator_auth = AuthenticatedUser(
        user_id=lookup.creator_id, username="", avatar_url=None, token=lookup.token,
    )
    staged_solution = None
    try:
        resolved = await _resolve_session_solution_input(
            engine, body, lookup.creator_id, auth=creator_auth, solution_scope=scope
        )
        staged_solution = resolved.staged_solution
        if body.anonymous:
            _validate_anonymous_solution(resolved)
        source = resolved.session_input
        if source is None:
            raise HTTPException(422, "找不到 Solution")
        registry_token = None
        if _session_solution_imports_skills(resolved):
            registry_token = resolved.viewer_token or await _registry_token(creator_auth)
        return await run_sync_cancellation_safe(
            _prepare_solution_files, engine, sid, owner, source, resolved.biz_role_id,
            registry_token, body.chat_group_id,
        )
    except RemoteSolutionManifestError as exc:
        raise HTTPException(422, exc.user_message) from exc
    except RemoteSolutionError as exc:
        raise HTTPException(502, str(exc)) from exc
    except CorruptedSessionError as exc:
        raise HTTPException(409, str(exc)) from exc
    except SessionAssetError as exc:
        raise HTTPException(getattr(exc, "status_code", 400), str(exc)) from exc
    except (SolutionNotFound, ValueError) as exc:
        raise HTTPException(422, str(exc)) from exc
    finally:
        try:
            await _release_staged_solution(engine, staged_solution)
        finally:
            await run_sync_cancellation_safe(scope.close)


def _prepare_solution_files(
    engine: Any, sid: str, owner: str, source: Any, role_id: str | None,
    registry_token: str | None, group: str | None,
) -> dict[str, Any]:
    if isinstance(source, CreateWithLatestSolution):
        solution, _ = engine.solution_for_new_session(source.solution_ref)
        identity = SessionSolutionIdentity.from_source_ref(source.solution_ref)
    else:
        solution = source.solution
        identity = source.solution_identity
    from blade_agent.host.sessions.chat_groups import validate_group_session

    validate_group_session(group, identity.solution_id, solution_identity=identity)
    role_id = engine._resolve_solution_biz_role(solution, role_id)
    role = solution.role(role_id)
    home = engine._ensure_user_home(owner)
    skill_root = home / ".blade" / "runtime" / sid / "skills"
    if isinstance(source, CreateFromSessionSnapshot):
        engine._copy_session_solution_skills(skill_root, source, role_id)
    else:
        engine._materialize_session_solution_skills(skill_root, solution, identity, role_id, registry_token)
    engine._write_session_setup_snapshot(sid, solution, identity, role_id)
    if not isinstance(identity.source_ref, BuiltinSolutionRef):
        target = engine.session_manager.blade_meta_dir(sid) / "session-solution"
        shutil.copytree(solution.source_dir, target, symlinks=True)
    return {
        "identity": session_solution_identity_to_dict(identity),
        "role": role_id,
        "mode": solution.effective_initial_mode(role_id) or "executing",
        "init": (role.setup_dir / "init" / "run.sh").is_file(),
    }


@router.post("/init")
async def initialize_solution(lookup: CreationIdentity) -> dict[str, bool]:
    engine = get_engine()

    def load():
        session = _owned_session(engine, lookup)
        return session, engine.get_session_solution(lookup.session_id)

    session, solution = await asyncio.to_thread(load)
    if solution is None:
        raise HTTPException(422, "找不到会话的 Solution")
    try:
        await engine._run_solution_init_async(lookup.session_id, solution, session.biz_role_id)
    except SolutionInitFailed as exc:
        raise HTTPException(422, exc.user_message) from exc
    return {"ok": True}


@router.post("/eager-mcp")
async def discover_eager_mcp(lookup: EagerDiscovery) -> dict[str, Any]:
    try:
        return await discover_session_mcp_catalog(
            [source.model_dump() for source in lookup.sources], user_id=lookup.user_id
        )
    except ValueError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.post("/activation")
async def activate_creation_resources(lookup: SessionActivation) -> dict[str, bool]:
    from blade_agent.host.resources.default_plugins import enable_default_plugins

    engine = get_engine()

    await asyncio.to_thread(_owned_session, engine, lookup)
    await enable_default_plugins(
        engine.resources, engine._workspace / ".sessions.db", lookup.session_id, lookup.user_id,
        registry_token_for=lambda: _registry_token(lookup.auth()),
        enabled_plugin_ids=frozenset(lookup.enabled_plugin_ids),
        disabled_plugin_ids=frozenset(lookup.disabled_plugin_ids),
    )
    return {"ok": True}


@router.post("/anonymous-model")
async def check_anonymous_model(lookup: AnonymousModelCheck) -> dict[str, bool]:
    await _prepare_anonymous_model(get_engine(), lookup.model, lookup.auth())
    return {"ok": True}


@router.post("/anonymous-sandbox-teardown")
async def teardown_anonymous_sandbox(lookup: CreationIdentity) -> dict[str, bool]:
    """Reset the dedicated sandbox before Go releases the anonymous slot."""
    if anonymous_session_id(lookup.user_id) != lookup.session_id:
        raise HTTPException(422, "无效的匿名会话")
    engine = get_engine()
    await asyncio.to_thread(_owned_session, engine, lookup)
    from blade_agent.host._async_io import run_async_cancellation_safe

    await run_async_cancellation_safe(engine._delete_anonymous_computer_owned(lookup.user_id))
    return {"ok": True}
