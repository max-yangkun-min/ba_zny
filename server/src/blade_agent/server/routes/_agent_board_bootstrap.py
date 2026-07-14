"""Project bootstrap session helpers for Agent Board routes."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from pathlib import Path

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.server.bridge import create_socket_bridge

from ..deps import (
    get_agent_board_store,
    get_background_sessions,
    get_engine,
    get_socketio_server,
    get_user_db,
)
from ._agent_board_messages import (
    build_project_bootstrap_display_message,
    build_project_bootstrap_message,
)
from ._agent_board_uploads import copy_project_uploads_to_session
from .config import get_models_config

logger = logging.getLogger(__name__)

# 与前端 use-model-preferences.ts 的 PREFERRED_MODEL_KEY 保持一致
_PREFERRED_MODEL_KEY = "preferred_model"


def resolve_bootstrap_model(user_id: str) -> str | None:
    """解析项目初始化会话使用的模型：用户偏好优先，其次模型列表的默认项。

    初始化会话由后端自动发起，没有前端模型选择器兜底；如果不显式指定，
    会话会落到未经校验的服务端 MODEL_ID（如 auto 未被解析、模型已下架），
    导致网关返回 404 model_not_found。
    """
    preferred = get_user_db().get_preference(user_id, _PREFERRED_MODEL_KEY)
    if preferred and preferred.lower() == "auto":
        # 历史故障窗口期可能把字面量 auto 存成偏好，它不是真实模型
        preferred = None
    try:
        models = get_models_config()
    except Exception:
        logger.warning(
            "[agent-board] 获取模型列表失败，bootstrap 模型回退到用户偏好: %s",
            preferred,
        )
        return preferred or None
    if models.default.lower() == "auto":
        # MODEL_ID=auto 且网关模型发现失败时，get_models_config 不抛异常，
        # 而是把未解析的字面量 auto 回显为默认值；它不是真实模型，不能下发
        return preferred or None
    available_ids = [option.id for option in models.models]
    if preferred and preferred in available_ids:
        return preferred
    return models.default or None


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
) -> str:
    engine = get_engine()
    store = get_agent_board_store()
    session_id = engine.create_session(
        intent="项目初始化",
        user_id=user_id,
        solution_id=solution_id,
        biz_role_id=biz_role_id,
        model=model or resolve_bootstrap_model(user_id),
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

    async def _run_bootstrap() -> None:
        try:
            await engine.chat(
                session_id,
                message,
                display_message=display_message,
                headless=False,
                event_handler=bridge,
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
