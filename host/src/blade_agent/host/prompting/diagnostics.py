"""Small helpers for prompt assembly diagnostics."""

from __future__ import annotations

import json

from blade_agent.host.prompting.types import (
    ContextResult,
    ContextStatus,
    Present,
    Unavailable,
)


def context_result_chars(result: ContextResult) -> int:
    """Return model-visible character count without logging the content."""
    if not isinstance(result, Present):
        return 0
    if isinstance(result.value.content, str):
        return len(result.value.content)
    return len(json.dumps(result.value.content, ensure_ascii=False, separators=(",", ":")))


def context_result_status(result: ContextResult) -> ContextStatus:
    if isinstance(result, Present):
        return "present"
    if isinstance(result, Unavailable):
        return "unavailable"
    return "absent"
