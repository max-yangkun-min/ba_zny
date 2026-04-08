"""Session templates for host-managed conversations."""

from ._registry import (
    LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID,
    TEMPLATES,
    TEMPLATE_ID_TO_LEGACY_ENTRY_TYPE,
    coerce_template_id,
    legacy_entry_type_from_template_id,
    template_prefix_from_legacy,
)
from ._types import SessionTemplate, TemplateId
from .default import DEFAULT_TEMPLATE
from .skill_editor import (
    SKILL_EDITOR_CREATE_SCRATCH_PROMPT,
    SKILL_EDITOR_CREATE_SCRATCH_TEMPLATE,
    SKILL_EDITOR_EXTRACT_HISTORY_PROMPT,
    SKILL_EDITOR_EXTRACT_HISTORY_TEMPLATE,
    SKILL_EDITOR_IMPORT_DELIVERABLES_PROMPT,
    SKILL_EDITOR_IMPORT_DELIVERABLES_TEMPLATE,
    SKILL_EDITOR_IMPORT_DOCUMENT_PROMPT,
    SKILL_EDITOR_IMPORT_DOCUMENT_TEMPLATE,
    SKILL_EDITOR_TEMPLATES,
    init_skill_editor_workspace,
)

__all__ = [
    "DEFAULT_TEMPLATE",
    "LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID",
    "SKILL_EDITOR_CREATE_SCRATCH_PROMPT",
    "SKILL_EDITOR_CREATE_SCRATCH_TEMPLATE",
    "SKILL_EDITOR_EXTRACT_HISTORY_PROMPT",
    "SKILL_EDITOR_EXTRACT_HISTORY_TEMPLATE",
    "SKILL_EDITOR_IMPORT_DELIVERABLES_PROMPT",
    "SKILL_EDITOR_IMPORT_DELIVERABLES_TEMPLATE",
    "SKILL_EDITOR_IMPORT_DOCUMENT_PROMPT",
    "SKILL_EDITOR_IMPORT_DOCUMENT_TEMPLATE",
    "SKILL_EDITOR_TEMPLATES",
    "SessionTemplate",
    "TEMPLATES",
    "TEMPLATE_ID_TO_LEGACY_ENTRY_TYPE",
    "TemplateId",
    "coerce_template_id",
    "init_skill_editor_workspace",
    "legacy_entry_type_from_template_id",
    "template_prefix_from_legacy",
]
