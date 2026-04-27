from __future__ import annotations

from pathlib import Path


def make_skill_disk_path(org: str, skill: str) -> Path:
    return Path(org) / skill
