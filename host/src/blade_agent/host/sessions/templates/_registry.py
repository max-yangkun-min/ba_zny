"""Template registry and compatibility helpers."""

from __future__ import annotations

from ._types import TemplateId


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
