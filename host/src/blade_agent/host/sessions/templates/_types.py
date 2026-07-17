"""Data structures for host session templates."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Callable

from ..modes import ModeId


class TemplateId(StrEnum):
    # 仅作为旧 API / 数据库值的兼容别名；运行时会归一为 general_chat Solution。
    DEFAULT = "default"
    SKILL_EDITOR = "skill_editor"
    # ship-attack v2：用户手动新建的 ship-attack 会话在此模板下，
    # "首次触发 skill 自动绑定"的逻辑仅对此模板生效（见 engine._maybe_bind_first_skill）。
    SHIP_ATTACK = "ship_attack"


@dataclass(frozen=True, slots=True)
class SessionTemplate:
    id: TemplateId
    title: str
    default_mode: ModeId = ModeId.EXECUTING
    skill_ids: tuple[str, ...] = ()
    prompt: str = ""
    init_session: Callable[[Path], None] | None = None
