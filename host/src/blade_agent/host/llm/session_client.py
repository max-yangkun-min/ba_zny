"""Bind session model selection and credentials for background LLM calls."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from typing import Any

from openai import AuthenticationError

from blade_agent.core.runtime.types import LLMRequestConfig

from .config import USER_ID_HEADER


class SessionScopedLLMClient:

    def __init__(
        self, inner: Any, api_key: str, user_id: str | None = None, *, model: str | None = None,
    ) -> None:
        self._inner = inner
        self.session_api_key = api_key
        self.session_user_id = user_id
        self.session_model = model

    @property
    def default_model(self) -> str:
        return self.session_model or self._inner.default_model

    def _bind_config(self, config: LLMRequestConfig | None) -> LLMRequestConfig:
        # Keep the selected model paired with the credentials resolved for it.
        if config is None:
            config = LLMRequestConfig(model=self.session_model, api_key=self.session_api_key)
        else:
            config = replace(
                config, model=self.session_model or config.model,
                api_key=config.api_key or self.session_api_key,
            )
        if self.session_user_id:
            headers = {
                key: value
                for key, value in (config.extra_headers or {}).items()
                if key.lower() != USER_ID_HEADER.lower()
            }
            headers[USER_ID_HEADER] = self.session_user_id
            config = config.with_extra_headers(headers)
        return config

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
        config = self._bind_config(config)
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
            if not self.session_api_key:
                raise
            raise RuntimeError(
                "模型服务身份验证失败，请稍后重试；若持续失败，请联系管理员检查服务。"
            ) from exc

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        prepare = getattr(self._inner, "prepare_history", None)
        if callable(prepare):
            return prepare(messages, config=self._bind_config(config))
        return messages
