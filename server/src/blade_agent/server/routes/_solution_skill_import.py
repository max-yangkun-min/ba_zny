"""Solution skill import helpers — BladeHub skill normalization.

Extracted from ``solution_name.py`` to stay under the 1500-line limit.
"""

from __future__ import annotations

import logging
import shutil
from pathlib import Path
from typing import Any

from packaging.version import Version


log = logging.getLogger(__name__)


def _register_bladehub_skill(
    skill_dir: Path,
    resolved_meta: Any,
) -> dict[str, Any]:
    """把 BladeHub skill 转成 Solution 格式。

    BladeHub 有 versions/X.Y.Z/ 嵌套层，Solution 不需要这一层。
    只需要把 versions/<latest>/ 里的东西（tools.py、references/、data/、scripts/ 等）
    提到 skill 根目录，删掉 versions/、metadata.json、__pycache__。
    """
    report: dict[str, Any] = {
        "normalizations": [],
        "warnings": [],
    }

    if not skill_dir.is_dir():
        report["warnings"].append(f"目录不存在: {skill_dir}")
        return report

    # 找到 versions/ 里最新的版本目录，把里面的内容提上来
    versions_dir = skill_dir / "versions"
    if versions_dir.is_dir():
        version_dirs = sorted(
            [d for d in versions_dir.iterdir() if d.is_dir()],
            key=lambda d: Version(d.name),
            reverse=True,
        )
        if version_dirs:
            latest = version_dirs[0]
            for item in latest.iterdir():
                dst = skill_dir / item.name
                if not dst.exists():
                    shutil.move(str(item), str(dst))
                    report["normalizations"].append(
                        f"提起 versions/{latest.name}/{item.name} → {item.name}"
                    )
            # 删 versions/ 整层
            shutil.rmtree(versions_dir)
            report["normalizations"].append("删除 versions/ 目录")

    # 删 metadata.json（Solution 不需要）
    meta_file = skill_dir / "metadata.json"
    if meta_file.is_file():
        meta_file.unlink()
        report["normalizations"].append("删除 metadata.json")

    # 删 __pycache__/
    pycache = skill_dir / "__pycache__"
    if pycache.is_dir():
        shutil.rmtree(pycache)
        report["normalizations"].append("删除 __pycache__/")

    # 如果提起后 SKILL.md 有两份（根目录 + versions 里的），根目录的优先保留
    #（versions 里的 SKILL.md 被提到根目录时不会覆盖根目录已有的）

    return report


_normalize_imported_skill = _register_bladehub_skill
