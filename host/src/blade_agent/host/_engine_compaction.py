from __future__ import annotations

import logging
import shutil
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol

from .eval_headers import build_eval_headers
from .llm import LLMProfile
from .sessions import SessionManager
from .sessions.compaction import CompactionConfig, Compactor
from .sessions.compaction.archive import Archiver
from .sessions.compaction.summarizer import Summarizer

logger = logging.getLogger(__name__)

_DEFAULT_COMPACTION_CONTEXT_WINDOW = 128_000


def cleanup_orphan_archive_tmp_dirs(sessions_root: Path) -> None:
    patterns = ("*/workspace/.agent/artifacts/.tmp-*", "*/archive/.tmp-*")
    for pattern in patterns:
        for path in sessions_root.glob(pattern):
            try:
                shutil.rmtree(path)
            except FileNotFoundError:
                logger.debug("archive 临时目录已不存在，跳过清理: %s", path)
            except PermissionError:
                logger.warning("archive 临时目录无权限删除，跳过清理: %s", path, exc_info=True)
            except Exception:
                logger.warning("archive 临时目录清理失败，跳过: %s", path, exc_info=True)


def build_compactor_factory(
    *,
    session_manager: SessionManager,
    llm: LLMClientProtocol,
    profile: LLMProfile,
    compaction_ratio: float,
    event_handler: EventHandler | None,
) -> Any:
    compaction_window = (
        profile.context_window
        if profile.context_window > 0
        else _DEFAULT_COMPACTION_CONTEXT_WINDOW
    )
    config = CompactionConfig(
        ratio=compaction_ratio,
        context_window=compaction_window,
        supports_vision=profile.supports_vision,
    )

    def _build_compactor(
        session_id: str,
        *,
        history_store: Any | None = None,
        context_builder: Any | None = None,
    ) -> Compactor:
        resolved_history_store = history_store or session_manager.history_store(session_id)
        return Compactor(
            history_store=resolved_history_store,
            context_builder=context_builder or session_manager.context_builder(session_id),
            archiver=Archiver(
                session_manager.session_dir(session_id),
                artifacts_root=session_manager.artifacts_dir(session_id),
            ),
            summarizer=Summarizer(
                llm,
                llm_config=LLMRequestConfig(
                    model=profile.model,
                    enable_thinking=False,
                    context_window=compaction_window,
                    # 主 agent 触发的压缩；agent_id 默认 main、role=compaction
                    extra_headers=build_eval_headers(session_id, call_role="compaction") or None,
                ),
            ),
            config=config,
            event_handler=event_handler,
        )

    return _build_compactor
