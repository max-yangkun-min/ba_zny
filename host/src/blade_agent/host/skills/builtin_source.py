"""定位随 core 发布的内置 skill 条目。

内置 skill 存放在 ``core/builtin_skills/builtin/<name>/``，每个目录含一个
``SKILL.md``。这里返回**条目级**目录列表（即 ``builtin/`` 下的每个 skill），
供建容器时铺设到沙盒全局 ``~/.agents/skills`` 用——去掉 ``builtin/`` 中间层。

按配置门控：SKILL.md frontmatter 可声明 ``blade_requires_config: <EngineConfig
字段名>``，对应布尔配置为假时该 skill 不发布——不铺进沙盒，也就不会出现在
``<available_skills>`` / ``blade skill search`` 里被推荐（例如 ``browser`` skill
依赖 ``sandbox_browser_mirror_enabled``，开关关闭时 ``chrome`` CLI 根本不存在）。
"""

from __future__ import annotations

import logging
import re
from pathlib import Path

logger = logging.getLogger(__name__)

_SKILL_PARENT_PARTS = ("core", "builtin_skills", "builtin")
_FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
_REQUIRES_CONFIG_KEY = "blade_requires_config"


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


def _required_config_flag(skill_md: Path) -> str | None:
    """读取 SKILL.md frontmatter 中的 ``blade_requires_config`` 声明。"""
    try:
        content = skill_md.read_text(encoding="utf-8")
    except OSError:
        return None
    fm_match = _FRONTMATTER_RE.match(content)
    if not fm_match:
        return None
    from .frontmatter import parse_frontmatter

    flag = parse_frontmatter(fm_match.group(1)).get(_REQUIRES_CONFIG_KEY)
    if isinstance(flag, str) and flag.strip():
        return flag.strip()
    return None


def _config_flag_enabled(flag_name: str) -> bool:
    """按当前运行时配置（env/.env，与 EngineConfig 同源）解析布尔开关。

    未知字段或配置解析失败一律按关闭处理（fail closed）——宁可少发布一个
    skill，也不能把依赖未开启功能的 skill 推荐给 agent。
    """
    try:
        from ..llm.config import EngineConfig

        config = EngineConfig()
    except Exception:
        logger.warning("解析 EngineConfig 失败，门控 skill 按关闭处理（flag=%s）",
                       flag_name, exc_info=True)
        return False
    if not hasattr(config, flag_name):
        logger.warning("SKILL.md 声明了未知配置开关 blade_requires_config=%s，按关闭处理",
                       flag_name)
        return False
    return bool(getattr(config, flag_name))


def iter_builtin_skill_dirs() -> list[Path]:
    """返回每个内置 skill 的目录（含 ``SKILL.md``），按名排序。

    过滤隐藏目录与 ``_common``，跳过没有 ``SKILL.md`` 的目录，并剔除
    ``blade_requires_config`` 声明的配置开关未开启的 skill。
    """
    root = builtin_skills_root()
    if root is None:
        return []
    skills: list[Path] = []
    flag_cache: dict[str, bool] = {}
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if not entry.is_dir():
            continue
        if entry.name.startswith(".") or entry.name == "_common":
            continue
        skill_md = entry / "SKILL.md"
        if not skill_md.is_file():
            continue
        flag = _required_config_flag(skill_md)
        if flag is not None:
            enabled = flag_cache.get(flag)
            if enabled is None:
                enabled = _config_flag_enabled(flag)
                flag_cache[flag] = enabled
            if not enabled:
                logger.debug("内置 skill %s 需要配置 %s 开启，本次不发布",
                             entry.name, flag)
                continue
        skills.append(entry)
    return skills
