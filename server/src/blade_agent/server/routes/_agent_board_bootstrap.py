"""Project bootstrap session helpers for Agent Board routes."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from pathlib import Path

from blade_agent.host.agent_board import AgentBoardProject, AgentBoardStore
from blade_agent.server.bridge import (
    broadcast_session_created,
)

from ..deps import (
    get_agent_board_store,
    get_background_sessions,
    get_engine,
    get_socketio_server,
)
from ._agent_board_messages import ProjectBootstrapOrigin, build_project_initial_message
from ..knowledge_context import build_knowledge_note

logger = logging.getLogger(__name__)
UNNAMED_TITLE = "未命名"


def rename_unnamed_project(
    store: AgentBoardStore,
    project: AgentBoardProject,
    generated_title: str,
) -> AgentBoardProject | None:
    """Apply an AI-generated title only while the project is still unnamed."""
    return store.update_name_if_matches(
        project.id,
        project.user_id,
        expected_name="",
        name=generated_title,
    )


def resolve_bootstrap_model(user_id: str) -> str | None:
    """Use the same server-side resolver as every other new session path."""
    return get_engine().resolve_default_model(user_id)


async def start_project_bootstrap(
    project: AgentBoardProject,
    user_id: str,
    *,
    solution_id: str,
    biz_role_id: str,
    pre_init_hook: Callable[[str, Path], None],
    resolve_dir_path: Callable[[str, Path], Path],
    get_user_home: Callable[[str], Path],
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
    model: str | None = None,
    enable_thinking: bool | None = None,
    bind_runtime: Callable[[str], None] | None = None,
    workspace_path: str | None = None,
    materialize_workspace: bool = True,
    prepare_runtime_assets: Callable[[str], Awaitable[None]] | None = None,
    origin: ProjectBootstrapOrigin = ProjectBootstrapOrigin.NEW,
    git_url: str = "",
    template_name: str = "",
    original_requirement: str = "",
    initial_mode: str = "executing",
    knowledge_base_ids: list[int] | None = None,
    reasoning_level: str | None = None,
    registry_token: str | None = None,
) -> str:
    engine = get_engine()
    store = get_agent_board_store()
    session_id = await asyncio.to_thread(
        engine.create_session,
        intent="",
        user_id=user_id,
        solution_id=solution_id,
        biz_role_id=biz_role_id,
        model=model,
        enable_thinking=enable_thinking,
        pre_init_hook=pre_init_hook,
        workspace_path=workspace_path,
        materialize_workspace=materialize_workspace,
        pre_workspace_hook=(
            (lambda session_id, _path: bind_runtime(session_id))
            if bind_runtime is not None
            else None
        ),
        defer_solution_init=prepare_runtime_assets is not None,
        **({"sandbox_version": None} if not materialize_workspace else {}),
    )
    try:
        if prepare_runtime_assets is not None:
            await prepare_runtime_assets(session_id)
        store.add_session(
            project_id=project.id,
            session_id=session_id,
            session_type="conversation",
            label=UNNAMED_TITLE,
            solution_id=solution_id,
            biz_role_id=biz_role_id,
        )
        engine.session_manager.clear_standalone_workspace_path(session_id)
        copied_uploads = _copy_bootstrap_uploads(
            project,
            user_id,
            session_id,
            resolve_dir_path,
            get_user_home,
            uploaded_files,
        )
    except Exception:
        await engine.delete_session_async(session_id)
        raise
    message = build_project_initial_message(
        project,
        uploaded_files=copied_uploads,
        has_include=has_include,
        origin=origin,
        git_url=git_url,
        template_name=template_name,
        original_requirement=original_requirement,
    )
    sio = get_socketio_server()
    await broadcast_session_created(sio, user_id, session_id)
    async def _run_bootstrap() -> None:
        try:
            if initial_mode != "executing":
                await engine.switch_mode(session_id, initial_mode, event_handler=None)
            kb_note = None
            if knowledge_base_ids:
                kb_note = await build_knowledge_note(
                    kb_ids=knowledge_base_ids, registry_token=registry_token
                )
            token_scope = engine._scoped_registry_token(session_id, registry_token) if registry_token else contextlib.nullcontext()
            with token_scope:
                await engine.chat(
                    session_id, message, display_message=message,
                    headless=False, event_handler=None,
                    reasoning_level_override=reasoning_level,
                    registry_token=registry_token,
                    kb_note=kb_note,
                )
        except asyncio.CancelledError:
            # Cancelling the local observer does not interrupt the runner.
            raise
        except Exception as exc:
            logger.exception(
                "[agent-board] project bootstrap failed: project=%d session=%s",
                project.id,
                session_id,
            )
            await sio.emit(
                "system:error",
                {"message": str(exc), "session_id": session_id},
                room=session_id,
            )
        finally:
            if get_background_sessions().get(session_id) is asyncio.current_task():
                get_background_sessions().pop(session_id, None)

    bg_task = asyncio.create_task(
        _run_bootstrap(), name=f"agent-board-bootstrap:{session_id}"
    )
    get_background_sessions()[session_id] = bg_task
    return session_id


def _copy_bootstrap_uploads(
    project: AgentBoardProject,
    user_id: str,
    session_id: str,
    resolve_dir_path: Callable[[str, Path], Path],
    get_user_home: Callable[[str], Path],
    uploaded_files: list[str] | None,
) -> list[str]:
    if not uploaded_files:
        return []
    return list(uploaded_files)
