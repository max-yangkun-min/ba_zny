"""The platform's own description of the sandbox this session runs in.

This used to travel as an inline ``home`` scoped instruction, which put it in
direct conflict with the user's own ``/root/.agents/AGENTS.md``: the scope
de-duplication dropped it whenever that file existed, so the description only
ever reached the model because container setup overwrote the user's file with
it. It is platform content, not user instructions, so it gets its own atom.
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

SANDBOX_DESCRIPTION_VISIBLE_PATH = "/root/.blade/SANDBOX_DESC.md"


def build_sandbox_description(body: str | None) -> str:
    text = (body or "").strip()
    if not text:
        return ""
    return "\n".join(
        (
            "<sandbox-description>",
            f"以下是这台沙盒的环境说明，同样的内容也在 {SANDBOX_DESCRIPTION_VISIBLE_PATH}。",
            "这个文件由平台维护，请不要修改它——你的改动会在下次启动沙盒时被覆盖。",
            "需要写自己的长期约定时，写到 /root/.agents/AGENTS.md。",
            "",
            text,
            "</sandbox-description>",
        )
    )


def _sandbox_description_result(body: str | None) -> ContextResult:
    content = build_sandbox_description(body)
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="sandbox-description",
                form="document",
                key="baked-manifest",
            ),
            display={"title": "沙盒环境说明"},
        )
    )


async def load_sandbox_description(context: ContextLoadContext) -> ContextResult:
    if context.snapshot is not None and context.snapshot.is_tool_disabled(
        "bash:Bash", "Bash"
    ):
        return Absent()
    fetcher = context.services.sandbox_agents_md
    if fetcher is None:
        return Absent()
    try:
        body = await fetcher(context)
    except Exception:
        return Unavailable(error_code="sandbox-description-read-failed")
    return _sandbox_description_result(body)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="sandbox-description",
        order=310,
        load=load_sandbox_description,
    )
