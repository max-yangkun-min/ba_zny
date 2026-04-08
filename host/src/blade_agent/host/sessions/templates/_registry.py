"""Template registry and compatibility helpers."""

from __future__ import annotations

from ._types import SessionTemplate, TemplateId
from .default import DEFAULT_TEMPLATE
from .skill_editor import SKILL_EDITOR_TEMPLATES

LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID: dict[str, TemplateId] = {
    "chat:default": TemplateId.DEFAULT,
    "skill_editor:import_deliverables": TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES,
    "skill_editor:import_document": TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT,
    "skill_editor:extract_from_history": TemplateId.SKILL_EDITOR_EXTRACT_HISTORY,
    "skill_editor:create_from_scratch": TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
}

TEMPLATE_ID_TO_LEGACY_ENTRY_TYPE: dict[TemplateId, str] = {
    TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES: "skill_editor:import_deliverables",
    TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT: "skill_editor:import_document",
    TemplateId.SKILL_EDITOR_EXTRACT_HISTORY: "skill_editor:extract_from_history",
    TemplateId.SKILL_EDITOR_CREATE_SCRATCH: "skill_editor:create_from_scratch",
}

_REGISTERED_TEMPLATES: tuple[SessionTemplate, ...] = (
    DEFAULT_TEMPLATE,
    *SKILL_EDITOR_TEMPLATES,
)

TEMPLATES: dict[TemplateId, SessionTemplate] = {
    template.id: template for template in _REGISTERED_TEMPLATES
}


def coerce_template_id(value: TemplateId | str | None) -> TemplateId:
    if value in (None, ""):
        return TemplateId.DEFAULT
    if isinstance(value, TemplateId):
        return value
    text = str(value).strip()
    if not text:
        return TemplateId.DEFAULT
    mapped = LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID.get(text)
    if mapped is not None:
        return mapped
    return TemplateId(text)


def template_prefix_from_legacy(prefix: str | None) -> str | None:
    if prefix in (None, ""):
        return None
    text = str(prefix).strip()
    if not text:
        return None
    if text == "skill_editor:":
        return "skill_editor_"
    mapped = LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID.get(text)
    if mapped is not None:
        return mapped.value
    return text


def legacy_entry_type_from_template_id(value: TemplateId | str | None) -> str | None:
    if value in (None, "", TemplateId.DEFAULT):
        return None
    try:
        template_id = coerce_template_id(value)
    except ValueError:
        text = str(value).strip()
        return text or None
    return TEMPLATE_ID_TO_LEGACY_ENTRY_TYPE.get(template_id)
