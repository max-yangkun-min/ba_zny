"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import os

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter(prefix="/api/config", tags=["config"])


class RuntimeConfig(BaseModel):
    sentryDsn: str = ""
    gisMapUrl: str = ""


@router.get("")
def get_runtime_config() -> RuntimeConfig:
    return RuntimeConfig(
        sentryDsn=os.environ.get("SENTRY_DSN", ""),
        gisMapUrl=os.environ.get("BLADE_GIS_MAP_URL", ""),
    )
