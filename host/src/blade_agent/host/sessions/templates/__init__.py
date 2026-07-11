"""Session templates for host-managed conversations."""

from ._registry import (
    TEMPLATES,
    coerce_template_id,
    normalize_template_prefix,
)
from ._types import SessionTemplate, TemplateId
from .default import DEFAULT_TEMPLATE

__all__ = [
    "DEFAULT_TEMPLATE",
    "SessionTemplate",
    "TEMPLATES",
    "TemplateId",
    "coerce_template_id",
    "normalize_template_prefix",
]
