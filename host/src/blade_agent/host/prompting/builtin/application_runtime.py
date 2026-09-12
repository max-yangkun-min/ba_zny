"""Session application CLI/UI state as a Context contribution.

The server used to prefix ``<application_runtime>`` onto the user message.
The App-provided snapshot is untrusted reference state, so it belongs in the
run snapshot and must never become part of the user's own words.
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


async def load_application_runtime(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.application_runtime
    if fetcher is None:
        # 续跑沿用上一版；新请求没带 app_context 也不等于用户删除。
        if context.previous_value is not None:
            return Present(context.previous_value)
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="application-runtime-failed")
    if not content or not str(content).strip():
        return Absent()
    return Present(
        ContextValue(
            content=str(content),
            source=ContextSource(
                kind="application-runtime",
                form="snapshot",
                key="session-app",
            ),
            display={"title": "应用运行状态"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="application-runtime",
        order=370,
        load=load_application_runtime,
    )
