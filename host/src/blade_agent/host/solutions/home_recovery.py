"""Recover only runtime skills misplaced under the local development HOME."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

from .manifest import SolutionLoadError
from .model import Solution
from .skill_snapshot import validate_session_solution_skills


class HomeSkillRecoveryError(SolutionLoadError):
    """Runtime copies need recovery; the frozen Solution package is separate."""


def check_home_skill_root(target: Path) -> None:
    if target.is_symlink():
        raise HomeSkillRecoveryError(f"目标运行目录为符号链接，请检查：{target}")


def recover_home_skills(
    *, source: Path, target: Path, solution: Solution | None, role: str | None
) -> bool:
    """Caller holds the authoritative target's cross-process mutation lock.

    Keep the source as backup. Publish one validated tree by rename; readers
    never see a half copy. A complete authoritative tree always wins.
    """
    check_home_skill_root(target)
    if target.exists() and any(target.iterdir()):
        if solution is not None:
            try:
                validate_session_solution_skills(
                    target_root=target, solution=solution, biz_role_id=role
                )
            except SolutionLoadError as exc:
                raise HomeSkillRecoveryError(
                    f"会话运行技能副本不完整且存在内容冲突，请保留并检查双方目录：{target}；{source}"
                ) from exc
        # Without declarations we cannot infer missing files. Existing
        # authoritative content wins; never merge an older copy into it.
        return False
    if source == target or not source.is_dir() or not any(source.iterdir()):
        if solution is not None:
            try:
                validate_session_solution_skills(
                    target_root=target, solution=solution, biz_role_id=role
                )
            except SolutionLoadError as exc:
                raise HomeSkillRecoveryError(
                    f"会话运行技能副本缺失：{target}；没有可恢复的本地副本：{source}"
                ) from exc
        return False
    if solution is not None:
        try:
            validate_session_solution_skills(
                target_root=source, solution=solution, biz_role_id=role
            )
        except SolutionLoadError as exc:
            raise HomeSkillRecoveryError(
                f"本地运行副本也不完整，未修改双方目录：{source}；{target}。{exc}"
            ) from exc
    if source.is_symlink() or any(path.is_symlink() for path in source.rglob("*")):
        raise HomeSkillRecoveryError(f"本地运行副本含符号链接，需人工确认恢复：{source}")
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".home-skills-", dir=target.parent))
    tree = staging / "skills"
    backup = staging / "previous"
    try:
        shutil.copytree(source, tree)
        if solution is not None:
            validate_session_solution_skills(
                target_root=tree, solution=solution, biz_role_id=role
            )
        # Recheck after copying, even though all current writers use our lock.
        if target.exists():
            if any(target.iterdir()):
                raise HomeSkillRecoveryError(f"恢复期间目标已有内容，已保留双方：{target}；{source}")
            target.rename(backup)
        try:
            tree.rename(target)
        except BaseException:
            if backup.exists():
                backup.rename(target)
            raise
    finally:
        shutil.rmtree(staging)
    return True
