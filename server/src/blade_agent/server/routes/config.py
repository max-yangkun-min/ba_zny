"""Runtime config endpoint — exposes server-side env vars to the frontend."""

from __future__ import annotations

import os

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter(prefix="/api/config", tags=["config"])


class RuntimeConfig(BaseModel):
    sentryDsn: str = ""
    asrEnabled: bool = False
    gisMapUrl: str = ""
    bladeOsPath: str = ""


@router.get("")
def get_runtime_config() -> RuntimeConfig:
    return RuntimeConfig(
        sentryDsn=os.environ.get("SENTRY_DSN", ""),
        asrEnabled=bool(os.environ.get("ASR_API_KEY", "").strip()),
        gisMapUrl=os.environ.get("BLADE_GIS_MAP_URL", ""),
        bladeOsPath=os.environ.get("BLADE_OS_PATH", ""),
    )
