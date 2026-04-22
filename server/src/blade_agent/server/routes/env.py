"""Environment configuration endpoint — auto-introspects all BaseSettings classes."""

from __future__ import annotations

import json
import logging
import os
from collections.abc import AsyncIterator
from enum import Enum
from typing import TypedDict

import httpx
from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from pydantic import AliasChoices
from pydantic_core import PydanticUndefined
from pydantic_settings import BaseSettings

from blade_agent.host.llm.config import EngineConfig, get_ssl_verify
from blade_agent.host.vibe_coding import VibeCodingSettings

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
#   2. update — 每项检查先 running，再 pass/fail/skip（附 config / recommendation）
#   3. [DONE]
# ---------------------------------------------------------------------------


def _sse(payload: dict[str, object]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


# -- 检查项声明 ---------------------------------------------------------------

_CHECK_SPECS: list[tuple[str, str, list[str]]] = [
    ("model_api", "模型 API 可用性", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("tool_call", "Tool Call 基础支持", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("tool_call_stream", "流式 Tool Call", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    # ("tool_choice_forced", "tool_choice 强制指定", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("vision", "多模态图片输入", ["BASE_URL", "MODEL_ID", "SUPPORTS_VISION"]),
    ("image_mode", "工具结果图片模式", ["TOOL_RESULT_IMAGE_MODE", "SUPPORTS_VISION"]),
    ("sandbox_image", "沙箱镜像", ["SANDBOX_ENABLED", "SANDBOX_IMAGE"]),
    ("local_registry", "本地包代理", ["SANDBOX_LOCAL_REGISTRY"]),
    ("sandbox_registries", "沙箱包源", ["SANDBOX_PIP_INDEX_URL", "SANDBOX_NPM_CONFIG_REGISTRY"]),
]


def _build_init_event() -> str:
    items = [
        {"id": cid, "name": name, "status": "pending", "env_vars": env_vars} for cid, name, env_vars in _CHECK_SPECS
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
    if status == "fail" and recommendation:
        payload["recommendation"] = recommendation
    return _sse(payload)


# -- Tool Call 检查用的简单 tool schema ----------------------------------------

_SIMPLE_TOOL = [
    {
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Get the current weather for a city.",
            "parameters": {
                "type": "object",
                "properties": {
                    "city": {"type": "string", "description": "City name"},
                },
                "required": ["city"],
            },
        },
    },
]

_CHECK_MESSAGES = [
    {"role": "user", "content": "What is the weather in Beijing?"},
]


def _build_chat_url(cfg: EngineConfig) -> str:
    return f"{cfg.base_url.rstrip('/')}/chat/completions"


def _build_auth_headers(cfg: EngineConfig) -> dict[str, str]:
    headers: dict[str, str] = {"Content-Type": "application/json"}
    if cfg.api_key:
        headers["Authorization"] = f"Bearer {cfg.api_key}"
    return headers


def _model_config(cfg: EngineConfig) -> dict[str, object]:
    return {
        "BASE_URL": cfg.base_url,
        "API_KEY": _mask(cfg.api_key) if cfg.api_key else "",
        "MODEL_ID": cfg.model,
    }


def _validate_tool_calls(data: dict) -> list[dict]:
    """从非流式响应中提取并校验 tool_calls，返回列表；校验失败抛异常。"""
    tool_calls = (data.get("choices") or [{}])[0].get("message", {}).get("tool_calls")
    if not tool_calls:
        raise ValueError("模型未返回 tool_calls")
    for tc in tool_calls:
        raw = tc.get("function", {}).get("arguments", "")
        json.loads(raw)
    return tool_calls


def _validate_stream_tool_calls(lines: list[str]) -> list[dict]:
    """从流式 SSE 行中解析并校验 tool_calls，返回列表；校验失败抛异常。"""
    fragments: dict[int, dict] = {}
    for line in lines:
        if not line.startswith("data: "):
            continue
        payload = line[len("data: ") :]
        if payload.strip() == "[DONE]":
            break
        try:
            chunk = json.loads(payload)
        except json.JSONDecodeError:
            continue
        delta = (chunk.get("choices") or [{}])[0].get("delta", {})
        for tc in delta.get("tool_calls") or []:
            idx = tc.get("index", 0)
            func = tc.get("function", {})
            if idx not in fragments:
                fragments[idx] = {"name": "", "arguments": ""}
            if "name" in func:
                fragments[idx]["name"] += func["name"]
            if "arguments" in func:
                fragments[idx]["arguments"] += func["arguments"]

    if not fragments:
        raise ValueError("流式响应中未包含 tool_calls")

    result = []
    for idx in sorted(fragments):
        frag = fragments[idx]
        json.loads(frag["arguments"])
        result.append(frag)
    return result


# -- 各检查项实现 — 返回 (status, message, config, recommendation) ---------------

_CheckResult = tuple[str, str, dict[str, object], str]


async def _do_model_api(cfg: EngineConfig) -> _CheckResult:
    config = _model_config(cfg)
    if not cfg.base_url:
        return ("fail", "BASE_URL 未配置", config, "设置 BASE_URL 为模型 API 地址")

    url = f"{cfg.base_url.rstrip('/')}/models"
    headers: dict[str, str] = {}
    if cfg.api_key:
        headers["Authorization"] = f"Bearer {cfg.api_key}"
    try:
        async with httpx.AsyncClient(timeout=10, verify=get_ssl_verify()) as client:
            resp = await client.get(url, headers=headers)
            resp.raise_for_status()
        return ("pass", f"{cfg.base_url} 可用", config, "")
    except Exception as exc:
        return (
            "fail",
            f"请求失败: {exc}",
            config,
            "检查 BASE_URL 是否正确、API_KEY 是否有效、网络是否可达",
        )


async def _do_tool_call(cfg: EngineConfig) -> _CheckResult:
    config = _model_config(cfg)
    if not cfg.base_url or not cfg.model:
        return (
            "fail",
            "BASE_URL 或 MODEL_ID 未配置",
            config,
            "设置 BASE_URL 和 MODEL_ID，确保模型支持 function calling",
        )
    payload = {
        "model": cfg.model,
        "messages": _CHECK_MESSAGES,
        "tools": _SIMPLE_TOOL,
        "tool_choice": "auto",
        "temperature": 0,
    }
    try:
        async with httpx.AsyncClient(timeout=30, verify=get_ssl_verify()) as client:
            resp = await client.post(
                _build_chat_url(cfg),
                json=payload,
                headers=_build_auth_headers(cfg),
            )
            resp.raise_for_status()
            _validate_tool_calls(resp.json())
        return ("pass", f"模型 {cfg.model} 支持 tool call", config, "")
    except json.JSONDecodeError:
        return (
            "fail",
            "模型返回的 tool call arguments 不是合法 JSON",
            config,
            f"模型 {cfg.model} 的 tool call 输出格式异常，建议更换模型",
        )
    except ValueError as exc:
        return (
            "fail",
            str(exc),
            config,
            f"当前模型 {cfg.model} 可能不支持 function calling，请更换模型",
        )
    except Exception as exc:
        return (
            "fail",
            f"请求失败: {exc}",
            config,
            "检查模型 API 是否正常，确认模型支持 function calling",
        )


async def _do_tool_call_stream(cfg: EngineConfig) -> _CheckResult:
    config = _model_config(cfg)
    if not cfg.base_url or not cfg.model:
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")
    payload = {
        "model": cfg.model,
        "messages": _CHECK_MESSAGES,
        "tools": _SIMPLE_TOOL,
        "tool_choice": "auto",
        "stream": True,
        "temperature": 0,
    }
    try:
        async with httpx.AsyncClient(timeout=30, verify=get_ssl_verify()) as client:
            resp = await client.post(
                _build_chat_url(cfg),
                json=payload,
                headers=_build_auth_headers(cfg),
            )
            resp.raise_for_status()
            lines = resp.text.splitlines()
        _validate_stream_tool_calls(lines)
        return ("pass", f"模型 {cfg.model} 支持流式 tool call", config, "")
    except json.JSONDecodeError:
        return (
            "fail",
            "流式 tool call arguments 不是合法 JSON",
            config,
            f"模型 {cfg.model} 的流式 tool call 输出格式异常，建议更换模型",
        )
    except ValueError as exc:
        return (
            "fail",
            str(exc),
            config,
            f"模型 {cfg.model} 可能不支持流式 tool call，建议更换模型或关闭流式模式",
        )
    except Exception as exc:
        return ("fail", f"请求失败: {exc}", config, "检查模型 API 是否正常")


async def _do_tool_choice_forced(cfg: EngineConfig) -> _CheckResult:
    config = _model_config(cfg)
    if not cfg.base_url or not cfg.model:
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")
    payload = {
        "model": cfg.model,
        "messages": [{"role": "user", "content": "Hello"}],
        "tools": _SIMPLE_TOOL,
        "tool_choice": {"type": "function", "function": {"name": "get_weather"}},
        "temperature": 0,
    }
    try:
        async with httpx.AsyncClient(timeout=30, verify=get_ssl_verify()) as client:
            resp = await client.post(
                _build_chat_url(cfg),
                json=payload,
                headers=_build_auth_headers(cfg),
            )
            resp.raise_for_status()
            tool_calls = _validate_tool_calls(resp.json())
        called_name = tool_calls[0].get("function", {}).get("name", "")
        if called_name != "get_weather":
            return (
                "fail",
                f"指定调用 get_weather 但模型返回了 {called_name}",
                config,
                "模型未正确遵循 tool_choice 指定，部分功能可能受限",
            )
        return ("pass", f"模型 {cfg.model} 支持 tool_choice 指定调用", config, "")
    except httpx.HTTPStatusError as exc:
        return (
            "fail",
            f"API 返回 {exc.response.status_code}，不支持 tool_choice 指定格式",
            config,
            "该模型/API 不支持 tool_choice 强制指定函数，部分功能将不可用",
        )
    except json.JSONDecodeError:
        return (
            "fail",
            "tool call arguments 不是合法 JSON",
            config,
            f"模型 {cfg.model} 在强制 tool_choice 下输出格式异常",
        )
    except ValueError as exc:
        return ("fail", str(exc), config, "模型在 tool_choice 指定模式下未返回 tool_calls")
    except Exception as exc:
        return ("fail", f"请求失败: {exc}", config, "检查模型 API 是否正常")


# 10x10 红色，用于多模态检测
_TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP8z4APMOGVHbHSAEEsAROxCnMTAAAAAElFTkSuQmCC"


def _check_vision_understanding(content: str) -> bool:
    """检查模型回复是否包含 'red'，说明真正理解了图片内容。"""
    return "red" in content.lower()


async def _do_vision(cfg: EngineConfig) -> _CheckResult:
    """发送一张纯红色图片，验证模型能否接受图片输入并正确识别颜色。

    判定逻辑：
    - API 拒绝请求 (400/422) → fail（不支持图片格式）
    - 返回空内容 → fail（接受了格式但未处理）
    - 返回内容但未提及 red → warn（接受图片但可能未真正理解）
    - 返回内容且包含 red → pass（真正具备视觉理解能力）
    """
    config: dict[str, object] = {
        "SUPPORTS_VISION": cfg.supports_vision,
        "MODEL_ID": cfg.model,
    }
    if not cfg.supports_vision:
        return ("skip", "SUPPORTS_VISION=false，跳过检查", config, "")
    if not cfg.base_url or not cfg.model:
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")

    payload = {
        "model": cfg.model,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": (
                            "This is a solid color image. " "What color is it? Answer with ONLY one word: red or green."
                        ),
                    },
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{_TINY_PNG_B64}"},
                    },
                ],
            }
        ],
        "max_tokens": 20,
        "temperature": 0,
    }
    try:
        async with httpx.AsyncClient(timeout=30, verify=get_ssl_verify()) as client:
            resp = await client.post(
                _build_chat_url(cfg),
                json=payload,
                headers=_build_auth_headers(cfg),
            )
            resp.raise_for_status()
            data = resp.json()
        content = (data.get("choices") or [{}])[0].get("message", {}).get("content", "")
        config["model_response"] = content
        if not content:
            return (
                "fail",
                "模型返回空内容，可能不支持图片输入",
                config,
                "设置 SUPPORTS_VISION=false 或更换支持视觉的模型",
            )
        if _check_vision_understanding(content):
            return ("pass", f"模型正确识别图片颜色为红色（回复: {content.strip()}）", config, "")
        return (
            "warn",
            f"模型接受了图片但未正确识别颜色（回复: {content.strip()}, 期望包含 red）",
            config,
            "模型可能不具备真正的视觉理解能力，图片相关功能可能不可靠",
        )
    except httpx.HTTPStatusError as exc:
        code = exc.response.status_code
        if code in (400, 422):
            return (
                "fail",
                f"API 返回 {code}，模型不支持图片输入",
                config,
                "设置 SUPPORTS_VISION=false 以禁用图片输入，或更换支持视觉的模型",
            )
        return ("fail", f"请求失败: HTTP {code}", config, "检查模型 API 是否正常")
    except Exception as exc:
        return ("fail", f"请求失败: {exc}", config, "检查模型 API 是否正常")


