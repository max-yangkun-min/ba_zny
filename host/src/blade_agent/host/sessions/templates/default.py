"""Default session template."""

from __future__ import annotations

from ..modes import ModeId
from ._types import SessionTemplate, TemplateId

DEFAULT_TEMPLATE = SessionTemplate(
    id=TemplateId.DEFAULT,
    title="默认对话",
    default_mode=ModeId.EXECUTING,
)
