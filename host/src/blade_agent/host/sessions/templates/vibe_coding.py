"""Vibe coding session template."""

from __future__ import annotations

from ..modes import ModeId
from ._types import SessionTemplate, TemplateId

VIBE_CODING_TEMPLATE = SessionTemplate(
    id=TemplateId.VIBE_CODING,
    title="Vibe Coding",
    default_mode=ModeId.EXECUTING,
)
