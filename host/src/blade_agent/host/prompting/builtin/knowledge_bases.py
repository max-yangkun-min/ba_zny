"""Knowledge-base scope (names + owner agent_hint) as a projected, diff-capable Context atom."""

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


def _knowledge_bases_result(content: str | None) -> ContextResult:
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="runtime-context",
                form="diff",
                key="knowledge-bases",
            ),
            display={"title": "指定的知识库"},
        )
    )


async def load_knowledge_bases(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.knowledge_bases
    if fetcher is None:
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="knowledge-bases-read-failed")
    return _knowledge_bases_result(content)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="runtime-knowledge-bases",
        order=365,
        load=load_knowledge_bases,
    )
