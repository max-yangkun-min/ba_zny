"""Global gating for the skill-editor file-checkpoint feature.

The feature is OFF by default. When ``BLADE_CHECKPOINTS_ENABLED=true`` it
applies ONLY to ``skill_editor`` sessions — every entry point gates on both the
flag and the session's ``solution_id`` so that a disabled feature has zero
runtime cost.
"""

from __future__ import annotations

import os

SKILL_EDITOR_SOLUTION_ID = "skill_editor"

ROOT_SNAPSHOT_KEY = "__root__"


def is_file_checkpoints_enabled() -> bool:
    """Whether the file-checkpoint feature is enabled (default False).

    Read from the environment at call time so tests can monkeypatch it and so a
    deployment toggle does not require a re-import.
    """
    return os.environ.get("BLADE_CHECKPOINTS_ENABLED", "").lower() == "true"
