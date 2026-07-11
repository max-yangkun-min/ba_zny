"""Template registry and compatibility helpers."""

from __future__ import annotations

from ._types import SessionTemplate, TemplateId
from .ship_attack import SHIP_ATTACK_TEMPLATE

_REGISTERED_TEMPLATES: tuple[SessionTemplate, ...] = (SHIP_ATTACK_TEMPLATE,)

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
    return TemplateId(text)


def normalize_template_prefix(prefix: str | None) -> str | None:
    if prefix in (None, ""):
        return None
    text = str(prefix).strip()
    if not text:
        return None
    return text
