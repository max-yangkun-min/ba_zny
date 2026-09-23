"""Map a session Skill's host file path to its execution runtime path."""

from __future__ import annotations

from pathlib import Path, PurePosixPath, PureWindowsPath


def session_skill_display_path(
    md_path: str,
    *,
    session_skill_root: Path | None,
    session_skill_display_root: str | PurePosixPath | None,
) -> str | None:
    """Return the runtime path for a file under a resolved session Skill root."""
    if not md_path or session_skill_root is None or not session_skill_display_root:
        return None
    path = Path(md_path)
    if not path.is_absolute():
        return None
    try:
        relative = path.resolve().relative_to(session_skill_root)
    except (OSError, RuntimeError, ValueError):
        return None
    root_text = str(session_skill_display_root)
    path_type = (
        PureWindowsPath
        if PureWindowsPath(root_text).drive or "\\" in root_text
        else PurePosixPath
    )
    return str(path_type(root_text).joinpath(*relative.parts))
