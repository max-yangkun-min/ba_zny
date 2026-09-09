"""Model context saved by MCP Apps, read once per new run.

A card's saved state is reference material provided by an untrusted App. The
run that was already active keeps its frozen version; only a new logical run
loads the latest one.
"""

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


async def load_mcp_app_context(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.mcp_app_context
    if fetcher is None:
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="mcp-app-context-failed")
    if not content or not str(content).strip():
        return Absent()
    return Present(
        ContextValue(
            content=str(content),
            source=ContextSource(
                kind="mcp-app-context",
                form="snapshot",
                key="session-app-state",
            ),
            display={"title": "应用状态"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="mcp-app-context",
        order=372,
        load=load_mcp_app_context,
    )
