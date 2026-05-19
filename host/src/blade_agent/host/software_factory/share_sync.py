from __future__ import annotations

import shutil
from pathlib import Path


def sync_tree_into_share(source_dir: Path, target_dir: Path) -> Path:
    source_dir = Path(source_dir).resolve()
    target_dir = Path(target_dir).resolve()
    target_dir.mkdir(parents=True, exist_ok=True)
    for src_item in source_dir.rglob("*"):
        rel = src_item.relative_to(source_dir)
        dst = target_dir / rel
        if src_item.is_dir():
            dst.mkdir(parents=True, exist_ok=True)
            continue
        if not src_item.is_file():
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        if not dst.exists() or src_item.stat().st_mtime > dst.stat().st_mtime:
            shutil.copy2(src_item, dst)
    return target_dir


def sync_tree_from_share(source_dir: Path, target_dir: Path) -> None:
    source_dir = Path(source_dir).resolve()
    target_dir = Path(target_dir).resolve()
    if not source_dir.is_dir():
        return
    target_dir.mkdir(parents=True, exist_ok=True)
    for src_item in source_dir.rglob("*"):
        rel = src_item.relative_to(source_dir)
        dst = target_dir / rel
        if src_item.is_dir():
            dst.mkdir(parents=True, exist_ok=True)
            continue
        if not src_item.is_file():
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        if not dst.exists() or src_item.stat().st_mtime > dst.stat().st_mtime:
            shutil.copy2(src_item, dst)
