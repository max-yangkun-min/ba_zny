"""Session templates for host-managed conversations."""

from ._registry import (
    coerce_template_id,
    normalize_template_prefix,
)
from ._types import TemplateId

__all__ = [
    "TemplateId",
    "coerce_template_id",
    "normalize_template_prefix",
]
