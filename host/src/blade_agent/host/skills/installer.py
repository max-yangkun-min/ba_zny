"""Session-local skill upload helpers."""

from __future__ import annotations

import base64
import binascii
import os
import re
import shutil
import uuid
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Literal

from pydantic import BaseModel

_NAME_RE = re.compile(r"^[a-z0-9-]+/[a-z0-9-]+$")


class SessionSkillUploadError(ValueError):
    """Raised when a session skill upload payload cannot be written safely."""


class SessionSkillFile(BaseModel):
    path: str
    content: str
    encoding: Literal["utf-8", "base64"] = "utf-8"
    executable: bool = False


class SessionSkillUploadRequest(BaseModel):
    name: str
    files: list[SessionSkillFile]


class SessionSkillUploadResult(BaseModel):
    name: str
    skill_dir: str
    file_count: int
    overwritten: bool


PartnerSkillValidationError = SessionSkillUploadError
PartnerSkillFile = SessionSkillFile
PartnerSkillInstallRequest = SessionSkillUploadRequest
PartnerSkillInstallResult = SessionSkillUploadResult


def _validate_name(name: str) -> None:
    if not _NAME_RE.fullmatch(name):
        raise SessionSkillUploadError("Skill name must match ^[a-z0-9-]+/[a-z0-9-]+$")


def _normalize_relative_path(raw_path: str) -> Path:
    normalized = raw_path.replace("\\", "/").strip()
    if not normalized:
        raise SessionSkillUploadError("Skill file path cannot be empty")

    posix_path = PurePosixPath(normalized)
    if posix_path.is_absolute() or PureWindowsPath(normalized).is_absolute():
        raise SessionSkillUploadError("Skill file path must be relative")

    safe_parts = [part for part in posix_path.parts if part not in {"", "."}]
    if not safe_parts or any(part == ".." for part in safe_parts):
        raise SessionSkillUploadError("Skill file path cannot contain '..'")

    return Path(*safe_parts)


def _validate_files(files: list[SessionSkillFile]) -> list[tuple[SessionSkillFile, Path]]:
    if not files:
        raise SessionSkillUploadError("Skill files cannot be empty")

    normalized_files = [(skill_file, _normalize_relative_path(skill_file.path)) for skill_file in files]
    if not any(path == Path("SKILL.md") for _, path in normalized_files):
        raise SessionSkillUploadError("Skill files must include SKILL.md")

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
                raise SessionSkillUploadError(f"Skill file path points to a symlink: {relative_path.as_posix()}")
            if not current.is_dir():
                raise SessionSkillUploadError(
                    f"Skill file parent is not a directory: {relative_path.as_posix()}"
                )
        else:
            current.mkdir()
    return current / relative_path.name


def _ensure_within_target(target_dir: Path, path: Path, *, detail_path: Path) -> None:
    try:
        path.resolve().relative_to(target_dir.resolve())
    except ValueError as exc:
        raise SessionSkillUploadError(
            f"Skill file path escapes target directory: {detail_path.as_posix()}"
        ) from exc


def upload_session_skill(
    session_skill_root: Path,
    req: SessionSkillUploadRequest,
) -> SessionSkillUploadResult:
    """原子性上传：先写入 `{name}.incoming.{token}` 临时目录，全部成功后再替换
    已有 target。任何中途失败都不会破坏既有 session skill。

    ``session_skill_root`` 必须是会话 Skill 注册表扫描的同一个根目录
    （``SessionManager.sandbox_skill_root``），否则上传的 Skill 写进去了也不会
    出现在会话技能列表里，智能体感知不到。"""
    _validate_name(req.name)
    normalized_files = _validate_files(req.files)
    org_name, skill_name = req.name.split("/", 1)

    skills_root = session_skill_root
    skills_root.mkdir(parents=True, exist_ok=True)
    target = (skills_root / org_name / skill_name).resolve()
    # 临时目录放在同一父目录下以保证 rename 是同盘原子操作；后缀每次上传唯一，
    # 同一技能并发上传时不会互相删掉对方的临时目录。
    staging = skills_root / org_name / f".{skill_name}.incoming.{uuid.uuid4().hex[:12]}"
    staging.mkdir(parents=True)

    try:
        for skill_file, relative_path in normalized_files:
            destination = _ensure_directory_path(staging, relative_path)
            _ensure_within_target(staging, destination.parent, detail_path=relative_path)
            if destination.exists() or destination.is_symlink():
                raise SessionSkillUploadError(
                    f"Skill file path conflicts with an existing entry: {relative_path.as_posix()}"
                )
            try:
                data = (base64.b64decode(skill_file.content, validate=True)
                        if skill_file.encoding == "base64" else skill_file.content.encode("utf-8"))
            except (ValueError, binascii.Error) as exc:
                raise SessionSkillUploadError(f"Invalid base64 content: {skill_file.path}") from exc
            if relative_path.name in {"SKILL.md", "mcp.json"}:
                try:
                    data.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise SessionSkillUploadError(f"{skill_file.path} must be UTF-8 text") from exc
            destination.write_bytes(data)
            if skill_file.executable:
                destination.chmod(destination.stat().st_mode | 0o111)
            _ensure_within_target(staging, destination, detail_path=relative_path)

        overwritten = _remove_existing_target(target)
        os.rename(staging, target)
    except BaseException:
        # 任何失败都要清理 staging，既有 target 完全不动
        _remove_existing_target(staging)
        raise

    return SessionSkillUploadResult(
        name=req.name,
        skill_dir=str(target),
        file_count=len(normalized_files),
        overwritten=overwritten,
    )


install_partner_skill = upload_session_skill
