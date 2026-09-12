"""Connected computer metadata as a projected, diff-capable Context atom."""
from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    ContextLoadContext,
    ContextResult,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)


def _connected_computers_result(content: str | None) -> ContextResult:
    if content == "__UNCHANGED__":
        return Unavailable(error_code="connected-computers-unchanged")
    if content == "__UNAVAILABLE__":
        return Unavailable(error_code="connected-computers-unavailable")
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="runtime-context",
                form="diff",
                key="connected-computers",
            ),
            display={"title": "已连接的电脑"},
        )
    )


async def load_connected_computers(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.connected_computers
    if fetcher is None:
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="connected-computers-read-failed")
    return _connected_computers_result(content)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="runtime-connected-computers",
        order=360,
        load=load_connected_computers,
    )
