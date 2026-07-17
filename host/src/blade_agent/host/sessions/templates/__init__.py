"""Session templates for host-managed conversations."""

from ._registry import (
    TEMPLATES,
    coerce_template_id,
    normalize_template_prefix,
)
from ._types import SessionTemplate, TemplateId

__all__ = [
    "SessionTemplate",
    "TEMPLATES",
    "TemplateId",
    "coerce_template_id",
    "normalize_template_prefix",
]
