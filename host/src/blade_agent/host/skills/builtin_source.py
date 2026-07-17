"""Locate immutable builtin Skills shipped from the repository root."""

from __future__ import annotations

import re
import subprocess
import threading
import uuid
from pathlib import Path

from .frontmatter import extract_skill_attrs_from_content, parse_frontmatter
from .registry import SkillMeta

_SKILL_PARENT_PARTS = ("builtin-skills",)
_FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
_REQUIRES_CONFIG_KEY = "blade_requires_config"
GLOBAL_SKILLS_DIR = "/root/.agents/skills"
_blade_cli_generation_lock = threading.Lock()
_generated_blade_cli_key: tuple[str, int, int] | None = None


def builtin_skills_root() -> Path | None:
    """Walk upward to find the repository-level ``builtin-skills`` directory."""
    current = Path(__file__).resolve().parent
    while current != current.parent:
        candidate = current.joinpath(*_SKILL_PARENT_PARTS)
        if candidate.is_dir():
            return candidate
        current = current.parent
    return None


def generate_blade_cli_skill(blade_cli: Path | None) -> Path:
    """Generate the current CLI manual into the normal builtin Skill tree."""
    global _generated_blade_cli_key

    root = builtin_skills_root()
    if root is None:
        raise RuntimeError("builtin-skills directory not found")
    if blade_cli is None or not blade_cli.is_file():
        raise RuntimeError("Blade CLI binary not found")
    binary = blade_cli.resolve()
    stat = binary.stat()
    key = (str(binary), stat.st_mtime_ns, stat.st_size)
    target_dir = root / "blade-cli"
    target = target_dir / "SKILL.md"

    with _blade_cli_generation_lock:
        if _generated_blade_cli_key == key and target.is_file():
            return target
        result = subprocess.run(
            [str(binary), "docs", "gen-skill"],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if not result.stdout.strip():
            raise RuntimeError("Blade CLI generated an empty Skill")
        target_dir.mkdir(parents=True, exist_ok=True)
        temporary = target_dir / f".SKILL.md.{uuid.uuid4().hex}.tmp"
        try:
            temporary.write_text(result.stdout, encoding="utf-8")
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
        _generated_blade_cli_key = key
        return target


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
    )
