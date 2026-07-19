"""Session-scoped LLM client wrapper that injects a per-session api_key."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from typing import Any

from openai import AuthenticationError

from blade_agent.core.runtime.types import LLMRequestConfig

from .config import USER_ID_HEADER


class SessionScopedLLMClient:

    def __init__(self, inner: Any, api_key: str, user_id: str | None = None) -> None:
        self._inner = inner
        self.session_api_key = api_key
        self.session_user_id = user_id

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
        if self.session_user_id:
            headers = {
                key: value
                for key, value in (config.extra_headers or {}).items()
                if key.lower() != USER_ID_HEADER.lower()
            }
            headers[USER_ID_HEADER] = self.session_user_id
            config = config.with_extra_headers(headers)
        try:
            return await self._inner.complete(
                messages,
                tools=tools,
                config=config,
                on_delta=on_delta,
                on_reasoning_delta=on_reasoning_delta,
                on_tool_call_created=on_tool_call_created,
            )
        except AuthenticationError as exc:
            raise RuntimeError(
                "当前账号的访问令牌无效或已过期，请先在设置页面重新生成访问令牌"
            ) from exc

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
