"""Recover the existing analytics sandbox identity on any server worker."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ..container_paths import container_workspace_path


def temporary_workspace(manager: Any, session_id: str, session: Any) -> Path | None:
    if not session_id.startswith("ops-analytics-") or not getattr(session, "is_headless", False):
        return None
    root = Path(getattr(session, "workspace_path", None) or "")
    if root.name != session_id or root.parent.name != ".operations-analytics":
        return None
    # This descriptor is written by the analytics owner before submitting a run.
    # Prefixes alone must not move an ordinary session into a temporary sandbox.
    try:
        descriptor = json.loads(
            (manager.blade_meta_dir(session_id) / "headless-validator.json").read_text(encoding="utf-8")
        )
        expected = {"type": "operations_analytics", "params": {
            "output_dir": str(root), "container_dir": container_workspace_path(session_id),
        }}
        if not root.is_absolute() or root.resolve() != root or descriptor != expected:
            raise ValueError("analytics workspace identity mismatch")
    except (OSError, ValueError) as error:
        raise RuntimeError("运营分析临时工作区配置无效") from error
    return root
