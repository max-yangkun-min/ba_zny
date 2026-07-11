"""从沙盒容器读取全局 skill（``~/.agents/skills``）。

全局 skill（建容器时铺设的内置 + 运行时 ``npx skills add -g`` 装的）驻留在
容器卷里，宿主文件系统不可见，必须经 Docker API（``exec``）读取。每次现读，
天然反映安装/删除，无缓存失效问题。

调用方传入一个 ``async exec(cmd: str) -> (exit_code, stdout)`` 回调（由沙盒
provider 提供），本模块不直接依赖 docker。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Awaitable, Callable

from .frontmatter import extract_skill_attrs_from_content
from .registry import SkillMeta

logger = logging.getLogger(__name__)

GLOBAL_SKILLS_DIR = "/root/.agents/skills"

ExecFn = Callable[[str], Awaitable[tuple[int, str]]]

# 用 NUL 分隔每个 skill 的 "<name>\n<SKILL.md 内容>"，再用另一个 NUL 序列分隔
# 不同 skill，单次 exec 取回所有全局 skill，避免每个 skill 一次往返。
_LIST_AND_READ = (
    'd=/root/.agents/skills; [ -d "$d" ] || exit 0; '
    'for s in "$d"/*/; do '
    'f="$s/SKILL.md"; [ -f "$f" ] || continue; '
    'name=$(basename "$s"); '
    'printf "%s\\n" "$name"; cat "$f"; printf "\\0"; '
    'done'
)


async def list_global_skills(exec_fn: ExecFn) -> list[SkillMeta]:
    """列举并读取容器 ``~/.agents/skills`` 下的全部全局 skill。

    返回 ``source_kind="container"`` 的 SkillMeta，``md_path`` 为容器内路径。
    容器不可达或目录不存在时返回空列表（记录 debug，不抛）。
    """
    try:
        exit_code, output = await exec_fn(_LIST_AND_READ)
    except Exception:
        logger.warning("读取容器全局 skill 失败", exc_info=True)
        return []
    if exit_code not in (0, None) or not output:
        return []

    metas: list[SkillMeta] = []
    for chunk in output.split("\0"):
        if not chunk.strip():
            continue
        name, _, md = chunk.partition("\n")
        name = name.strip()
        if not name or not md.strip():
            continue
        metas.append(_meta_from_md(name, md))
    return metas


def list_global_skills_from_directory(skills_root: Path) -> list[SkillMeta]:
    """从容器 ``/root`` 的宿主 bind source 读取同一份 global skills。"""
    if not skills_root.is_dir():
        return []
    metas: list[SkillMeta] = []
    for skill_dir in sorted(skills_root.iterdir(), key=lambda item: item.name):
        if not skill_dir.is_dir():
            continue
        skill_md = skill_dir / "SKILL.md"
        try:
            content = skill_md.read_text(encoding="utf-8")
        except OSError:
            continue
        if content.strip():
            metas.append(_meta_from_md(skill_dir.name, content))
    return metas


def _meta_from_md(name: str, md: str) -> SkillMeta:
    parsed_name, description, sandbox_type, agent, stages, parallel_modes = (
        extract_skill_attrs_from_content(md, fallback_name=name)
    )
    skill_id = (parsed_name or name).strip() or name
    return SkillMeta(
        skill_id=skill_id,
        display_name=parsed_name or name,
        dir_name=name,
        description=description,
        md_path=f"{GLOBAL_SKILLS_DIR}/{name}/SKILL.md",
        source_kind="container",
        sandbox_type=sandbox_type or "default",
        agent=agent,
        stages=stages,
        parallel_modes=parallel_modes,
        local=True,
    )
