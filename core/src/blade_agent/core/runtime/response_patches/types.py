"""Types for LLM response compatibility patches."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class ResponsePatchContext:
    model: str | None = None


ResponsePatch = Callable[[dict[str, Any], ResponsePatchContext], dict[str, Any]]