def _build_image_mode_messages(mode: str) -> list[dict]:
    """根据图片模式构造 tool result + image 测试消息序列。

    消息要求模型识别工具返回图片的颜色，用于验证模型能否在
    tool result 上下文中真正理解图片。
    """
    image_part = {
        "type": "image_url",
        "image_url": {"url": f"data:image/png;base64,{_TINY_PNG_B64}"},
    }
    assistant_msg = {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "call_test",
                "type": "function",
                "function": {
                    "name": "get_weather",
                    "arguments": '{"city":"test"}',
                },
            }
        ],
    }
    follow_up = "The tool returned a solid-color image. " "What color is it? Answer with ONLY one word: red or green."
    if mode == "inline":
        return [
            {"role": "user", "content": "Read the screenshot and tell me its color."},
            assistant_msg,
            {
                "role": "tool",
                "tool_call_id": "call_test",
                "content": [
                    {"type": "text", "text": "Here is the screenshot:"},
                    image_part,
                ],
            },
            {"role": "user", "content": follow_up},
        ]
    # user_message
    return [
        {"role": "user", "content": "Read the screenshot and tell me its color."},
        assistant_msg,
        {
            "role": "tool",
            "tool_call_id": "call_test",
            "content": "Screenshot captured successfully.",
        },
        {
            "role": "user",
            "content": [
                {"type": "text", "text": f"Tool returned this image. {follow_up}"},
                image_part,
            ],
        },
    ]


