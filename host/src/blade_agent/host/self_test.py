"""Deep service checks that do not leak test-only skills into production."""

from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass
from typing import Any

import httpx

from blade_agent.core.runtime.types import LLMRequestConfig

from .llm.config import get_ssl_verify
from .llm.errors import ProviderLLMError, safe_error_summary

_SERVICE_NAME = "blade-agent"
_MAX_DETAIL_LENGTH = 4000
_SECRET_PATTERNS = (
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE),
    re.compile(r"sk-[A-Za-z0-9._-]+"),
)


@dataclass(frozen=True, slots=True)
class SelfTestStep:
    name: str
    latency_ms: int
    detail: str
    status: str = "healthy"

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "latency_ms": self.latency_ms,
            "detail": self.detail,
            "status": self.status,
        }


async def run_engine_self_test(engine: Any) -> dict[str, Any]:
    steps = [
        await _run_step("大模型响应", lambda: _check_llm(engine), timeout=30),
        await _run_step("Blade Hub 连通", lambda: _check_blade_hub(engine), timeout=20),
    ]
    return {
        "service": _SERVICE_NAME,
        "status": "unhealthy"
        if any(step.status == "unhealthy" for step in steps)
        else "healthy",
        "steps": [step.to_dict() for step in steps],
        "error": None,
    }


async def _run_step(name: str, action: Any, *, timeout: float) -> SelfTestStep:
    start = time.monotonic()
    try:
        detail = await asyncio.wait_for(action(), timeout=timeout)
        return SelfTestStep(name, _elapsed_ms(start), _safe_detail(detail))
    except Exception as exc:
        if isinstance(exc, ProviderLLMError):
            detail = exc.user_message
        elif isinstance(exc, (TimeoutError, httpx.TimeoutException)):
            detail = "自检请求超时"
        elif isinstance(exc, httpx.HTTPStatusError):
            detail = f"自检服务返回错误（HTTP {exc.response.status_code}）"
        else:
            detail = safe_error_summary(str(exc)) or "自检未能完成"
        return SelfTestStep(name, _elapsed_ms(start), detail, "unhealthy")


async def _check_llm(engine: Any) -> str:
    profile = getattr(engine, "_profile", None)
    model = getattr(profile, "model", None) or getattr(engine, "model", "") or "default"
    if getattr(profile, "model_auth_mode", "fixed_key") == "current_user":
        return f"{model} → 当前用户身份模式需要登录会话，跳过匿名大模型探测"
    response = await engine._llm.complete(
        [{"role": "user", "content": "请只回复 OK"}],
        config=LLMRequestConfig(
            model=model,
            context_window=int(getattr(profile, "context_window", 0) or 0),
        ),
    )
    if not isinstance(response, dict):
        raise RuntimeError("大模型返回格式不是对象")
    content = response.get("content")
    tool_calls = response.get("tool_calls")
    if isinstance(content, str) and content.strip():
        return f"{model} → {content.strip()[:80]}"
    if isinstance(tool_calls, list) and tool_calls:
        return f"{model} → 返回 {len(tool_calls)} 个工具调用"
    raise RuntimeError("大模型返回空响应")


async def _check_blade_hub(engine: Any) -> str:
    registry = engine.skill_registry
    if not bool(getattr(registry, "remote_configured", False)):
        raise RuntimeError("Blade Hub 未配置")
    registry_url = str(getattr(registry, "_registry_url", "") or "").rstrip("/")
    if not registry_url:
        raise RuntimeError("Blade Hub URL 为空")
    async with httpx.AsyncClient(verify=get_ssl_verify(), timeout=20) as client:
        response = await client.get(
            f"{registry_url}/api/skills/search", params={"q": "测试", "limit": "1"}
        )
    if response.status_code in {401, 403}:
        return f"remote_connected=true, status={response.status_code}, 需要授权"
    response.raise_for_status()
    return f"remote_connected=true, status={response.status_code}"


def _elapsed_ms(start: float) -> int:
    return int((time.monotonic() - start) * 1000)


def _safe_detail(value: object) -> str:
    text = str(value)
    for pattern in _SECRET_PATTERNS:
        text = pattern.sub("[redacted]", text)
    return (
        text
        if len(text) <= _MAX_DETAIL_LENGTH
        else text[: _MAX_DETAIL_LENGTH - 1] + "…"
    )
