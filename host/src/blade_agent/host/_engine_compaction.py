"""Compaction policy and archive cleanup retained by host services."""
from __future__ import annotations

import logging
import shutil
from pathlib import Path
from .sessions import SessionInfo

logger = logging.getLogger(__name__)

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


def resolve_compaction_ratio(
    run_override: float | None,
    session_info: SessionInfo | None,
    global_ratio: float,
) -> float:
    if run_override is not None:
        return run_override
    session_ratio = getattr(session_info, "compaction_ratio", None)
    if session_ratio is not None:
        return session_ratio
    return global_ratio
