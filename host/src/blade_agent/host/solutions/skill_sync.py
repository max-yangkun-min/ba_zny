"""Copy solution-visible skills into a session skill snapshot."""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from blade_agent.host.skills.registry import canonical_to_disk, copy_skill_common

from .manifest import SolutionLoadError
from .model import Solution


def sync_solution_skills(
    *,
    workspace_root: Path,
    solution: Solution,
    skill_registry: Any,
    biz_role_id: str | None = None,
) -> None:
    target_root = workspace_root / ".agents" / "skills"
    target_root.mkdir(parents=True, exist_ok=True)

    seen: set[str] = set()
    role = solution.role(biz_role_id)
    private_root = role.setup_dir / "skills"
    if role.private_skills_enabled and private_root.is_dir():
        for skill_dir in _iter_skill_dirs(private_root):
            rel_name = skill_dir.relative_to(private_root).as_posix()
            _check_collision(rel_name, seen, source="private")
            _copy_skill_dir(skill_dir, target_root / rel_name, target_root, rel_name)
            seen.add(rel_name)

    local_root = solution.source_dir / "skills"
    for local_id in role.local_skills:
        dest_id = _local_skill_snapshot_id(solution.id, local_id)
        _check_collision(dest_id, seen, source="local")
        source_dir = resolve_local_skill_dir(local_root, local_id)
        _copy_skill_dir(source_dir, target_root / dest_id, target_root, dest_id)
        seen.add(dest_id)

    solution_imported: set[str] = set()
    for imported_id in solution.imported_skills:
        _copy_imported_skill(
            skill_registry=skill_registry,
            imported_id=imported_id,
            target_root=target_root,
            seen=seen,
        )
        solution_imported.add(canonical_to_disk(imported_id))

    for imported_id in role.imported_skills:
        dir_name = canonical_to_disk(imported_id)
        if dir_name in solution_imported:
            continue
        _copy_imported_skill(
            skill_registry=skill_registry,
            imported_id=imported_id,
            target_root=target_root,
            seen=seen,
        )

    # 自动扫描 skills/ 下所有技能目录，对每个角色都可见。
    # 用户不需要在 role.yaml 的 local_skills 里声明，所有角色都能自动读取。
    if local_root.is_dir():
        local_root_resolved = local_root.resolve()
        for skill_dir in sorted(local_root.iterdir()):
            # 跳过 symlink:用户塞个 skills/secret -> /workspace/.../.env 这种
            # 软链,is_dir() 跟随,_copy_skill_dir 会把目标文件内容复制到
            # ~/.agents/skills/ 落到 test session 里 —— 跟之前 export/register/
            # copy 路径上的 symlink 防护同主题,这里之前漏了。
            if skill_dir.is_symlink():
                continue
            if not skill_dir.is_dir():
                continue
            # 二次校验:解析后路径必须仍在 local_root 内(防止 mounted bind
            # 之类绕过 is_dir 的边缘场景)。
            try:
                skill_dir.resolve(strict=True).relative_to(local_root_resolved)
            except (OSError, ValueError):
                continue
            if not (skill_dir / "SKILL.md").is_file():
                continue
            rel_name = skill_dir.name
            if rel_name in seen:
                continue
            _copy_skill_dir(skill_dir, target_root / rel_name, target_root, rel_name)
            seen.add(rel_name)


def _copy_imported_skill(
    *,
    skill_registry: Any,
    imported_id: str,
    target_root: Path,
    seen: set[str],
) -> None:
    meta = _resolve_imported_skill(skill_registry, imported_id, target_root)
    source_dir = getattr(meta, "source_dir", None)
    if source_dir is None:
        raise SolutionLoadError(f"imported_skills: {imported_id} has no source_dir")
    dir_name = canonical_to_disk(imported_id)
    _check_collision(dir_name, seen, source="imported")
    _copy_skill_dir(Path(source_dir), target_root / dir_name, target_root, dir_name)
    seen.add(dir_name)


def _iter_skill_dirs(root: Path) -> list[Path]:
    skill_dirs: list[Path] = []
    for candidate in sorted(root.rglob("SKILL.md"), key=lambda item: item.relative_to(root).as_posix()):
        skill_dir = candidate.parent
        if "_common" in skill_dir.relative_to(root).parts:
            continue
        skill_dirs.append(skill_dir)
    return skill_dirs


def _resolve_imported_skill(skill_registry: Any, imported_id: str, target_root: Path) -> Any:
    if hasattr(skill_registry, "get"):
        try:
            return skill_registry.get(imported_id)
        except KeyError:
            pass
    if hasattr(skill_registry, "resolve_skill"):
        try:
            meta = skill_registry.resolve_skill(imported_id, target_root)
        except TypeError:
            meta = skill_registry.resolve_skill(imported_id)
        if meta is not None:
            return meta
    raise SolutionLoadError(f"imported_skills: {imported_id} not in registry")


def resolve_local_skill_dir(skills_root: Path, local_id: str) -> Path:
    """local skill 源目录:优先 ``skills/<id>/``,回退 ``skills/builtin/<id>/``。

    让 solution 的内嵌 skill 既可放 ``skills/<id>/``(blade-agent 习惯),也可放
    ``skills/builtin/<id>/``(skill_registry「内置 skill」约定,会被其控制台计入);
    两种布局运行期名字都仍是 ``<id>``(role.yaml local_skills 不变)。
    不存在时返回 direct,交给上层报缺失。
    """
    direct = skills_root / local_id
    if (direct / "SKILL.md").is_file():
        return direct
    builtin = skills_root / "builtin" / local_id
    if (builtin / "SKILL.md").is_file():
        return builtin
    return direct


def _local_skill_snapshot_id(solution_id: str, local_id: str) -> str:
    if solution_id == "solution_generate" and local_id == "solution_generate_guide":
        return "builtin/solution_generate_guide"
    if solution_id == "skill_editor" and local_id == "skill_editor_guide":
        return "builtin/skill_editor_guide"
    return local_id


def _check_collision(name: str, seen: set[str], *, source: str) -> None:
    if name in seen:
        raise SolutionLoadError(f"skill path conflict for {name!r} from {source} skills")


def _skip_symlinks(dir_path: str, names: list[str]) -> list[str]:
    """Return names that are symlinks in dir_path — these will be skipped by copytree."""
    return [n for n in names if (Path(dir_path) / n).is_symlink()]


def _copy_skill_dir(source: Path, dest: Path, target_root: Path, dir_name: str) -> None:
    if not source.is_dir():
        raise SolutionLoadError(f"skill source directory not found: {source}")
    if dest.exists():
        shutil.rmtree(dest)
    copy_skill_common(source, target_root, dir_name)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source, dest, ignore=_skip_symlinks)
