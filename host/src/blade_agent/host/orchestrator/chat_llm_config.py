"""LLM config helpers for chat orchestration."""

from __future__ import annotations

from typing import Any

from blade_agent.core.runtime.types import LLMRequestConfig

from ..sessions import ModeSpec
from .chat_types import ChatRequest


def build_llm_config(
    *,
    request: ChatRequest,
    mode: ModeSpec,
    session_config: Any,
    default_model: str,
    default_enable_thinking: bool | None,
    context_window: int,
) -> LLMRequestConfig:
    enable_thinking = (
        request.thinking_override
        if request.thinking_override is not None
        else (
            session_config.enable_thinking
            if session_config.enable_thinking is not None
            else default_enable_thinking
        )
    )
    return LLMRequestConfig(
        model=(
            request.model_override
            or mode.model_override
            or session_config.model
            or default_model
        ),
        enable_thinking=enable_thinking,
        context_window=context_window,
    )
