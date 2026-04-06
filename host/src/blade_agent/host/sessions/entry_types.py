"""Supported session entry types."""

from __future__ import annotations

from typing import Literal, TypeAlias, TypeGuard

SkillEditorEntryType: TypeAlias = Literal[
    "skill_editor:import_deliverables",
    "skill_editor:import_document",
    "skill_editor:extract_from_history",
    "skill_editor:create_from_scratch",
]

SKILL_EDITOR_ENTRY_TYPES = frozenset(
    {
        "skill_editor:import_deliverables",
        "skill_editor:import_document",
        "skill_editor:extract_from_history",
        "skill_editor:create_from_scratch",
    }
)


def is_skill_editor_entry_type(entry_type: str | None) -> TypeGuard[SkillEditorEntryType]:
    return entry_type in SKILL_EDITOR_ENTRY_TYPES
