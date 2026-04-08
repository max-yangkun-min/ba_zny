"""Shared helpers for tool-host providers."""

from __future__ import annotations

from contextlib import nullcontext
from typing import Any


def activation_scope(runtime_like: Any, session_id: str):
    """Return a context manager that activates the target session when supported."""
    activate = getattr(runtime_like, "activate_session", None)
    if callable(activate):
        return activate(session_id)
    return nullcontext()
