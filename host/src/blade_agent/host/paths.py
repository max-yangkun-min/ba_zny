"""Host-private path facade for workspace-bound tool paths."""

from __future__ import annotations

from dataclasses import dataclass
from os.path import realpath
from pathlib import Path, PurePosixPath

_SANDBOX_ROOT = "/workspace"


class PathOutsideWorkspaceError(ValueError):
    """Raised when a resolved tool path escapes user_workspace."""


@dataclass(frozen=True, slots=True, eq=False)
class ResolvedWorkspacePath:
    """A workspace path that has already passed boundary validation."""

    __hash__ = None

    _host_path: Path
    _user_workspace: Path

    def as_host_path(self) -> Path:
        """Return the absolute host path for filesystem and command execution."""
        return self._host_path

    def as_sandbox_path(self) -> str:
        """Return the container-visible `/workspace[/...]` path."""
        rel = self._host_path.relative_to(self._user_workspace)
        rel_str = rel.as_posix()
        if rel_str in ("", "."):
            return _SANDBOX_ROOT
        return f"{_SANDBOX_ROOT}/{rel_str}"

    def as_display(self, *, sandbox: bool) -> str:
        """Return the appropriate user-facing form for the current runtime."""
        return self.as_sandbox_path() if sandbox else str(self._host_path)

    def differs_from(self, other: "ResolvedWorkspacePath") -> bool:
        """Whether this path points to a different host location than `other`."""
        return self._host_path != other._host_path


def resolve_tool_path(
    raw: str,
    *,
    user_workspace: str | Path,
    sandbox_enabled: bool = False,
) -> ResolvedWorkspacePath:
    """Resolve a raw tool path and ensure its realpath stays inside user_workspace."""
    from .tool_host._path_resolution import _resolve_user_path

    workspace = Path(user_workspace)
    try:
        host_path = _resolve_user_path(
            raw,
            user_workspace=workspace,
            sandbox_enabled=sandbox_enabled,
        )
    except ValueError as exc:
        raise PathOutsideWorkspaceError(str(exc)) from exc

    return ResolvedWorkspacePath(
        _host_path=host_path,
        _user_workspace=Path(realpath(workspace)),
    )


def to_display_cwd(
    user_workspace: str | Path,
    *,
    sandbox_enabled: bool = False,
    rel: str | Path | None = None,
) -> str:
    """Return the display form of the workspace cwd, optionally for a subpath."""
    workspace = Path(user_workspace)
    relative = Path(rel) if rel is not None else Path(".")

    if sandbox_enabled:
        rel_posix = PurePosixPath(*relative.parts).as_posix()
        if rel_posix in ("", "."):
            return _SANDBOX_ROOT
        return f"{_SANDBOX_ROOT}/{rel_posix}"

    return str(workspace if rel is None else workspace / relative)
