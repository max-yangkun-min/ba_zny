"""Copy solution-visible skills into a session skill snapshot."""

from __future__ import annotations

import os
import shutil
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from blade_agent.host.skills.registry import canonical_to_disk, copy_skill_common

from .manifest import SolutionLoadError
from .model import Solution


def builtin_solution_skill_generation(
    solution: Solution,
    biz_role_id: str | None,
) -> dict[str, str]:
    role = solution.role(biz_role_id)
    return {
        "solution_id": solution.id,
        "solution_version": solution.version,
        "role_id": role.id,
        "role_version": role.version,
    }


def copy_session_skill_snapshot(*, source_root: Path, target_root: Path) -> None:
    """Copy the exact Skill tree already frozen for another session."""
    if not source_root.is_dir():
        raise SolutionLoadError(f"session skill snapshot not found: {source_root}")
    if source_root.resolve() == target_root.resolve():
        raise SolutionLoadError("source and target session skill snapshots are the same")
    if target_root.exists():
        shutil.rmtree(target_root)
    target_root.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source_root, target_root, ignore=_skip_symlinks)


def sync_solution_skills(
    *,
    workspace_root: Path | None = None,
    target_root: Path | None = None,
    solution: Solution,
    skill_registry: Any,
    biz_role_id: str | None = None,
) -> None:
    if target_root is None:
        if workspace_root is None:
            raise ValueError("workspace_root or target_root is required")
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


def validate_session_solution_skills(
    *,
    target_root: Path,
    solution: Solution,
    biz_role_id: str | None,
) -> None:
    """Verify that restart recovery can use the immutable session skill copy."""
    required_paths = _required_session_solution_skills(solution, biz_role_id)

    missing = [
        skill_id
        for skill_id, relative_path in sorted(required_paths)
        if not (target_root / relative_path / "SKILL.md").is_file()
    ]
    if missing:
        raise SolutionLoadError(
            "会话的 Solution 技能快照已损坏，缺少："
            f"{', '.join(missing)}。请从原会话重新导出，或创建新会话。"
        )


def session_solution_managed_skill_paths(
    solution: Solution,
    biz_role_id: str | None,
) -> tuple[str, ...]:
    """Return the runtime paths owned by one Solution role."""
    return tuple(
        relative_path
        for _skill_id, relative_path in _required_session_solution_skills(
            solution, biz_role_id
        )
    )


def session_solution_prefill_paths(
    solution: Solution,
    biz_role_id: str | None,
    skill_ids: tuple[str, ...],
) -> dict[str, str]:
    """Map declared prefill ids without enumerating every role-visible Skill."""
    role = solution.role(biz_role_id)
    local = set(role.local_skills)
    imported = set(solution.imported_skills) | set(role.imported_skills)
    return {
        skill_id: (
            _local_skill_snapshot_id(solution.id, skill_id)
            if skill_id in local
            else canonical_to_disk(skill_id)
        )
        for skill_id in skill_ids
        if skill_id in local or skill_id in imported
    }


def remove_session_managed_skills(
    target_root: Path,
    relative_paths: set[str],
) -> None:
    """Remove only paths previously recorded as Solution-owned."""
    validated_paths = [
        (relative_path, _validate_managed_skill_path(relative_path))
        for relative_path in relative_paths
    ]
    for relative_path, parts in sorted(
        validated_paths,
        key=lambda item: len(item[1]),
        reverse=True,
    ):
        parent = target_root
        for part in parts[:-1]:
            parent /= part
            if parent.is_symlink():
                raise SolutionLoadError(
                    "managed skill path has a symlinked parent in session snapshot: "
                    f"{relative_path!r}"
                )
        target = target_root.joinpath(*parts)
        if target.is_symlink() or target.is_file():
            target.unlink()
        elif target.is_dir():
            shutil.rmtree(target)


def preserved_session_skill_symlinks(
    target_root: Path,
    managed_paths: set[str],
) -> tuple[str, ...]:
    """List symlinks that an upgrade would have to preserve."""
    managed_parts = tuple(
        _validate_managed_skill_path(relative_path)
        for relative_path in managed_paths
    )
    if target_root.is_symlink():
        return (".",)
    if not target_root.is_dir():
        return ()

    preserved: list[str] = []
    for directory, dir_names, file_names in os.walk(target_root, followlinks=False):
        parent = Path(directory)
        for name in (*dir_names, *file_names):
            candidate = parent / name
            if not candidate.is_symlink():
                continue
            relative = candidate.relative_to(target_root)
            parts = relative.parts
            if any(
                len(parts) >= len(owned) and parts[: len(owned)] == owned
                for owned in managed_parts
            ):
                continue
            preserved.append(relative.as_posix())
    return tuple(sorted(preserved))


def _validate_managed_skill_path(relative_path: str) -> tuple[str, ...]:
    posix_path = PurePosixPath(relative_path)
    windows_path = PureWindowsPath(relative_path)
    if (
        "\\" in relative_path
        or posix_path.is_absolute()
        or windows_path.drive
        or windows_path.root
        or not posix_path.parts
        or any(part in {"", ".", ".."} for part in posix_path.parts)
    ):
        raise SolutionLoadError(
            f"invalid managed skill path in session snapshot: {relative_path!r}"
        )
    return posix_path.parts


def _required_session_solution_skills(
    solution: Solution,
    biz_role_id: str | None,
) -> list[tuple[str, str]]:
    role = solution.role(biz_role_id)
    required_paths: list[tuple[str, str]] = []
    seen: set[str] = set()

    def require(skill_id: str, relative_path: str, *, source: str) -> None:
        _check_collision(relative_path, seen, source=source)
        required_paths.append((skill_id, relative_path))
        seen.add(relative_path)

    private_root = role.setup_dir / "skills"
    if role.private_skills_enabled and private_root.is_dir():
        for skill_dir in _iter_skill_dirs(private_root):
            relative_id = skill_dir.relative_to(private_root).as_posix()
            require(relative_id, relative_id, source="private")

    for local_id in role.local_skills:
        require(
            local_id,
            _local_skill_snapshot_id(solution.id, local_id),
            source="local",
        )

    solution_imported: set[str] = set()
    for imported_id in solution.imported_skills:
        relative_path = canonical_to_disk(imported_id)
        require(imported_id, relative_path, source="imported")
        solution_imported.add(relative_path)
    for imported_id in role.imported_skills:
        relative_path = canonical_to_disk(imported_id)
        if relative_path in solution_imported:
            continue
        require(imported_id, relative_path, source="imported")
    return required_paths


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
    for candidate in sorted(
        root.rglob("SKILL.md"), key=lambda item: item.relative_to(root).as_posix()
    ):
        skill_dir = candidate.parent
        if "_common" in skill_dir.relative_to(root).parts:
            continue
        skill_dirs.append(skill_dir)
    return skill_dirs


def _resolve_imported_skill(
    skill_registry: Any, imported_id: str, target_root: Path
) -> Any:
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
    return local_id


def _check_collision(name: str, seen: set[str], *, source: str) -> None:
    if name in seen:
        raise SolutionLoadError(
            f"skill path conflict for {name!r} from {source} skills"
        )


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
