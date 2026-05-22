"""Data model for Blade Agent solutions."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import jinja2


@dataclass(frozen=True, slots=True)
class BizRole:
    id: str
    name: str
    setup_dir: Path
    description: str = ""
    compiled_template: jinja2.Template | None = None


@dataclass(frozen=True, slots=True)
class BizRoleManifest:
    id: str
    name: str
    description: str = ""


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
    skill_tools_enabled: bool = True
    roles: tuple[BizRole, ...] = ()
    data: dict[str, Any] | None = None

    def role(self, biz_role_id: str | None) -> BizRole:
        resolved_id = biz_role_id or "default"
        if not self.roles and resolved_id == "default":
            return BizRole(
                id="default",
                name="默认角色",
                setup_dir=self.source_dir,
                compiled_template=self.compiled_template,
            )
        for role in self.roles:
            if role.id == resolved_id:
                return role
        raise KeyError(resolved_id)


@dataclass(frozen=True, slots=True)
class SolutionManifest:
    id: str
    name: str
    version: str
    layout_type: str
    manifest_version: int = 1
    description: str = ""
    initial_mode: str | None = None
    initial_message: str | None = None
    imported_skills: tuple[str, ...] = ()
    skill_tools_enabled: bool = True
    roles: tuple[BizRoleManifest, ...] = ()
    data: dict[str, Any] | None = None
