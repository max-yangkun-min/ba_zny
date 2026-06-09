"""定位随 core 发布的内置 skill 条目。

内置 skill 存放在 ``core/builtin_skills/builtin/<name>/``，每个目录含一个
``SKILL.md``。这里返回**条目级**目录列表（即 ``builtin/`` 下的每个 skill），
供建容器时铺设到沙盒全局 ``~/.agents/skills`` 用——去掉 ``builtin/`` 中间层。
"""

from __future__ import annotations

from pathlib import Path

_SKILL_PARENT_PARTS = ("core", "builtin_skills", "builtin")


def builtin_skills_root() -> Path | None:
    """向上遍历定位 ``core/builtin_skills/builtin`` 目录。

    兼容 dev 检出与容器化部署（``/app/core/builtin_skills/builtin``）。
    """
    current = Path(__file__).resolve().parent
    while current != current.parent:
        candidate = current.joinpath(*_SKILL_PARENT_PARTS)
        if candidate.is_dir():
            return candidate
        current = current.parent
    return None


def iter_builtin_skill_dirs() -> list[Path]:
    """返回每个内置 skill 的目录（含 ``SKILL.md``），按名排序。

    过滤隐藏目录与 ``_common``，并跳过没有 ``SKILL.md`` 的目录。
    """
    root = builtin_skills_root()
    if root is None:
        return []
    skills: list[Path] = []
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if not entry.is_dir():
            continue
        if entry.name.startswith(".") or entry.name == "_common":
            continue
        if not (entry / "SKILL.md").is_file():
            continue
        skills.append(entry)
    return skills