class _ImageModeProbeResult:
    """单个图片模式的探测结果。"""

    __slots__ = ("accepted", "understood", "response")

    def __init__(self, accepted: bool, understood: bool, response: str):
        self.accepted = accepted  # API 接受了请求
        self.understood = understood  # 模型正确识别了颜色
        self.response = response  # 模型原始回复


async def _probe_image_mode(cfg: EngineConfig, mode: str) -> _ImageModeProbeResult:
    """尝试用指定模式发送请求，返回详细探测结果。"""
    payload = {
        "model": cfg.model,
        "messages": _build_image_mode_messages(mode),
        "tools": _SIMPLE_TOOL,
        "max_tokens": 20,
        "temperature": 0,
    }
    try:
        async with httpx.AsyncClient(timeout=30, verify=get_ssl_verify()) as client:
            resp = await client.post(
                _build_chat_url(cfg),
                json=payload,
                headers=_build_auth_headers(cfg),
            )
            resp.raise_for_status()
            data = resp.json()
        content = (data.get("choices") or [{}])[0].get("message", {}).get("content", "")
        understood = _check_vision_understanding(content) if content else False
        return _ImageModeProbeResult(accepted=True, understood=understood, response=content.strip())
    except Exception:
        return _ImageModeProbeResult(accepted=False, understood=False, response="")


