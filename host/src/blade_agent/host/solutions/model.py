"""Data model for Blade Agent solutions."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import jinja2

from .ref import SolutionRef

MAX_PREFILL_SKILLS = 16


@dataclass(frozen=True, slots=True)
class BizRole:
    id: str
    name: str
    setup_dir: Path
    version: str = ""
    description: str = ""
    layout_type: str | None = None
    initial_mode: str | None = None
    initial_message: str | None = None
    preview: dict[str, str] | None = None
    local_skills: tuple[str, ...] = ()
    imported_skills: tuple[str, ...] = ()
    prefill_skills: tuple[str, ...] = ()
    private_skills_enabled: bool = True
    compiled_template: jinja2.Template | None = None


@dataclass(frozen=True, slots=True)
class BizRoleManifest:
    id: str
    name: str
    version: str = ""
    description: str = ""
    layout_type: str | None = None
    initial_mode: str | None = None
    initial_message: str | None = None
    preview: dict[str, str] | None = None
    local_skills: tuple[str, ...] = ()
    imported_skills: tuple[str, ...] = ()
    prefill_skills: tuple[str, ...] = ()
    private_skills_enabled: bool = True


@dataclass(frozen=True, slots=True)
class Solution:
    manifest_id: str
    name: str
    version: str
    layout_type: str
    source_dir: Path
    compiled_template: jinja2.Template
    description: str = ""
    initial_mode: str | None = None
    initial_message: str | None = None
    preview: dict[str, str] | None = None
    imported_skills: tuple[str, ...] = ()
    skill_tools_enabled: bool = True
    discoverable: bool = True
    roles: tuple[BizRole, ...] = ()
    data: dict[str, Any] | None = None
    ui_config: dict[str, Any] | None = None
    # 正式 Solution 为 builtin/hub ref；编辑器草稿和历史快照可为 None。
    ref: SolutionRef | None = None

    @property
    def id(self) -> str:
        """Canonical Solution ID; Hub Solutions use the full ``org/name``."""
        return self.manifest_id

    @property
    def package_name(self) -> str:
        """Local package directory name, never a domain identity."""
        return self.ref.name if self.ref is not None else self.manifest_id

    def role(self, biz_role_id: str | None) -> BizRole:
        resolved_id = biz_role_id or "default"
        if not self.roles and resolved_id == "default":
            return BizRole(
                id="default",
                name="默认角色",
                version=self.version,
                setup_dir=self.source_dir,
                layout_type=self.layout_type,
                initial_mode=self.initial_mode,
                initial_message=self.initial_message,
                preview=self.preview,
                local_skills=(),
                imported_skills=self.imported_skills,
                prefill_skills=(),
                compiled_template=self.compiled_template,
            )
        for role in self.roles:
            if role.id == resolved_id:
                return role
        raise KeyError(resolved_id)

    def effective_layout_type(self, biz_role_id: str | None) -> str:
        role = self.role(biz_role_id)
        return role.layout_type or self.layout_type or "default"

    def effective_initial_mode(self, biz_role_id: str | None) -> str | None:
        role = self.role(biz_role_id)
        return role.initial_mode or self.initial_mode

    def effective_initial_message(self, biz_role_id: str | None) -> str | None:
        role = self.role(biz_role_id)
        return role.initial_message if role.initial_message is not None else self.initial_message

    def effective_preview(self, biz_role_id: str | None) -> dict[str, str] | None:
        role = self.role(biz_role_id)
        return role.preview if role.preview is not None else self.preview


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
    preview: dict[str, str] | None = None
    imported_skills: tuple[str, ...] = ()
    skill_tools_enabled: bool = True
    discoverable: bool = True
    roles: tuple[BizRoleManifest, ...] = ()
    data: dict[str, Any] | None = None
    ui_config: dict[str, Any] | None = None
