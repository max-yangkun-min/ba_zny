"""GIS state routes."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from blade_agent.server.deps import get_current_user_id
from blade_agent.server.routes.sessions import _require_session_sandbox

router = APIRouter(prefix="/api/gis", tags=["gis"])

logger = logging.getLogger(__name__)


class GisStateResponse(BaseModel):
    goals: list[dict[str, Any]] = Field(default_factory=list)
    resources: list[dict[str, Any]] = Field(default_factory=list)
    targets: list[dict[str, Any]] = Field(default_factory=list)


def _read_state_file(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("读取 GIS 状态失败: %s", path, exc_info=True)
        return []
    if not isinstance(data, list):
        logger.warning("GIS 状态格式不是数组: %s", path)
        return []
    return [item for item in data if isinstance(item, dict)]


@router.get("/{session_id}/state")
def get_gis_state(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> GisStateResponse:
    session_dir = _require_session_sandbox(session_id, user_id)
    gis_dir = session_dir / ".agent" / "gis"
    return GisStateResponse(
        goals=_read_state_file(gis_dir / "goals.json"),
        resources=_read_state_file(gis_dir / "resources.json"),
        targets=_read_state_file(gis_dir / "targets.json"),
    )