async def _do_image_mode(cfg: EngineConfig) -> _CheckResult:
    """检查 TOOL_RESULT_IMAGE_MODE 各模式兼容性及图片理解能力。

    逐一探测 inline / user_message，分别验证：
    1. API 是否接受该模式的请求格式
    2. 模型是否真正理解了工具返回的图片内容（识别红色）
    """
    current = (
        cfg.tool_result_image_mode.value
        if hasattr(cfg.tool_result_image_mode, "value")
        else str(cfg.tool_result_image_mode)
    )
    config: dict[str, object] = {
        "TOOL_RESULT_IMAGE_MODE": current,
        "SUPPORTS_VISION": cfg.supports_vision,
    }

    if not cfg.supports_vision:
        return ("skip", "SUPPORTS_VISION=false，图片模式检查跳过", config, "")
    if current == "disabled":
        return ("skip", "图片模式为 disabled，跳过兼容性检查", config, "")
    if not cfg.base_url or not cfg.model:
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")

    # 探测两种模式
    modes_to_test = ["inline", "user_message"]
    results: dict[str, _ImageModeProbeResult] = {}
    for mode in modes_to_test:
        results[mode] = await _probe_image_mode(cfg, mode)

    accepted = [m for m in modes_to_test if results[m].accepted]
    understood = [m for m in modes_to_test if results[m].understood]

    config["mode_details"] = {
        m: {
            "accepted": results[m].accepted,
            "understood": results[m].understood,
            "response": results[m].response,
        }
        for m in modes_to_test
    }

    # 当前模式的探测结果
    cur_result = results.get(current)

    # 构造摘要
    summary_parts = []
    for m in modes_to_test:
        r = results[m]
        if not r.accepted:
            tag = "不支持"
        elif r.understood:
            tag = "支持且理解图片"
        else:
            tag = f"接受请求但未识别颜色（回复: {r.response or '空'}）"
        marker = " (当前)" if m == current else ""
        summary_parts.append(f"{m}: {tag}{marker}")
    summary = "；".join(summary_parts)

    # 判定结果
    if cur_result and cur_result.accepted and cur_result.understood:
        return ("pass", summary, config, "")

    if cur_result and cur_result.accepted and not cur_result.understood:
        # API 接受但模型没真正看懂图片
        if understood:
            best = understood[0]
            rec = f"当前 {current} 模式下模型未能理解图片，建议切换为 {best}"
        else:
            rec = "模型在所有模式下均未能正确识别图片颜色，图片相关功能可能不可靠"
        return ("warn", summary, config, rec)

    # 当前模式 API 都不接受
    if accepted:
        if understood:
            rec = f"当前 {current} 不可用，建议改为 {understood[0]}（已验证图片理解）"
        else:
            rec = f"当前 {current} 不可用，建议改为 {accepted[0]}（API 接受但图片理解未验证）"
    else:
        rec = "inline 和 user_message 均不可用，建议设置 TOOL_RESULT_IMAGE_MODE=disabled"
    return ("fail", summary, config, rec)


