"""Environment configuration endpoint — auto-introspects all BaseSettings classes."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from collections.abc import AsyncIterator
from enum import Enum
from typing import TypedDict

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from pydantic import AliasChoices
from pydantic_core import PydanticUndefined
from pydantic_settings import BaseSettings

from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.network_env import NetworkEnv, NetworkEnvMonitor
from blade_agent.services.env_checks import CHECK_ORDER, CHECK_SPECS, make_runners
from blade_agent.services.env_checks import check_context_window
from blade_agent.services.env_checks._common import strip_url_userinfo

from ..deps import get_current_user_id, get_engine

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/env", tags=["env"])

_SERVER_ENV_VARS: dict[str, str] = {
    "WORKSPACE_PATH": "会话数据存储根目录",
    "SENTRY_DSN": "Sentry 错误追踪 DSN（未在设置里保存过时的启动回退）",
    "FRONTEND_DIST_DIR": "前端构建产物目录",
    "FRONTEND_CONFIG_DIR": "前端配置文件目录",
    "SERVER_LOG_PATH": "服务端日志文件路径",
    "SSL_VERIFY": "是否验证 SSL 证书",
    "DISABLE_PASSWORD_AUTH": "是否禁用密码登录（启用后仅允许 OAuth）",
}

_SENSITIVE_KEYWORDS = {"key", "secret", "token", "password"}
_PRIVATE_SETTINGS = {"provider_headers", "extra_body"}


class _EnvItem(TypedDict):
    env_var: str
    value: object
    default: object
    remark: str


class _EnvGroup(TypedDict):
    group: str
    items: list[_EnvItem]


@router.get("")
def get_env_config(
    _user_id: str = Depends(get_current_user_id),
) -> list[_EnvGroup]:
    """自动反射所有 BaseSettings 子类，按分组返回配置列表。"""
    engine = get_engine()

    groups: list[_EnvGroup] = [
        _introspect_settings(engine._config, "引擎配置"),
        _build_server_env_group(),
    ]
    return groups


def _introspect_settings(instance: BaseSettings, group_name: str) -> _EnvGroup:
    """通过 Pydantic model_fields 自动提取一个 BaseSettings 实例的所有字段。"""
    items: list[_EnvItem] = []
    for field_name, field_info in type(instance).model_fields.items():
        env_var = _extract_env_var(field_name, field_info.validation_alias)
        remark = field_info.description or ""
        value = _serialize(getattr(instance, field_name))
        default = _serialize_default(field_info.default)
        if field_name in _PRIVATE_SETTINGS:
            value = "***" if value else ""
            default = "***" if default else ""
        elif _is_sensitive(field_name, env_var):
            value = _mask(str(value)) if value else ""
            default = _mask(str(default)) if default else ""

        items.append(
            {
                "env_var": env_var,
                "value": value,
                "default": default,
                "remark": remark,
            }
        )
    return {"group": group_name, "items": items}


def _serialize(value: object) -> object:
    """将值转为 JSON 可序列化类型。"""
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, str):
        return strip_url_userinfo(value)
    return value


def _serialize_default(default: object) -> object:
    """将 field default 转为 JSON 可序列化类型。"""
    if default is PydanticUndefined:
        return None
    return _serialize(default)


def _build_server_env_group() -> _EnvGroup:
    items: list[_EnvItem] = []
    for var_name, remark in _SERVER_ENV_VARS.items():
        value: object = strip_url_userinfo(os.environ.get(var_name, ""))
        if _is_sensitive("", var_name):
            value = _mask(str(value)) if value else ""
        items.append(
            {
                "env_var": var_name,
                "value": value,
                "default": "",
                "remark": remark,
            }
        )
    return {"group": "服务端环境变量", "items": items}


def _extract_env_var(field_name: str, alias: object) -> str:
    """从 validation_alias 中提取首选环境变量名。"""
    if isinstance(alias, AliasChoices):
        for choice in alias.choices:
            if isinstance(choice, str):
                return choice
    return field_name.upper()


def _is_sensitive(field_name: str, env_var: str) -> bool:
    combined = f"{field_name}_{env_var}".lower()
    return any(kw in combined for kw in _SENSITIVE_KEYWORDS)


def _mask(value: str) -> str:
    """对敏感值做脱敏处理，只保留前 4 位和后 4 位。"""
    if not value or len(value) <= 8:
        return "***" if value else ""
    return f"{value[:4]}...{value[-4:]}"


# ---------------------------------------------------------------------------
# SSE 环境检查接口
#
# 协议：
#   1. init  — 一次性发送所有检查项（status=pending）
#   2. update — 每项检查先 running，再 pass/fail/skip/warn（附 config / recommendation）
#   3. [DONE]
# ---------------------------------------------------------------------------


_SECRET_FIELD_NAMES = ("key", "secret", "token", "password", "credential", "authorization", "cookie")
_TOKEN_METRICS = {
    "input_tokens", "output_tokens", "prompt_tokens", "completion_tokens", "total_tokens",
    "max_tokens", "probe_max_tokens", "probe_tokens", "actual_prompt_tokens", "actual_total_tokens",
    "estimated_max_prompt_tokens", "estimated_max_total_tokens", "first_overflow_probe_tokens",
}


def _check_secrets(cfg: EngineConfig) -> tuple[str, ...]:
    values = {cfg.api_key, cfg.fast_api_key, cfg.helicone_api_key, *cfg.provider_headers.values()}
    return tuple(sorted(values - {""}, key=len, reverse=True))


def _redact_check_result(value: object, secrets: tuple[str, ...]) -> object:
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            name = key.lower()
            sensitive = any(marker in name for marker in _SECRET_FIELD_NAMES)
            if sensitive and not (name in _TOKEN_METRICS and type(item) in (int, float)):
                result[key] = "***"
            else:
                result[key] = _redact_check_result(item, secrets)
        return result
    if isinstance(value, list):
        return [_redact_check_result(item, secrets) for item in value]
    if isinstance(value, str):
        value = strip_url_userinfo(value)
        for secret in secrets:
            value = value.replace(secret, "***")
    return value


def _sse(payload: dict[str, object]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _build_init_event() -> str:
    items = [
        {"id": cid, "name": name, "status": "pending", "env_vars": env_vars}
        for cid, name, env_vars in CHECK_SPECS
    ]
    return _sse({"type": "init", "items": items})


def _update(
    check_id: str,
    status: str,
    message: str = "",
    config: dict[str, object] | None = None,
    recommendation: str = "",
    *,
    secrets: tuple[str, ...] = (),
) -> str:
    payload: dict[str, object] = {"type": "update", "id": check_id, "status": status}
    if message:
        payload["message"] = _redact_check_result(message, secrets)
    if config:
        payload["config"] = _redact_check_result(config, secrets)
    if status in {"fail", "warn"} and recommendation:
        payload["recommendation"] = _redact_check_result(recommendation, secrets)
    return _sse(payload)


async def _run_checks(
    cfg: EngineConfig,
    *,
    network_env: NetworkEnv = NetworkEnv.OFFLINE,
    monitor: NetworkEnvMonitor | None = None,
) -> AsyncIterator[str]:
    """执行环境检查：模型项串行，其他项并行，结果按完成顺序返回。"""
    secrets = _check_secrets(cfg)
    yield _build_init_event()

    runners = make_runners(network_env=network_env)

    serial_check_ids = [
        check_id
        for check_id in ["model_api", "tool_call", "tool_call_stream", "vision", "image_mode"]
        if check_id in CHECK_ORDER
    ]
    parallel_check_ids = [check_id for check_id in CHECK_ORDER if check_id not in serial_check_ids]

    async def _run_one(check_id: str) -> tuple[str, str, str, dict[str, object], str]:
        runner = runners[check_id]
        try:
            if check_id == "sandbox_registries" and monitor is not None:
                runner = make_runners(network_env=await monitor.wait_for_startup())[check_id]
            status, message, config, rec = await runner(cfg)
            return (check_id, status, message, config, rec)
        except Exception as exc:
            logger.warning("env check %s failed: %s", check_id, type(exc).__name__)
            return (check_id, "fail", str(exc), {}, "")

    for check_id in CHECK_ORDER:
        yield _update(check_id, "running")

    queue: asyncio.Queue[tuple[str, str, str, dict[str, object], str]] = asyncio.Queue()

    async def _run_serial_group() -> None:
        for check_id in serial_check_ids:
            await queue.put(await _run_one(check_id))

    async def _run_parallel_one(check_id: str) -> None:
        await queue.put(await _run_one(check_id))

    serial_task = asyncio.create_task(_run_serial_group())
    parallel_tasks = [asyncio.create_task(_run_parallel_one(check_id)) for check_id in parallel_check_ids]

    tasks = [serial_task, *parallel_tasks]
    try:
        for _ in CHECK_ORDER:
            cid, status, message, config, rec = await queue.get()
            yield _update(cid, status, message, config, rec, secrets=secrets)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    yield "data: [DONE]\n\n"


async def _run_context_window_recheck(cfg: EngineConfig) -> AsyncIterator[str]:
    check_id = "context_window"
    secrets = _check_secrets(cfg)
    yield _update(check_id, "running", "开始探测模型最大上下文长度", {"probe_attempts": []})

    queue: asyncio.Queue[str] = asyncio.Queue()

    async def _on_progress(payload: dict[str, object]) -> None:
        attempts = payload.get("probe_attempts")
        last = payload.get("probe_attempt")
        if not isinstance(attempts, list):
            return
        if isinstance(last, dict):
            token_count = (
                last.get("actual_total_tokens")
                or last.get("actual_prompt_tokens")
                or last.get("probe_units")
                or last.get("probe_tokens")
            )
            ok = bool(last.get("ok"))
            prefix = "通过" if ok else "超限"
            if last.get("actual_total_tokens") is not None:
                message = f"已完成 {len(attempts)} 次探测，最新 total_tokens={token_count}：{prefix}"
            elif last.get("actual_prompt_tokens") is not None:
                message = f"已完成 {len(attempts)} 次探测，最新 prompt_tokens={token_count}：{prefix}"
            else:
                message = f"已完成 {len(attempts)} 次探测，最新探测单元={token_count}：{prefix}"
        else:
            message = f"已完成 {len(attempts)} 次探测"
        await queue.put(
            _update(check_id, "running", message, {"probe_attempts": attempts}, secrets=secrets)
        )

    async def _run():
        return await check_context_window.run(cfg, progress=_on_progress)

    task = asyncio.create_task(_run())
    try:
        while True:
            if task.done() and queue.empty():
                break
            try:
                event = await asyncio.wait_for(queue.get(), timeout=0.2)
                yield event
            except TimeoutError:
                continue
        status, message, config, rec = await task
        yield _update(check_id, status, message, config, rec, secrets=secrets)
    except Exception as exc:
        logger.warning("env recheck %s failed: %s", check_id, type(exc).__name__)
        yield _update(check_id, "fail", str(exc), secrets=secrets)
    yield "data: [DONE]\n\n"


@router.get("/check", dependencies=[Depends(get_current_user_id)])
async def check_env() -> StreamingResponse:
    """SSE 逐条返回环境检查结果。"""
    engine = get_engine()
    cfg: EngineConfig = engine._config
    return StreamingResponse(
        _run_checks(cfg, monitor=engine._network_monitor),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/check/{check_id}", response_model=None, dependencies=[Depends(get_current_user_id)])
async def recheck_single(check_id: str) -> dict | StreamingResponse:
    """重新执行单个检查项，返回结果 JSON。"""
    engine = get_engine()
    cfg: EngineConfig = engine._config

    if check_id == "context_window":
        return StreamingResponse(
            _run_context_window_recheck(cfg),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    network_env = (
        await engine._network_monitor.wait_for_startup()
        if check_id == "sandbox_registries"
        else engine._network_monitor.startup
    )
    runners = make_runners(network_env=network_env)
    runner = runners.get(check_id)
    if runner is None:
        return {"id": check_id, "status": "fail", "message": f"未知检查项: {check_id}"}

    secrets = _check_secrets(cfg)
    try:
        status, message, config, rec = await runner(cfg)
        result: dict[str, object] = {
            "id": check_id,
            "status": status,
            "message": _redact_check_result(message, secrets),
            "config": _redact_check_result(config, secrets),
        }
        if status == "fail" and rec:
            result["recommendation"] = _redact_check_result(rec, secrets)
        return result
    except Exception as exc:
        logger.warning("env recheck %s failed: %s", check_id, type(exc).__name__)
        return {"id": check_id, "status": "fail", "message": _redact_check_result(str(exc), secrets)}
