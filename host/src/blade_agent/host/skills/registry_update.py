"""Transactional update of one session-scoped Skill."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path
from typing import Any, Callable


def update_session_skill_impl(
    registry: Any,
    current: Any,
    session_root: Path,
    *,
    common_destination: Callable[[Path, str], Path | None],
    directories_match: Callable[[Path, Path], bool],
    registry_token: str | None = None,
) -> Any | None:
    root = registry._normalize_session_skills_root(session_root)
    if root is None or current.source_dir is None:
        return None
    root = root.resolve()
    current_dir = current.source_dir.resolve()
    if not current_dir.is_relative_to(root):
        raise ValueError("Skill is not installed in the current session")

    root.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".skill-update-", dir=root.parent))
    backup = Path(tempfile.mkdtemp(prefix=".skill-backup-", dir=root.parent))
    replacements: list[tuple[Path, Path]] = []
    moved_targets: list[tuple[Path, Path]] = []
    installed_targets: list[Path] = []
    try:
        downloaded = registry.download_skill(
            current.skill_id,
            staging,
            registry_token=registry_token,
            installed_only=False,
        )
        if downloaded is None or downloaded.source_dir is None:
            return None
        if downloaded.skill_id != current.skill_id:
            raise ValueError(
                "Hub returned a different Skill: "
                f"{downloaded.skill_id} != {current.skill_id}"
            )

        downloaded_common = common_destination(staging, downloaded.dir_name)
        current_common = common_destination(root, current.dir_name)
        if downloaded_common is not None and downloaded_common.exists():
            if current_common is None:
                raise ValueError("Downloaded Skill has an invalid _common layout")
            if current_common.exists():
                if not directories_match(downloaded_common, current_common):
                    raise ValueError(
                        "更新会改变同组织其他 Skill 共用的 _common，已拒绝更新"
                    )
            else:
                replacements.append((downloaded_common, current_common))
        replacements.append((downloaded.source_dir, current_dir))

        for index, (_, target) in enumerate(replacements):
            if not target.exists():
                continue
            saved = backup / str(index)
            target.replace(saved)
            moved_targets.append((saved, target))
        for source, target in replacements:
            target.parent.mkdir(parents=True, exist_ok=True)
            source.replace(target)
            installed_targets.append(target)
    except Exception:
        for target in reversed(installed_targets):
            shutil.rmtree(target, ignore_errors=True)
        for saved, target in reversed(moved_targets):
            target.parent.mkdir(parents=True, exist_ok=True)
            saved.replace(target)
        raise
    finally:
        shutil.rmtree(staging, ignore_errors=True)
        shutil.rmtree(backup, ignore_errors=True)

    registry.invalidate_session_skills(root)
    return next(
        (
            meta
            for meta in registry.get_session_skills(root)
            if meta.skill_id == current.skill_id
        ),
        None,
    )
