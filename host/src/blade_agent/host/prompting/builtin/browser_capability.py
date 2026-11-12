"""BSS browser availability is a diff-capable runtime Context contribution."""
from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import Absent, ContextLoadContext, ContextResult, ContextSource, ContextValue, Present


async def load_browser_capability(context: ContextLoadContext) -> ContextResult:
    if context.snapshot is not None and context.snapshot.is_tool_disabled("bash:Bash", "Bash"):
        return Absent()
    fetcher = context.services.browser_capability
    if fetcher is None:
        return Absent()
    try:
        policy = await fetcher(context)
    except Exception:
        policy = None
    if policy is None:
        # Replace a previously allowed snapshot too: an unavailable policy must
        # not leave stale instructions inviting retries and repair attempts.
        content = "Browser capability: temporarily unavailable. Do not retry Chrome, restart/install browser components, or use browser repair. Other terminal, file and independent HTTP/search tools remain available."
    elif policy["enabled"]:
        content = "Browser capability: enabled on demand. Chrome may be started when a task actually needs the browser; avoid idle warm-up."
    else:
        content = (f"Browser capability: disabled by {policy['source']} (BROWSER_DISABLED; retryable=false). "
                   "Do not use Chrome/browser tools or browser skills, inspect browser tabs, retry, repair, install or start a replacement browser. "
                   "If the task requires browser interaction, explain that an administrator must enable it. "
                   "Independent HTTP/search APIs, files, terminal, phones and connected computers remain available.")
    return Present(ContextValue(content=content, source=ContextSource(kind="runtime-context", form="diff", key="browser-capability"), display={"title": "浏览器可用能力"}))


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(name="runtime-browser-capability", order=365, load=load_browser_capability)
