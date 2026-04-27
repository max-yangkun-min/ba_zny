"""Partner skill installer for session-local skills."""

from __future__ import annotations

import os
import re
import shutil
from pathlib import Path, PurePosixPath, PureWindowsPath

from pydantic import BaseModel

_NAME_RE = re.compile(r"^[a-z0-9-]+/[a-z0-9-]+$")


class PartnerSkillValidationError(ValueError):
    """Raised when a partner skill payload cannot be installed safely."""


class PartnerSkillFile(BaseModel):
    path: str
    content: str


class PartnerSkillInstallRequest(BaseModel):
    name: str
    files: list[PartnerSkillFile]


class PartnerSkillInstallResult(BaseModel):
    name: str
    skill_dir: str
    file_count: int
    overwritten: bool


def _validate_name(name: str) -> None:
    if not _NAME_RE.fullmatch(name):
        raise PartnerSkillValidationError("Skill name must match ^[a-z0-9-]+/[a-z0-9-]+$")


def _normalize_relative_path(raw_path: str) -> Path:
    normalized = raw_path.replace("\\", "/").strip()
    if not normalized:
        raise PartnerSkillValidationError("Skill file path cannot be empty")

    posix_path = PurePosixPath(normalized)
    if posix_path.is_absolute() or PureWindowsPath(normalized).is_absolute():
        raise PartnerSkillValidationError("Skill file path must be relative")

    safe_parts = [part for part in posix_path.parts if part not in {"", "."}]
    if not safe_parts or any(part == ".." for part in safe_parts):
        raise PartnerSkillValidationError("Skill file path cannot contain '..'")

    return Path(*safe_parts)


def _validate_files(files: list[PartnerSkillFile]) -> list[tuple[PartnerSkillFile, Path]]:
    if not files:
        raise PartnerSkillValidationError("Skill files cannot be empty")

    normalized_files = [(skill_file, _normalize_relative_path(skill_file.path)) for skill_file in files]
    if not any(path == Path("SKILL.md") for _, path in normalized_files):
        raise PartnerSkillValidationError("Skill files must include SKILL.md")

    return normalized_files


def _remove_existing_target(target: Path) -> bool:
    existed = target.exists() or target.is_symlink()
    if not existed:
        return False
    if target.is_symlink() or target.is_file():
        target.unlink()
        return True
    shutil.rmtree(target)
    return True


def _ensure_directory_path(target_dir: Path, relative_path: Path) -> Path:
    current = target_dir
    for part in relative_path.parts[:-1]:
        current = current / part
        if current.exists() or current.is_symlink():
            if current.is_symlink():
                raise PartnerSkillValidationError(f"Skill file path points to a symlink: {relative_path.as_posix()}")
            if not current.is_dir():
                raise PartnerSkillValidationError(
                    f"Skill file parent is not a directory: {relative_path.as_posix()}"
                )
        else:
            current.mkdir()
    return current / relative_path.name


def _ensure_within_target(target_dir: Path, path: Path, *, detail_path: Path) -> None:
    try:
        path.resolve().relative_to(target_dir.resolve())
    except ValueError as exc:
        raise PartnerSkillValidationError(
            f"Skill file path escapes target directory: {detail_path.as_posix()}"
        ) from exc


def install_partner_skill(
    session_workspace: Path,
    req: PartnerSkillInstallRequest,
) -> PartnerSkillInstallResult:
    """原子性安装：先写入 `{name}.incoming.{pid}` 临时目录，全部成功后再替换
    已有 target。任何中途失败都不会破坏既有 skill。"""
    _validate_name(req.name)
    normalized_files = _validate_files(req.files)
    org_name, skill_name = req.name.split("/", 1)

    skills_root = session_workspace / ".agent" / "skills"
    skills_root.mkdir(parents=True, exist_ok=True)
    target = (skills_root / org_name / skill_name).resolve()
    # 临时目录放在同一父目录下以保证 rename 是同盘原子操作
    staging = skills_root / org_name / f".{skill_name}.incoming.{os.getpid()}"
    if staging.exists() or staging.is_symlink():
        _remove_existing_target(staging)
    staging.mkdir(parents=True)

    try:
        for skill_file, relative_path in normalized_files:
            destination = _ensure_directory_path(staging, relative_path)
            _ensure_within_target(staging, destination.parent, detail_path=relative_path)
            if destination.exists() or destination.is_symlink():
                raise PartnerSkillValidationError(
                    f"Skill file path conflicts with an existing entry: {relative_path.as_posix()}"
                )
            destination.write_text(skill_file.content, encoding="utf-8")
            _ensure_within_target(staging, destination, detail_path=relative_path)

        overwritten = _remove_existing_target(target)
        os.rename(staging, target)
    except BaseException:
        # 任何失败都要清理 staging，既有 target 完全不动
        _remove_existing_target(staging)
        raise

    return PartnerSkillInstallResult(
        name=req.name,
        skill_dir=str(target),
        file_count=len(normalized_files),
        overwritten=overwritten,
    )
