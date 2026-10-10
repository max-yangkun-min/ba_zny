"""Locate immutable builtin Skills shipped from the repository root."""

from __future__ import annotations

import re
from pathlib import Path

from .frontmatter import extract_skill_attrs_from_content, parse_frontmatter
from .registry import SkillMeta

_SKILL_PARENT_PARTS = ("builtin", "skills")
_FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
_REQUIRES_CONFIG_KEY = "blade_requires_config"
GLOBAL_SKILLS_DIR = "/root/.agents/skills"


def builtin_skills_root() -> Path | None:
    """Walk upward to find the repository-level ``builtin/skills`` directory."""
    current = Path(__file__).resolve().parent
    while current != current.parent:
        candidate = current.joinpath(*_SKILL_PARENT_PARTS)
        if candidate.is_dir():
            return candidate
        current = current.parent
    return None


def iter_builtin_skill_dirs(config: object | None = None) -> list[Path]:
    """返回每个内置 skill 的目录（含 ``SKILL.md``），按名排序。

    过滤隐藏目录与 ``_common``，并跳过没有 ``SKILL.md`` 的目录。Skill 可用
    ``blade_requires_config`` 声明依赖的运行时开关；没有配置对象或开关关闭时
    不对模型暴露该 Skill。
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
        skill_md = entry / "SKILL.md"
        if not skill_md.is_file():
            continue
        match = _FRONTMATTER_RE.match(skill_md.read_text(encoding="utf-8"))
        attrs = parse_frontmatter(match.group(1)) if match else {}
        required = attrs.get(_REQUIRES_CONFIG_KEY)
        if isinstance(required, str) and not bool(getattr(config, required, False)):
            continue
        skills.append(entry)
    return skills


def builtin_skill_metas(config: object | None = None) -> list[SkillMeta]:
    """Build the immutable global catalog without starting or reading a sandbox."""
    return [_builtin_meta(path) for path in iter_builtin_skill_dirs(config)]


def builtin_skill_content(meta: SkillMeta) -> str:
    """Read a builtin from its host source without touching a sandbox."""
    if meta.source_dir is not None:
        return (meta.source_dir / "SKILL.md").read_text(encoding="utf-8")
    return ""


def _builtin_meta(skill_dir: Path) -> SkillMeta:
    content = (skill_dir / "SKILL.md").read_text(encoding="utf-8")
    name, description, sandbox_type, agent, stages, parallel_modes = (
        extract_skill_attrs_from_content(content, fallback_name=skill_dir.name)
    )
    return SkillMeta(
        skill_id=(name or skill_dir.name).strip(),
        display_name=name or skill_dir.name,
        dir_name=skill_dir.name,
        description=description,
        md_path=f"{GLOBAL_SKILLS_DIR}/{skill_dir.name}/SKILL.md",
        source_kind="container",
        sandbox_type=sandbox_type or "default",
        agent=agent,
        stages=stages,
        parallel_modes=parallel_modes,
        source_dir=skill_dir,
        has_flow=(skill_dir / "flows" / "main.yaml").is_file(),
    )
