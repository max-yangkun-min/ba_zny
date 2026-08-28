"""管理员 ASR 运行时配置接口。"""

from __future__ import annotations

from typing import Literal
from urllib.parse import urlsplit, urlunsplit

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server import deps
from blade_agent.server.asr.settings import (
    AsrApiMode,
    AsrProvider,
    AsrSettings,
    AsrSettingsStore,
)
from blade_agent.server.auth import AuthenticatedUser, UserDB

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/asr", tags=["admin-asr"])


class AsrResponse(BaseModel):
    enabled: bool
    provider: AsrProvider
    api_key_preview: str = ""
    source: Literal["saved", "none"] = "none"
    base_url: str = ""
    model: str = "qwen3-asr"
    language: str = "zh"
    api_mode: AsrApiMode = "audio_transcriptions"
    stream: bool = True
    resource_id: str = ""


class AsrInput(BaseModel):
    # None 表示保留原值；空字符串只对 API Key 表示关闭当前 provider。
    provider: AsrProvider | None = None
    api_key: str | None = Field(default=None)
    base_url: str | None = None
    model: str | None = None
    language: str | None = None
    api_mode: AsrApiMode | None = None
    stream: bool | None = None
    resource_id: str | None = None


def _get_store(user_db: UserDB = Depends(deps.get_user_db)) -> AsrSettingsStore:
    return AsrSettingsStore(user_db)


def _mask(api_key: str) -> str:
    if not api_key:
        return ""
    visible = api_key[-4:] if len(api_key) > 4 else ""
    return f"******{visible}"


def _safe_base_url(value: str) -> str:
    """管理员页面只需要端点，不应回显 URL 中可能携带的凭据或查询参数。"""

    raw = value.strip()
    if not raw:
        return ""
    try:
        parsed = urlsplit(raw)
        hostname = parsed.hostname or ""
        if ":" in hostname:
            hostname = f"[{hostname}]"
        if parsed.port is not None:
            hostname = f"{hostname}:{parsed.port}"
        return urlunsplit((parsed.scheme, hostname, parsed.path, "", ""))
    except ValueError:
        return ""


def _source(store: AsrSettingsStore) -> Literal["saved", "none"]:
    if store.load_saved() is not None:
        return "saved"
    return "none"


def _to_response(store: AsrSettingsStore, settings: AsrSettings) -> AsrResponse:
    return AsrResponse(
        enabled=settings.enabled,
        provider=settings.provider,
        api_key_preview=_mask(settings.api_key),
        source=_source(store),
        base_url=_safe_base_url(settings.base_url),
        model=settings.model,
        language=settings.language,
        api_mode=settings.api_mode,
        stream=settings.stream,
        resource_id=settings.resource_id,
    )


@router.get("")
def read_asr(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: AsrSettingsStore = Depends(_get_store),
) -> AsrResponse:
    del auth
    return _to_response(store, store.load())


@router.put("")
def update_asr(
    payload: AsrInput,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: AsrSettingsStore = Depends(_get_store),
) -> AsrResponse:
    del auth
    try:
        settings = store.update(**payload.model_dump(exclude_unset=True))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _to_response(store, settings)
