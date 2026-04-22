"""检查模型是否支持 tool_choice 强制指定特定函数。"""

from __future__ import annotations

import json

import httpx

from blade_agent.host.llm.config import EngineConfig

from ._common import (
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
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")
    payload = {
        "model": cfg.model,
        "messages": [{"role": "user", "content": "Hello"}],
        "tools": SIMPLE_TOOL,
        "tool_choice": {"type": "function", "function": {"name": "get_weather"}},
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
            tool_calls = validate_tool_calls(resp.json())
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
