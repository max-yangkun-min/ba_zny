"""检查模型是否支持基础 tool call（tool_choice=auto，非流式）。"""

from __future__ import annotations

import json

from blade_agent.host.llm.config import EngineConfig

from ._common import (
    CHECK_MESSAGES,
    SIMPLE_TOOL,
    CheckResult,
    build_auth_headers,
    build_chat_url,
    model_config,
    new_client,
    validate_tool_calls,
)


async def run(cfg: EngineConfig) -> CheckResult:
    config = model_config(cfg)
    if not cfg.base_url or not cfg.model:
        return (
            "fail",
            "BASE_URL 或 MODEL_ID 未配置",
            config,
            "设置 BASE_URL 和 MODEL_ID，确保模型支持 function calling",
        )
    payload = {
        "model": cfg.model,
        "messages": CHECK_MESSAGES,
        "tools": SIMPLE_TOOL,
        "tool_choice": "auto",
        "temperature": 0,
    }
    try:
        async with new_client() as client:
            resp = await client.post(
                build_chat_url(cfg),
                json=payload,
                headers=build_auth_headers(cfg),
            )
            resp.raise_for_status()
            validate_tool_calls(resp.json())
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
