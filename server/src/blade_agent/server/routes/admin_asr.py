"""管理员语音输入配置接口。"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from blade_agent.server import deps
from blade_agent.server.asr.settings import AsrSettings, AsrSettingsStore
from blade_agent.server.auth import AuthenticatedUser, UserDB

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/asr", tags=["admin-asr"])


class AsrResponse(BaseModel):
    enabled: bool
    api_key_preview: str = ""
    source: str = "none"


class AsrInput(BaseModel):
    # None 表示保留原值；空字符串表示关闭。
    api_key: str | None = Field(default=None)


def _get_store(user_db: UserDB = Depends(deps.get_user_db)) -> AsrSettingsStore:
    return AsrSettingsStore(user_db)


def _mask(api_key: str) -> str:
    if not api_key:
        return ""
    visible = api_key[-4:] if len(api_key) > 4 else ""
    return f"******{visible}"


def _source(store: AsrSettingsStore) -> str:
    if store.load_saved() is not None:
        return "saved"
    if store.load().enabled:
        return "env"
    return "none"


def _to_response(store: AsrSettingsStore, settings: AsrSettings) -> AsrResponse:
    return AsrResponse(
        enabled=settings.enabled,
        api_key_preview=_mask(settings.api_key),
        source=_source(store),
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
    return _to_response(store, store.update(payload.api_key))
