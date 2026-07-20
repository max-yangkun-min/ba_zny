"""Project bootstrap session helpers for Agent Board routes."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from pathlib import Path

from blade_agent.host.agent_board.local_git import LocalProjectRepository
from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.server.bridge import create_socket_bridge, status_room

from ..deps import (
    get_agent_board_store,
    get_background_sessions,
    get_engine,
    get_socketio_server,
)
from ._agent_board_messages import (
    build_project_bootstrap_display_message,
    build_project_bootstrap_message,
)
from ._agent_board_uploads import copy_project_uploads_to_session

logger = logging.getLogger(__name__)


def resolve_bootstrap_model(user_id: str) -> str | None:
    """Use the same server-side resolver as every other new session path."""
    return get_engine().resolve_default_model(user_id)


def start_project_bootstrap(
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
    auto_name: bool = False,
) -> str:
    engine = get_engine()
    store = get_agent_board_store()
    session_id = engine.create_session(
        intent="",
        user_id=user_id,
        solution_id=solution_id,
        biz_role_id=biz_role_id,
        model=model,
        enable_thinking=enable_thinking,
        pre_init_hook=pre_init_hook,
    )
    store.add_session(
        project_id=project.id,
        session_id=session_id,
        session_type="conversation",
        label="项目初始化",
        solution_id=solution_id,
        biz_role_id=biz_role_id,
    )
    copied_uploads = _copy_bootstrap_uploads(
        project, user_id, session_id, resolve_dir_path, get_user_home, uploaded_files
    )
    message = build_project_bootstrap_message(
        project, uploaded_files=copied_uploads, has_include=has_include
    )
    display_message = build_project_bootstrap_display_message(
        project, uploaded_files=copied_uploads, has_include=has_include
    )
    sio = get_socketio_server()
    bridge = create_socket_bridge(sio, engine, session_id)
    user_home = get_user_home(user_id)
    project_root = resolve_dir_path(project.dir_path, user_home)
    repository = LocalProjectRepository.for_project(
        user_home, project_root, project.id
    )
    session_workspace = engine.session_manager.sandbox_workspace_for_session(session_id)

    async def _run_bootstrap() -> None:
        try:
            await asyncio.to_thread(
                repository.prepare_session_worktree, session_workspace, "main"
            )
            await engine.chat(
                session_id,
                message,
                display_message=display_message,
                headless=False,
                event_handler=bridge,
            )
            try:
                pending_title = engine.take_pending_session_title(session_id)
                generated_title = await engine.finalize_pending_session_title(
                    session_id, pending_title
                )
                if generated_title:
                    intent_payload = {
                        "session_id": session_id,
                        "intent": generated_title,
                    }
                    fresh_project = store.get_for_user(project.id, user_id)
                    if (
                        auto_name
                        and fresh_project is not None
                        and fresh_project.name == project.name
                    ):
                        renamed_project = store.update_for_user(
                            project.id, user_id, name=generated_title
                        )
                        if renamed_project is not None:
                            intent_payload.update(
                                {
                                    "project_id": project.id,
                                    "project_name": renamed_project.name,
                                }
                            )
                    await sio.emit(
                        "session:updated", intent_payload, room=session_id
                    )
                    await sio.emit(
                        "session:updated",
                        intent_payload,
                        room=status_room(session_id),
                    )
            except Exception:
                logger.exception(
                    "[agent-board] bootstrap title generation failed: "
                    "project=%d session=%s",
                    project.id,
                    session_id,
                )
        except Exception as exc:
            logger.exception(
                "[agent-board] project bootstrap failed: project=%d session=%s",
                project.id,
                session_id,
            )
            if not bridge.chat_ended:
                await sio.emit(
                    "system:error",
                    {"message": str(exc), "session_id": session_id},
                    room=session_id,
                )
                await sio.emit(
                    "chat:end",
                    {"session_id": session_id, "status": "failed"},
                    room=session_id,
                )
        finally:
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
    engine = get_engine()
    try:
        project_root = resolve_dir_path(project.dir_path, get_user_home(user_id))
        session_workspace = engine.session_manager.sandbox_workspace_for_session(
            session_id
        )
        return copy_project_uploads_to_session(
            project_root, session_workspace, uploaded_files
        )
    except Exception:
        logger.exception(
            "[agent-board] failed to mirror project uploads: project=%d session=%s",
            project.id,
            session_id,
        )
        return []
