"""Projection builders and UI-facing turn models."""

from .builder import ProjectionBuilder
from ._history_dispatch import visible_history_entries
from .types import (
    ContentBlock,
    MemoryRef,
    PatchEnvelope,
    PendingQuestionRef,
    ToolCallProjection,
    TurnKind,
    TurnProjection,
)

__all__ = [
    "ContentBlock",
    "MemoryRef",
    "PatchEnvelope",
    "PendingQuestionRef",
    "ProjectionBuilder",
    "ToolCallProjection",
    "TurnKind",
    "TurnProjection",
    "visible_history_entries",
]
