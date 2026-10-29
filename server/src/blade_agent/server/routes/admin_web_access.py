"""Admin endpoints for web access (search / page reading) settings."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from blade_agent.host import Engine
from blade_agent.host.tool_host import WebAccessConfig
from blade_agent.host.tool_host.web import FailureKind, WebAccessError, web_client
from blade_agent.host.tool_host.web.config import WebProvider
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.platform_config_fanout import (
    config_apply_lock,
    publish_reload,
)
from blade_agent.server.web_access_config import WebAccessSettingsStore

from .admin_env import _require_admin

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/admin/web-access", tags=["admin-web-access"])


class WebAccessResponse(BaseModel):
    provider: WebProvider = "exa"
    enabled: bool
    api_key_preview: str = ""
    base_url: str = ""
    proxy: str = ""


class WebAccessInput(BaseModel):
    provider: WebProvider | None = None
    # None 表示保持原值；空字符串表示清除。前端只改代理时不必回传密钥。
    api_key: str | None = Field(default=None)
    base_url: str | None = Field(default=None)
    proxy: str | None = Field(default=None)


class WebAccessTestResponse(BaseModel):
    ok: bool
    detail: str = ""
    result_count: int = 0


def _mask(api_key: str) -> str:
    if not api_key:
        return ""
    if len(api_key) <= 8:
        return "*" * len(api_key)
    return f"{api_key[:4]}{'*' * 6}{api_key[-4:]}"


def _to_response(config: WebAccessConfig) -> WebAccessResponse:
    return WebAccessResponse(
        provider=config.provider,
        enabled=config.enabled,
        api_key_preview=_mask(config.api_key),
        base_url=config.base_url,
        proxy=config.proxy,
    )


def _merge(current: WebAccessConfig, payload: WebAccessInput) -> WebAccessConfig:
    provider = payload.provider or current.provider
    changed = provider != current.provider
    return WebAccessConfig(
        provider=provider,
        api_key=("" if changed else current.api_key)
        if payload.api_key is None
        else payload.api_key,
        base_url=("" if changed else current.base_url)
        if payload.base_url is None
        else payload.base_url,
        proxy=current.proxy if payload.proxy is None else payload.proxy,
    ).normalized()


@router.get("")
def read_web_access(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: WebAccessSettingsStore = Depends(deps.get_web_access_store),
) -> WebAccessResponse:
    del auth
    return _to_response(store.load())


@router.put("")
def update_web_access(
    payload: WebAccessInput,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: WebAccessSettingsStore = Depends(deps.get_web_access_store),
    engine: Engine = Depends(deps.get_engine),
) -> WebAccessResponse:
    del auth
    with config_apply_lock("web_access"):
        config = _merge(store.load(), payload)
        store.save(config)
        engine.apply_web_access_config(config)
    publish_reload("web_access")
    return _to_response(config)


@router.post("/test")
async def test_web_access(
    payload: WebAccessInput,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: WebAccessSettingsStore = Depends(deps.get_web_access_store),
) -> WebAccessTestResponse:
    """用当前（或将要保存的）配置真跑一次搜索。

    密钥对不对、网络通不通，管理员自己试不出来，让服务端替他试。
    """
    del auth
    config = await asyncio.to_thread(lambda: _merge(store.load(), payload))
    if not config.enabled:
        return WebAccessTestResponse(ok=False, detail="还没有填写 API Key")

    try:
        outcome = await web_client(config).search("blade agent", count=1)
    except WebAccessError as exc:
        return WebAccessTestResponse(ok=False, detail=_explain(exc))
    return WebAccessTestResponse(
        ok=True, detail="连接正常", result_count=len(outcome.hits)
    )


def _explain(exc: WebAccessError) -> str:
    """把失败分类翻译成管理员能照着改的说明。"""
    if exc.kind == FailureKind.AUTH:
        return "API Key 无效或已过期，请检查后重新填写"
    if exc.kind == FailureKind.QUOTA:
        return "额度或调用频率已用尽，请到服务商后台查看余额"
    if exc.kind == FailureKind.NETWORK:
        return "连不上搜索服务，请检查这台机器能否访问外网，或填写代理地址"
    if exc.kind == FailureKind.INVALID_REQUEST:
        return exc.message
    if exc.kind == FailureKind.TRANSIENT:
        return f"搜索服务暂时不可用，稍后再试（{exc.message}）"
    return exc.describe()
