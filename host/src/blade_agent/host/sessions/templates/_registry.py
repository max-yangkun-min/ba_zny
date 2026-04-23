"""Template registry and compatibility helpers."""

from __future__ import annotations

from ._types import SessionTemplate, TemplateId
from .default import DEFAULT_TEMPLATE
from .ship_attack import SHIP_ATTACK_TEMPLATE
from .skill_editor import SKILL_EDITOR_TEMPLATE
from .vibe_coding import VIBE_CODING_TEMPLATE

LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID: dict[str, TemplateId] = {
    "chat:default": TemplateId.DEFAULT,
    "skill_editor:import_deliverables": TemplateId.SKILL_EDITOR,
    "skill_editor:import_document": TemplateId.SKILL_EDITOR,
    "skill_editor:extract_from_history": TemplateId.SKILL_EDITOR,
    "skill_editor:create_from_scratch": TemplateId.SKILL_EDITOR,
}

TEMPLATE_ID_TO_LEGACY_ENTRY_TYPE: dict[TemplateId, str] = {
    TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES: "skill_editor:import_deliverables",
    TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT: "skill_editor:import_document",
    TemplateId.SKILL_EDITOR_EXTRACT_HISTORY: "skill_editor:extract_from_history",
    TemplateId.SKILL_EDITOR_CREATE_SCRATCH: "skill_editor:create_from_scratch",
}

_DEPRECATED_TO_CANONICAL: dict[str, TemplateId] = {
    TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES.value: TemplateId.SKILL_EDITOR,
    TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT.value: TemplateId.SKILL_EDITOR,
    TemplateId.SKILL_EDITOR_EXTRACT_HISTORY.value: TemplateId.SKILL_EDITOR,
    TemplateId.SKILL_EDITOR_CREATE_SCRATCH.value: TemplateId.SKILL_EDITOR,
}

_REGISTERED_TEMPLATES: tuple[SessionTemplate, ...] = (
    DEFAULT_TEMPLATE,
    SKILL_EDITOR_TEMPLATE,
    VIBE_CODING_TEMPLATE,
    SHIP_ATTACK_TEMPLATE,
)

TEMPLATES: dict[TemplateId, SessionTemplate] = {
    template.id: template for template in _REGISTERED_TEMPLATES
}


def coerce_template_id(value: TemplateId | str | None) -> TemplateId:
    if value in (None, ""):
        return TemplateId.DEFAULT
    if isinstance(value, TemplateId):
        return _DEPRECATED_TO_CANONICAL.get(value.value, value)
    text = str(value).strip()
    if not text:
        return TemplateId.DEFAULT
    mapped = LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID.get(text)
    if mapped is not None:
        return mapped
    canonical = _DEPRECATED_TO_CANONICAL.get(text)
    if canonical is not None:
        return canonical
    return TemplateId(text)


def template_prefix_from_legacy(prefix: str | None) -> str | None:
    if prefix in (None, ""):
        return None
    text = str(prefix).strip()
    if not text:
        return None
    if text in {"skill_editor:", "skill_editor_"}:
        return "skill_editor"
    mapped = LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID.get(text)
    if mapped is not None:
        return mapped.value
    canonical = _DEPRECATED_TO_CANONICAL.get(text)
    if canonical is not None:
        return canonical.value
    return text


def legacy_entry_type_from_template_id(value: TemplateId | str | None) -> str | None:
    if value in (None, "", TemplateId.DEFAULT):
        return None
    template_id: TemplateId | None = None
    if isinstance(value, TemplateId):
        template_id = value
    else:
        text = str(value).strip()
        if not text:
            return None
        if text in LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID:
            return text
        try:
            template_id = TemplateId(text)
        except ValueError:
            template_id = None
    if template_id is not None:
        legacy_entry_type = TEMPLATE_ID_TO_LEGACY_ENTRY_TYPE.get(template_id)
        if legacy_entry_type is not None:
            return legacy_entry_type
    try:
        canonical_template_id = coerce_template_id(value)
    except ValueError:
        text = str(value).strip()
        return text or None
    return TEMPLATE_ID_TO_LEGACY_ENTRY_TYPE.get(canonical_template_id)
