"""Execution runtime implementations."""

from __future__ import annotations

from typing import Any

__all__ = [
    "BgTaskRegistry",
    "LocalExecutionRuntime",
    "SessionExecutionRuntime",
]


def __getattr__(name: str) -> Any:
    if name == "BgTaskRegistry":
        from .bg_registry import BgTaskRegistry

        return BgTaskRegistry
    if name == "LocalExecutionRuntime":
        from .local import LocalExecutionRuntime

        return LocalExecutionRuntime
    if name == "SessionExecutionRuntime":
        from .session_runtime import SessionExecutionRuntime

        return SessionExecutionRuntime
    raise AttributeError(name)
