"""Resolve legacy SessionTemplate identifiers to top-level session packages."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Literal

from blade_agent.host.sessions.templates import TEMPLATES, TemplateId, coerce_template_id

logger = logging.getLogger(__name__)

LEGACY_TEMPLATE_TO_SOLUTION: dict[str, str] = {
    "skill_editor": "skill_editor",
}


class CorruptedSessionError(ValueError):
    """Raised when persisted session top-level identifiers are inconsistent."""


@dataclass(frozen=True, slots=True)
class ResolvedTopLevel:
    kind: Literal["solution", "template"]
    id: str


def resolve_for_db(*, solution_id: str | None, template_id: str | None) -> ResolvedTopLevel:
    solution_id = _clean(solution_id)
    template_id = _clean(template_id)
    if template_id is not None:
        try:
            template_id = coerce_template_id(template_id).value
        except ValueError:
            logger.warning("unknown template_id=%s, falling back to default chat", template_id)
            return ResolvedTopLevel("template", TemplateId.DEFAULT.value)
    if solution_id and template_id:
        raise CorruptedSessionError(
            f"session has both solution_id={solution_id!r} and template_id={template_id!r}"
        )
    if solution_id:
        if solution_id == TemplateId.DEFAULT.value:
            return ResolvedTopLevel("template", TemplateId.DEFAULT.value)
        return ResolvedTopLevel("solution", solution_id)
    if template_id:
        mapped = LEGACY_TEMPLATE_TO_SOLUTION.get(template_id)
        if mapped is not None:
            return ResolvedTopLevel("solution", mapped)
        if _template_exists(template_id):
            return ResolvedTopLevel("template", template_id)
        logger.warning("unknown template_id=%s, falling back to default chat", template_id)
        return ResolvedTopLevel("template", TemplateId.DEFAULT.value)
    return ResolvedTopLevel("template", TemplateId.DEFAULT.value)


def resolve_for_create(
    *,
    solution_id: str | None,
    template_id: str | None,
    solution_ids: set[str] | frozenset[str],
) -> ResolvedTopLevel:
    solution_id = _clean(solution_id)
    template_id = _clean(template_id)
    if template_id is not None:
        try:
            template_id = coerce_template_id(template_id).value
        except ValueError as exc:
            raise ValueError(f"unknown template_id: {template_id}") from exc
    if solution_id and template_id:
        raise ValueError("solution_id and template_id are mutually exclusive")
    if solution_id:
        if solution_id == TemplateId.DEFAULT.value:
            return ResolvedTopLevel("template", TemplateId.DEFAULT.value)
        if solution_id not in solution_ids:
            raise ValueError(f"unknown solution_id: {solution_id}")
        return ResolvedTopLevel("solution", solution_id)
    if template_id:
        mapped = LEGACY_TEMPLATE_TO_SOLUTION.get(template_id)
        if mapped is not None:
            if mapped not in solution_ids:
                raise ValueError(f"unknown solution_id: {mapped}")
            return ResolvedTopLevel("solution", mapped)
        if _template_exists(template_id):
            return ResolvedTopLevel("template", template_id)
        raise ValueError(f"unknown template_id: {template_id}")
    return ResolvedTopLevel("template", TemplateId.DEFAULT.value)


def _template_exists(template_id: str) -> bool:
    if template_id == TemplateId.DEFAULT.value:
        return True
    try:
        key = TemplateId(template_id)
    except ValueError:
        return False
    return key in TEMPLATES


def _clean(value: str | None) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None
