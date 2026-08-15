"""Admin endpoints for Sentry error reporting."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.sentry_config import SentrySettings, SentrySettingsStore

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/sentry", tags=["admin-sentry"])


class SentryResponse(BaseModel):
    enabled: bool
    dsn_preview: str = ""
    environment: str = ""
    source: str = "none"


class SentryInput(BaseModel):
    # None 表示保持原值；空字符串表示关闭。
    dsn: str | None = Field(default=None)
    environment: str | None = Field(default=None)


def _mask(dsn: str) -> str:
    if not dsn:
        return ""
    if len(dsn) <= 12:
        return "*" * len(dsn)
    return f"{dsn[:8]}{'*' * 6}{dsn[-4:]}"


def _source(store: SentrySettingsStore) -> str:
    if store.load_saved() is not None:
        return "saved"
    if store.load().dsn:
        return "env"
    return "none"


def _to_response(store: SentrySettingsStore, settings: SentrySettings) -> SentryResponse:
    return SentryResponse(
        enabled=settings.enabled,
        dsn_preview=_mask(settings.dsn),
        environment=settings.environment,
        source=_source(store),
    )


def _merge(current: SentrySettings, payload: SentryInput) -> SentrySettings:
    return SentrySettings(
        dsn=current.dsn if payload.dsn is None else payload.dsn.strip(),
        environment=(
            current.environment if payload.environment is None else payload.environment.strip()
        ),
    )


@router.get("")
def read_sentry(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: SentrySettingsStore = Depends(deps.get_sentry_store),
) -> SentryResponse:
    del auth
    return _to_response(store, store.load())


@router.put("")
def update_sentry(
    payload: SentryInput,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: SentrySettingsStore = Depends(deps.get_sentry_store),
) -> SentryResponse:
    del auth
    try:
        settings = store.update(lambda current: _merge(current, payload))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _to_response(store, settings)
