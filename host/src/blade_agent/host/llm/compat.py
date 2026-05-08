"""Compatibility rules for OpenAI-compatible models."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, Literal

ThinkingRequestFormat = Literal[
    "none",
    "openai_reasoning_effort",
    "openrouter_reasoning",
    "zai_thinking",
    "qwen_enable_thinking",
    "sglang_chat_template",
]
ReplayReasoningMode = Literal["keep", "textify", "drop"]


@dataclass(frozen=True, slots=True)
class OpenAICompat:
    family: str = "default"
    thinking_request_format: ThinkingRequestFormat = "none"
    reasoning_fields: tuple[str, ...] = (
        "reasoning",
        "reasoning_content",
        "reasoning_text",
        "thinking",
    )
    reasoning_details_fields: tuple[str, ...] = ("reasoning_details",)
    max_tokens_field: Literal["max_completion_tokens", "max_tokens"] = (
        "max_completion_tokens"
    )
    supports_developer_role: bool = True
    supports_stream_usage: bool = True
    supports_image_input: bool = False
    allow_data_url: bool = True
    tool_result_image_mode: str = "user_message"
    requires_reasoning_replay: bool = False
    replay_reasoning_mode: ReplayReasoningMode = "keep"
    # 历史回放时除 reasoning 外是否写入 reasoning_content（OpenRouter、Kimi/DeepSeek
    # 官方等在开启 thinking 后校验 tool_calls 轮次必须有该字段；与 thinking 请求体
    # 用哪套格式无关，避免仅匹配 openrouter.ai 时漏掉官方 Base URL）。
    replay_assistant_reasoning_content: bool = False
    normalize_tool_call_id: bool = False

    def build_thinking_params(
        self, enabled: bool
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        extra_body: dict[str, Any] = {}
        kwargs: dict[str, Any] = {}

        if self.thinking_request_format == "openrouter_reasoning":
            extra_body["reasoning"] = {"enabled": enabled}
        elif self.thinking_request_format == "zai_thinking":
            extra_body["thinking"] = {
                "type": "enabled" if enabled else "disabled"
            }
        elif self.thinking_request_format == "qwen_enable_thinking":
            extra_body["enable_thinking"] = enabled
        elif self.thinking_request_format == "sglang_chat_template":
            extra_body["chat_template_kwargs"] = {"enable_thinking": enabled}
        elif self.thinking_request_format == "openai_reasoning_effort":
            kwargs["reasoning_effort"] = "medium" if enabled else "none"

        return extra_body, kwargs


DEFAULT_COMPAT = OpenAICompat()
OPENROUTER_COMPAT = OpenAICompat(
    family="openrouter",
    thinking_request_format="openrouter_reasoning",
    # 开启 thinking 后，多轮 tool 请求里历史 assistant 必须带回 reasoning_content。
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
# 月之暗面官方 OpenAI-compatible（模型 id 多为 kimi-*，不是 OpenRouter 的 moonshotai/ 前缀）
MOONSHOT_OFFICIAL_COMPAT = OpenAICompat(
    family="moonshot-official",
    thinking_request_format="openrouter_reasoning",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
# DeepSeek 官方 API（api.deepseek.com）
DEEPSEEK_OFFICIAL_COMPAT = OpenAICompat(
    family="deepseek-official",
    thinking_request_format="openrouter_reasoning",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
ZAI_GLM_COMPAT = OpenAICompat(
    family="zai-glm",
    thinking_request_format="zai_thinking",
    supports_developer_role=False,
    requires_reasoning_replay=True,
)
QWEN_THINKING_COMPAT = OpenAICompat(
    family="qwen-thinking",
    thinking_request_format="qwen_enable_thinking",
    requires_reasoning_replay=True,
)
MINIMAX_M2_COMPAT = OpenAICompat(
    family="minimax-m2",
    thinking_request_format="openrouter_reasoning",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
KIMI_K25_COMPAT = OpenAICompat(
    family="kimi-k2.5",
    thinking_request_format="openrouter_reasoning",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
SGLANG_QWEN_COMPAT = OpenAICompat(
    family="sglang-qwen",
    thinking_request_format="sglang_chat_template",
    requires_reasoning_replay=True,
)


def resolve_compat(
    model: str,
    api_base: str = "",
    backend: str = "",
    *,
    supports_vision_override: bool | None = None,
    tool_result_image_mode: str = "user_message",
) -> OpenAICompat:
    model_lower = model.lower()
    api_base_lower = api_base.lower()

    if backend in {"sglang", "vllm"}:
        compat = SGLANG_QWEN_COMPAT
    elif "openrouter.ai" in api_base_lower:
        compat = OPENROUTER_COMPAT
    elif "api.moonshot.cn" in api_base_lower or "api.moonshot.com" in api_base_lower:
        compat = MOONSHOT_OFFICIAL_COMPAT
    elif "api.deepseek.com" in api_base_lower:
        compat = DEEPSEEK_OFFICIAL_COMPAT
    else:
        compat = DEFAULT_COMPAT

    if backend not in {"sglang", "vllm"}:
        if model_lower.startswith("z-ai/glm-"):
            compat = ZAI_GLM_COMPAT
        elif model_lower.startswith("qwen/"):
            compat = QWEN_THINKING_COMPAT
        elif model_lower == "moonshotai/kimi-k2.5":
            compat = KIMI_K25_COMPAT
        elif model_lower.startswith("minimax/"):
            compat = MINIMAX_M2_COMPAT

    supports_image = supports_vision_override if supports_vision_override is not None else True
    return replace(
        compat,
        supports_image_input=supports_image,
        allow_data_url=supports_image,
        tool_result_image_mode=tool_result_image_mode,
    )