async def _do_sandbox_image(cfg: EngineConfig) -> _CheckResult:
    config: dict[str, object] = {
        "SANDBOX_ENABLED": cfg.sandbox_enabled,
        "SANDBOX_IMAGE": cfg.sandbox_image,
    }
    # if not cfg.sandbox_enabled:
    #     return ("skip", "沙箱未启用，跳过检查", config, "")
    image = cfg.sandbox_image
    if not image:
        return ("fail", "SANDBOX_IMAGE 未配置", config, "设置 SANDBOX_IMAGE 为沙箱镜像地址")
    try:
        import docker
        import docker.errors

        client = docker.from_env()
        client.images.get(image)
        return ("pass", f"镜像 {image} 存在", config, "")
    except ImportError:
        return ("fail", "docker SDK 未安装", config, "运行 pip install docker 安装 Docker SDK")
    except docker.errors.ImageNotFound:
        return ("fail", f"镜像 {image} 不存在", config, f"运行 docker pull {image} 拉取镜像")
    except Exception as exc:
        return (
            "fail",
            f"Docker 连接失败: {exc}",
            config,
            "确保 Docker 已启动并且当前用户有权限访问 Docker",
        )


async def _do_local_registry(cfg: EngineConfig) -> _CheckResult:
    from blade_agent.host.sandbox.docker_utils import LOCAL_NPM_REGISTRY, LOCAL_PIP_INDEX_URL

    config: dict[str, object] = {"SANDBOX_LOCAL_REGISTRY": cfg.sandbox_local_registry}
    if not cfg.sandbox_local_registry:
        return ("skip", "本地包代理未启用，跳过检查", config, "")

    pip_url = LOCAL_PIP_INDEX_URL.replace("host.docker.internal", "localhost")
    npm_url = LOCAL_NPM_REGISTRY.replace("host.docker.internal", "localhost")
    config["PIP_INDEX_URL"] = pip_url
    config["NPM_REGISTRY"] = npm_url

    errors: list[str] = []
    async with httpx.AsyncClient(timeout=5, verify=False) as client:
        for label, url in [("PyPI 代理", pip_url), ("NPM 代理", npm_url)]:
            try:
                resp = await client.get(url)
                if resp.status_code >= 500:
                    errors.append(f"{label} 返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"{label} 不可达: {exc}")
    if errors:
        return ("fail", "; ".join(errors), config, "确保本地包代理服务已启动")
    return ("pass", "PyPI 代理和 NPM 代理均可达", config, "")


async def _do_sandbox_registries(vibe: VibeCodingSettings) -> _CheckResult:
    pip_url = vibe.sandbox_pip_index_url
    npm_url = vibe.sandbox_npm_config_registry
    config: dict[str, object] = {
        "SANDBOX_PIP_INDEX_URL": pip_url or "",
        "SANDBOX_NPM_CONFIG_REGISTRY": npm_url or "",
    }
    if not pip_url and not npm_url:
        return ("skip", "未配置自定义包源，跳过检查", config, "")

    errors: list[str] = []
    async with httpx.AsyncClient(timeout=5, verify=False) as client:
        if pip_url:
            try:
                resp = await client.get(pip_url)
                if resp.status_code >= 500:
                    errors.append(f"PIP 源返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"PIP 源 ({pip_url}) 不可达: {exc}")
        if npm_url:
            try:
                resp = await client.get(npm_url)
                if resp.status_code >= 500:
                    errors.append(f"NPM 源返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"NPM 源 ({npm_url}) 不可达: {exc}")
    if errors:
        return ("fail", "; ".join(errors), config, "检查包源地址是否正确、服务是否启动")

    passed = []
    if pip_url:
        passed.append("PIP 源")
    if npm_url:
        passed.append("NPM 源")
    return ("pass", f"{'、'.join(passed)}可达", config, "")


# -- 检查项注册表 & 运行 -------------------------------------------------------

from collections.abc import Awaitable, Callable  # noqa: E402

_CheckRunner = Callable[[EngineConfig, VibeCodingSettings], Awaitable[_CheckResult]]


def _make_runners() -> dict[str, _CheckRunner]:
    """返回 check_id → runner 映射。runner 签名统一为 (cfg, vibe) -> _CheckResult。"""
    return {
        "model_api": lambda c, _v: _do_model_api(c),
        "tool_call": lambda c, _v: _do_tool_call(c),
        "tool_call_stream": lambda c, _v: _do_tool_call_stream(c),
        "tool_choice_forced": lambda c, _v: _do_tool_choice_forced(c),
        "vision": lambda c, _v: _do_vision(c),
        "image_mode": lambda c, _v: _do_image_mode(c),
        "sandbox_image": lambda c, _v: _do_sandbox_image(c),
        "local_registry": lambda c, _v: _do_local_registry(c),
        "sandbox_registries": lambda _c, v: _do_sandbox_registries(v),
    }


_CHECK_ORDER = [
    "model_api",
    "tool_call",
    "tool_call_stream",
    "tool_choice_forced",
    "vision",
    "image_mode",
    "sandbox_image",
    "local_registry",
    "sandbox_registries",
]


async def _run_checks(cfg: EngineConfig, vibe: VibeCodingSettings) -> AsyncIterator[str]:
    """依次执行所有检查，先发 init，再逐项 running → result。"""
    yield _build_init_event()

    runners = _make_runners()
    for check_id in _CHECK_ORDER:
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
    runners = _make_runners()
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
