"""Filesystem helpers shared by Skill registry operations."""

from __future__ import annotations

import hashlib
import re
import shutil
import stat
from pathlib import Path
from zipfile import ZipFile, ZipInfo


def canonical_to_disk(canonical_id: str) -> str:
    return canonical_id


def disk_to_canonical(dir_name: str) -> str:
    return dir_name


def skill_id_parts(skill_id: str) -> tuple[str, str]:
    if "/" not in skill_id:
        return "default", skill_id
    org, basename = skill_id.split("/", 1)
    if not org or not basename or "/" in basename:
        raise ValueError(f"Invalid skill id: {skill_id}")
    return org, basename


def registry_auth_headers(token: str | None) -> dict[str, str] | None:
    return {"Authorization": f"Bearer {token}"} if token else None


def common_destination(dest_root: Path, dir_name: str) -> Path | None:
    parts = Path(dir_name).parts
    if len(parts) < 2:
        return None
    return dest_root / parts[0] / "_common"


def _tree_digest(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(
        root.rglob("*"), key=lambda item: item.relative_to(root).as_posix()
    ):
        rel = path.relative_to(root).as_posix()
        digest.update(rel.encode("utf-8"))
        if path.is_symlink():
            digest.update(b"\0link\0")
            digest.update(str(path.readlink()).encode("utf-8"))
        elif path.is_dir():
            digest.update(b"\0dir\0")
        elif path.is_file():
            digest.update(b"\0file\0")
            digest.update(path.read_bytes())
        else:
            digest.update(b"\0other\0")
    return digest.hexdigest()


def directories_match(left: Path, right: Path) -> bool:
    return _tree_digest(left) == _tree_digest(right)


def copy_skill_common(source_skill_dir: Path, dest_root: Path, dir_name: str) -> None:
    """Copy an org-level ``_common`` directory next to a mirrored skill."""
    source_common = source_skill_dir.parent / "_common"
    if not source_common.is_dir():
        return

    dest_common = common_destination(dest_root, dir_name)
    if dest_common is None:
        return

    if dest_common.exists():
        if directories_match(source_common, dest_common):
            return
        raise ValueError(
            f"Conflicting _common content for organization '{dest_common.parent.name}'"
        )

    dest_common.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source_common, dest_common)


def _zip_is_symlink(member: ZipInfo) -> bool:
    mode = member.external_attr >> 16
    return stat.S_IFMT(mode) == stat.S_IFLNK


def _validate_zip_member(member: ZipInfo) -> Path:
    raw_name = member.filename
    if "\\" in raw_name:
        raise ValueError(f"Zip member must use POSIX paths: {raw_name}")
    rel_path = Path(raw_name)
    if (
        rel_path.is_absolute()
        or ".." in rel_path.parts
        or (rel_path.parts and re.match(r"^[A-Za-z]:", rel_path.parts[0]))
    ):
        raise ValueError(f"Zip path traversal: {raw_name}")
    if not rel_path.parts:
        raise ValueError("Zip member path is empty")
    for part in rel_path.parts:
        if part.lower() == "_common" and part != "_common":
            raise ValueError("_common directory name must be lowercase")
    if len(rel_path.parts) == 1 and not member.is_dir():
        raise ValueError(f"Zip top-level files are not supported: {raw_name}")
    return rel_path


def _validate_symlink_target(
    link_path: Path, target_text: str, extract_root: Path
) -> None:
    if "\\" in target_text:
        raise ValueError(f"Zip symlink points outside archive: {link_path}")
    target = Path(target_text)
    if target.is_absolute() or (
        target.parts and re.match(r"^[A-Za-z]:", target.parts[0])
    ):
        raise ValueError(f"Zip symlink points outside archive: {link_path}")
    resolved_target = (link_path.parent / target).resolve(strict=False)
    if not resolved_target.is_relative_to(extract_root.resolve()):
        raise ValueError(f"Zip symlink points outside archive: {link_path}")


def extract_skill_zip(zf: ZipFile, extract_root: Path) -> set[str]:
    top_level_dirs: set[str] = set()
    for member in zf.infolist():
        rel_path = _validate_zip_member(member)
        top_level_dirs.add(rel_path.parts[0])
        target = extract_root / rel_path
        if not target.resolve(strict=False).is_relative_to(extract_root.resolve()):
            raise ValueError(f"Zip path traversal: {member.filename}")
        if member.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if _zip_is_symlink(member):
            link_target = zf.read(member).decode("utf-8")
            _validate_symlink_target(target, link_target, extract_root)
            target.symlink_to(link_target)
            continue
        with zf.open(member) as src, target.open("wb") as dst:
            shutil.copyfileobj(src, dst)
        executable = (member.external_attr >> 16) & 0o111
        if executable:
            target.chmod((target.stat().st_mode & 0o777) | executable)
    return top_level_dirs
