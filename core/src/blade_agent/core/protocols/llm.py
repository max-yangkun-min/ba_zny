"""Provisional stateless LLM client protocol."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, Protocol, runtime_checkable

from ..runtime.types import LLMRequestConfig


@runtime_checkable
class LLMClient(Protocol):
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
        """Prepare canonical history and send the provider-ready request.

        The implementation that owns a provider wire format must prepare the
        canonical history exactly once inside this method. Callers pass the
        canonical history; forwarding wrappers only delegate ``complete``.
        """
        ...

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        """Preview provider preparation without sending a request."""
        ...

    @property
    def default_model(self) -> str: ...
