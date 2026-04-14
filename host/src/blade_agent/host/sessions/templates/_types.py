"""Data structures for host session templates."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Callable

from ..modes import ModeId


class TemplateId(StrEnum):
    DEFAULT = "default"
    SKILL_EDITOR = "skill_editor"
    SKILL_EDITOR_IMPORT_DELIVERABLES = "skill_editor_import_deliverables"
    SKILL_EDITOR_IMPORT_DOCUMENT = "skill_editor_import_document"
    SKILL_EDITOR_EXTRACT_HISTORY = "skill_editor_extract_history"
    SKILL_EDITOR_CREATE_SCRATCH = "skill_editor_create_scratch"
    VIBE_CODING = "vibe_coding"


@dataclass(frozen=True, slots=True)
class SessionTemplate:
    id: TemplateId
    title: str
    default_mode: ModeId = ModeId.EXECUTING
    skill_ids: tuple[str, ...] = ()
    extra_tools: frozenset[str] = frozenset()
    prompt: str = ""
    init_session: Callable[[Path], None] | None = None
