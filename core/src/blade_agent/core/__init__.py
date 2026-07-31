"""Core shared protocols, runtime helpers, and legacy-safe exports."""

from ._native_compat import configure_pydantic_for_native_functions

configure_pydantic_for_native_functions()

from .events import Event, EventHandler  # noqa: E402

__all__ = [
    "Event",
    "EventHandler",
]
