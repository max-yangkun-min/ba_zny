"""Small helpers for prompt assembly diagnostics."""

from __future__ import annotations

import json
from dataclasses import asdict

from blade_agent.host.prompting.types import (
    ContextResult,
    ContextStatus,
    AssemblyTrace,
    Present,
    Unavailable,
)
from blade_agent.host.prompting.context_projector import ContextProjection


def assembly_trace_as_dict(trace: AssemblyTrace) -> dict[str, object]:
    """Serialize the content-free assembly trace for payload diagnostics."""
    return {
        "system_sections": [asdict(item) for item in trace.system_sections],
        "contexts": [asdict(item) for item in trace.contexts],
    }


def context_projection_trace_as_dict(
    projection: ContextProjection,
) -> dict[str, object]:
    """Serialize projection decisions after persisted entry IDs are known."""
    return {
        "contexts": [
            {
                key: value
                for key, value in asdict(item).items()
                if key != "message"
            }
            for item in projection.projected
        ],
        "errors": [asdict(item) for item in projection.errors],
    }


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
