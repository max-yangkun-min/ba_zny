"""Environment configuration endpoint — auto-introspects all BaseSettings classes."""

from __future__ import annotations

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
from blade_agent.host.vibe_coding import VibeCodingSettings
from blade_agent.services.env_checks import CHECK_ORDER, CHECK_SPECS, make_runners

from ..deps import get_current_user_id, get_engine

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/env", tags=["env"])

# 不在任何 BaseSettings 中、但需要展示的服务端环境变量
_SERVER_ENV_VARS: dict[str, str] = {
    "WORKSPACE_PATH": "会话数据存储根目录",
    "BLADE_SKILL_PATHS": "技能源目录，多路径以系统分隔符分隔",
    "SKILLS_PATH": "备选技能目录（单路径）",
    "SENTRY_DSN": "Sentry 错误追踪 DSN",
    "FRONTEND_DIST_DIR": "前端构建产物目录",
    "FRONTEND_CONFIG_DIR": "前端配置文件目录",
    "SERVER_LOG_PATH": "服务端日志文件路径",
    "SSL_VERIFY": "是否验证 SSL 证书",
    "DISABLE_PASSWORD_AUTH": "是否禁用密码登录（启用后仅允许 OAuth）",
}

# 字段名或环境变量名包含这些关键词时自动脱敏
_SENSITIVE_KEYWORDS = {"key", "secret", "token", "password"}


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
        _introspect_settings(VibeCodingSettings(), "Vibe Coding"),
        _build_server_env_group(),
    ]
    return groups


def _introspect_settings(instance: BaseSettings, group_name: str) -> _EnvGroup:
    """通过 Pydantic model_fields 自动提取一个 BaseSettings 实例的所有字段。"""
    items: list[_EnvItem] = []
    for field_name, field_info in instance.model_fields.items():
        env_var = _extract_env_var(field_name, field_info.validation_alias)
        remark = field_info.description or ""
        value = _serialize(getattr(instance, field_name))
        default = _serialize_default(field_info.default)
        sensitive = _is_sensitive(field_name, env_var)

        if sensitive:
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
    return value


def _serialize_default(default: object) -> object:
    """将 field default 转为 JSON 可序列化类型。"""
    if default is PydanticUndefined:
        return None
    return _serialize(default)


def _build_server_env_group() -> _EnvGroup:
    items: list[_EnvItem] = []
    for var_name, remark in _SERVER_ENV_VARS.items():
        value: object = os.environ.get(var_name, "")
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
) -> str:
    payload: dict[str, object] = {"type": "update", "id": check_id, "status": status}
    if message:
        payload["message"] = message
    if config:
        payload["config"] = config
    if status in {"fail", "warn"} and recommendation:
        payload["recommendation"] = recommendation
    return _sse(payload)


async def _run_checks(cfg: EngineConfig, vibe: VibeCodingSettings) -> AsyncIterator[str]:
    """依次执行所有检查，先发 init，再逐项 running → result。"""
    yield _build_init_event()

    runners = make_runners()
    for check_id in CHECK_ORDER:
        runner = runners[check_id]
        yield _update(check_id, "running")
        try:
            status, message, config, rec = await runner(cfg, vibe)
            yield _update(check_id, status, message, config, rec)
        except Exception as exc:
            logger.exception("env check unexpected error: %s", check_id)
            yield _update(check_id, "fail", str(exc))
    yield "data: [DONE]\n\n"


@router.get("/check")
async def check_env() -> StreamingResponse:
    """SSE 逐条返回环境检查结果。"""
    engine = get_engine()
    cfg: EngineConfig = engine._config
    vibe = VibeCodingSettings()
    return StreamingResponse(
        _run_checks(cfg, vibe),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/check/{check_id}")
async def recheck_single(check_id: str) -> dict:
    """重新执行单个检查项，返回结果 JSON。"""
    runners = make_runners()
    runner = runners.get(check_id)
    if runner is None:
        return {"id": check_id, "status": "fail", "message": f"未知检查项: {check_id}"}

    engine = get_engine()
    cfg: EngineConfig = engine._config
    vibe = VibeCodingSettings()
    try:
        status, message, config, rec = await runner(cfg, vibe)
        result: dict[str, object] = {
            "id": check_id,
            "status": status,
            "message": message,
            "config": config,
        }
        if status == "fail" and rec:
            result["recommendation"] = rec
        return result
    except Exception as exc:
        logger.exception("recheck error: %s", check_id)
        return {"id": check_id, "status": "fail", "message": str(exc)}
