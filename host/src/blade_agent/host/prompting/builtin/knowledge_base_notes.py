"""Explicitly @-selected knowledge-base note as a Context contribution.

The note used to be prefixed onto the user message. It describes which
knowledge bases the user pointed the agent at, so it is run context, not the
user's own words.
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


async def load_knowledge_base_notes(
    context: ContextLoadContext,
) -> ContextResult:
    fetcher = context.services.knowledge_base_notes
    if fetcher is None:
        if context.previous_value is not None:
            return Present(context.previous_value)
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="knowledge-base-notes-failed")
    if not content or not str(content).strip():
        return Absent()
    return Present(
        ContextValue(
            content=str(content),
            source=ContextSource(
                kind="knowledge-base-notes",
                form="snapshot",
                key="selection",
            ),
            display={"title": "知识库选择"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="knowledge-base-notes",
        order=368,
        load=load_knowledge_base_notes,
    )
