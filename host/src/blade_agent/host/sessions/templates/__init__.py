"""Session templates for host-managed conversations."""

from ._registry import (
    LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID,
    TEMPLATES,
    coerce_template_id,
    legacy_entry_type_from_template_id,
    template_prefix_from_legacy,
)
from ._types import SessionTemplate, TemplateId
from .default import DEFAULT_TEMPLATE

__all__ = [
    "DEFAULT_TEMPLATE",
    "LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID",
    "SessionTemplate",
    "TEMPLATES",
    "TemplateId",
    "coerce_template_id",
    "legacy_entry_type_from_template_id",
    "template_prefix_from_legacy",
]
