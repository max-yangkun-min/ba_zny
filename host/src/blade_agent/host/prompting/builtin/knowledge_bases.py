"""Knowledge-base scope (names + owner agent_hint) as a projected, diff-capable Context atom."""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembleContext,
    ContextResult,
    ContextSource,
    ContextValue,
    Present,
)


def render_knowledge_bases(context: AssembleContext) -> ContextResult:
    content = context.knowledge_bases
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(kind="runtime-context", form="diff", key="knowledge-bases"),
            display={"title": "指定的知识库"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(name="runtime-knowledge-bases", order=365, render=render_knowledge_bases)
