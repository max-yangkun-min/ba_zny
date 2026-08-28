"""Connected computer metadata as a projected, diff-capable Context atom."""
from __future__ import annotations
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import Absent, AssembleContext, ContextResult, ContextSource, ContextValue, Present

def render_connected_computers(context: AssembleContext) -> ContextResult:
    content = context.connected_computers
    if content == "__UNCHANGED__":
        from blade_agent.host.prompting.types import Unavailable
        return Unavailable(error_code="connected-computers-unchanged")
    if content == "__UNAVAILABLE__":
        from blade_agent.host.prompting.types import Unavailable
        return Unavailable(error_code="connected-computers-unavailable")
    if not content:
        return Absent()
    return Present(ContextValue(
        content=content,
        source=ContextSource(kind="runtime-context", form="diff", key="connected-computers"),
        display={"title": "已连接的电脑"},
    ))

def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(name="runtime-connected-computers", order=360, render=render_connected_computers)
