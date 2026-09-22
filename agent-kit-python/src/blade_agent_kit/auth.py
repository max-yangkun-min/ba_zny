"""SDK 授权：用一次性 code 换用户 PAT。

浏览器弹窗打开 ``<base_url>/api/auth/sdk/authorize`` 让用户点「允许并连接」，
回调页把一次性 code postMessage 回页面；页面把 code 交给你的 Python 后端，
由后端调这里换 PAT。这样密钥全程不进浏览器。

换 PAT 时还没有令牌，所以这是模块级函数，不是 BladeAgentClient 的方法。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import httpx

from .errors import BladeAuthError

_DEFAULT_TIMEOUT = 30.0


@dataclass(frozen=True)
class ExchangedToken:
    access_token: str
    token_type: str
    user: dict[str, Any]
    raw: dict[str, Any]


async def exchange_code(
    base_url: str,
    *,
    code: str,
    state: str,
    client_origin: str,
    timeout: float = _DEFAULT_TIMEOUT,
) -> ExchangedToken:
    """把授权回调拿到的一次性 code 换成用户 PAT。

    ``client_origin`` 必须和发起授权时传的 ``client_origin`` 完全一致，并且会
    作为 ``Origin`` 头发出去——浏览器发请求时自动带，服务端不会，缺了后端报
    ``missing_request_origin``。
    """
    async with httpx.AsyncClient(base_url=base_url.rstrip("/"), timeout=timeout) as client:
        response = await client.post(
            "/api/auth/sdk/token",
            json={"code": code, "state": state, "client_origin": client_origin},
            headers={"Origin": client_origin, "X-Blade-Client": "agent-kit-python"},
        )
    try:
        payload = response.json()
    except ValueError:
        payload = {}
    if response.status_code >= 400 or not isinstance(payload, dict):
        raise BladeAuthError(f"换取令牌失败（{response.status_code}）：{_detail(payload)}")
    token = payload.get("access_token")
    if not isinstance(token, str) or not token:
        raise BladeAuthError("换取令牌失败：响应里没有 access_token")
    user = payload.get("user")
    return ExchangedToken(
        access_token=token,
        token_type=str(payload.get("token_type") or "Bearer"),
        user=dict(user) if isinstance(user, dict) else {},
        raw=dict(payload),
    )


def _detail(payload: Any) -> str:
    """detail 可能是字符串，也可能是校验错误对象，直接拼会变成没法看的东西。"""
    if isinstance(payload, dict):
        detail = payload.get("detail")
        if isinstance(detail, str):
            return detail
        if detail is not None:
            return repr(detail)
    return "无响应内容"
