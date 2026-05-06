"""Data model for Blade Agent solutions."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import jinja2


@dataclass(frozen=True, slots=True)
class Solution:
    id: str
    name: str
    version: str
    layout_type: str
    source_dir: Path
    compiled_template: jinja2.Template
    description: str = ""
    initial_mode: str | None = None
    initial_message: str | None = None
    imported_skills: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class SolutionManifest:
    id: str
    name: str
    version: str
    layout_type: str
    description: str = ""
    initial_mode: str | None = None
    initial_message: str | None = None
    imported_skills: tuple[str, ...] = ()
