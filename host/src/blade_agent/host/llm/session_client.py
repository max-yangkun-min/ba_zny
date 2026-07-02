"""Session-scoped LLM client wrapper that injects a per-session api_key."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from typing import Any

from blade_agent.core.runtime.types import LLMRequestConfig


class SessionScopedLLMClient:

    def __init__(self, inner: Any, api_key: str) -> None:
        self._inner = inner
        self.session_api_key = api_key

    @property
    def default_model(self) -> str:
        return self._inner.default_model

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Callable[[Any], None] | None = None,
        on_reasoning_delta: Callable[[str], None] | None = None,
        on_tool_call_created: Callable[[Any], None] | None = None,
    ) -> dict[str, Any]:
        if config is None:
            config = LLMRequestConfig(api_key=self.session_api_key)
        elif not config.api_key:
            config = replace(config, api_key=self.session_api_key)
        return await self._inner.complete(
            messages,
            tools=tools,
            config=config,
            on_delta=on_delta,
            on_reasoning_delta=on_reasoning_delta,
            on_tool_call_created=on_tool_call_created,
        )

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        prepare = getattr(self._inner, "prepare_history", None)
        if callable(prepare):
            return prepare(messages, config=config)
        return messages
