"""Shared helpers for environment checks."""

from __future__ import annotations

import json
import re

import httpx

from blade_agent.host.llm.app_identity import merge_app_identity_headers
from blade_agent.host.llm.config import EngineConfig, get_ssl_verify

CheckResult = tuple[str, str, dict[str, object], str]

# Diagnostics can contain a URL alone or a URL embedded in an exception message.
_URL_USERINFO = re.compile(r"""(https?://)[^\s/?#<>"']*@""", re.IGNORECASE)


def strip_url_userinfo(text: str) -> str:
    return _URL_USERINFO.sub(r"\g<1>", text)


SIMPLE_TOOL = [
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

CHECK_MESSAGES = [
    {"role": "user", "content": "What is the weather in Beijing?"},
]

TINY_RED_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP8z4AP"
    "MOGVHbHSAEEsAROxCnMTAAAAAElFTkSuQmCC"
)

VISION_CHECK_MAX_TOKENS = 80
VISION_CHECK_RETRY_MAX_TOKENS = 256


def build_chat_url(cfg: EngineConfig) -> str:
    return f"{cfg.base_url.rstrip('/')}/chat/completions"


def build_auth_headers(cfg: EngineConfig) -> dict[str, str]:
    headers = merge_app_identity_headers({"Content-Type": "application/json", **cfg.provider_headers})
    if cfg.api_key:
        headers["Authorization"] = f"Bearer {cfg.api_key}"
    return headers


def mask(value: str) -> str:
    """对敏感值做脱敏处理，只保留前 4 位和后 4 位。"""
    if not value or len(value) <= 8:
        return "***" if value else ""
    return f"{value[:4]}...{value[-4:]}"


def model_config(cfg: EngineConfig) -> dict[str, object]:
    return {
        "BASE_URL": cfg.base_url,
        "API_KEY": mask(cfg.api_key) if cfg.api_key else "",
        "MODEL_ID": cfg.model,
    }


def validate_tool_calls(data: dict) -> list[dict]:
    """从非流式响应中提取并校验 tool_calls，返回列表；校验失败抛异常。"""
    tool_calls = (data.get("choices") or [{}])[0].get("message", {}).get("tool_calls")
    if not tool_calls:
        raise ValueError("模型未返回 tool_calls")
    for tc in tool_calls:
        raw = tc.get("function", {}).get("arguments", "")
        json.loads(raw)
    return tool_calls


def validate_stream_tool_calls(lines: list[str]) -> list[dict]:
    """从流式 SSE 行中解析并校验 tool_calls，返回列表；校验失败抛异常。"""
    fragments: dict[int, dict] = {}
    for line in lines:
        if not line.startswith("data: "):
            continue
        payload = line[len("data: "):]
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


def check_vision_understanding(content: str) -> bool:
    """检查模型回复是否包含 'red'，说明真正理解了图片内容。"""
    return "red" in content.lower()


def extract_message_content(data: dict) -> str:
    """从 Chat Completions 响应中提取首条消息文本内容。"""
    message = (data.get("choices") or [{}])[0].get("message", {})
    content = message.get("content", "")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, dict):
                text = part.get("text")
                if isinstance(text, str):
                    parts.append(text)
        return "\n".join(parts).strip()
    return ""


def extract_finish_reason(data: dict) -> str:
    """提取首条 choice 的 finish_reason。"""
    reason = (data.get("choices") or [{}])[0].get("finish_reason", "")
    return reason if isinstance(reason, str) else ""


def ssl_verify() -> bool:
    return get_ssl_verify()


def new_client(timeout: int = 30, verify: bool | None = None) -> httpx.AsyncClient:
    """创建 httpx 异步客户端的便捷工厂。"""
    if verify is None:
        verify = ssl_verify()
    return httpx.AsyncClient(timeout=timeout, verify=verify)
