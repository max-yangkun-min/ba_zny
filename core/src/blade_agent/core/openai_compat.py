"""Compatibility rules for OpenAI-compatible models."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Literal

ThinkingRequestFormat = Literal[
    "none",
    "openai_reasoning_effort",
    "openrouter_reasoning",
    "zai_thinking",
    "qwen_enable_thinking",
]
ReplayReasoningMode = Literal["keep", "textify", "drop"]


@dataclass(frozen=True)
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
    content_fields: tuple[str, ...] = ("content",)
    max_tokens_field: Literal["max_completion_tokens", "max_tokens"] = (
        "max_completion_tokens"
    )
    supports_developer_role: bool = True
    supports_stream_usage: bool = True
    supports_image_input: bool = False
    allow_data_url: bool = True
    requires_reasoning_replay: bool = False
    replay_reasoning_mode: ReplayReasoningMode = "keep"
    normalize_tool_call_id: bool = False


DEFAULT_COMPAT = OpenAICompat()
OPENROUTER_COMPAT = OpenAICompat(
    family="openrouter",
    thinking_request_format="openrouter_reasoning",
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
)
KIMI_K25_COMPAT = OpenAICompat(
    family="kimi-k2.5",
    thinking_request_format="openrouter_reasoning",
    requires_reasoning_replay=True,
)


def resolve_compat(model: str, api_base: str = "") -> OpenAICompat:
    """Resolve compatibility rules for a model family.

    The rules are intentionally small and readable instead of fully dynamic.
    """
    model_lower = model.lower()
    api_base_lower = api_base.lower()

    compat = DEFAULT_COMPAT
    if "openrouter.ai" in api_base_lower:
        compat = OPENROUTER_COMPAT

    if model_lower.startswith("z-ai/glm-"):
        compat = ZAI_GLM_COMPAT
    elif model_lower.startswith("qwen/"):
        compat = QWEN_THINKING_COMPAT
    elif model_lower == "moonshotai/kimi-k2.5":
        compat = KIMI_K25_COMPAT
    elif model_lower.startswith("minimax/"):
        compat = MINIMAX_M2_COMPAT

    supports_image = _supports_images(model_lower, compat)
    allow_data_url = supports_image
    return replace(
        compat, supports_image_input=supports_image, allow_data_url=allow_data_url
    )


def _supports_images(model_lower: str, compat: OpenAICompat) -> bool:
    if model_lower.startswith("qwen/qwen3.5-"):
        return True
    if "glm-" in model_lower and model_lower.endswith("v"):
        return True
    if (
        "-vl-" in model_lower
        or "-vision" in model_lower
        or model_lower.endswith("-vision")
    ):
        return True
    if "qwen3-vl" in model_lower:
        return True
    if compat.family == "openrouter" and (
        "-vl-" in model_lower or "vision" in model_lower or model_lower.endswith("v")
    ):
        return True
    return False
