"""Host-private path facade for workspace-bound tool paths."""

from __future__ import annotations

from dataclasses import dataclass
import ntpath
from os.path import realpath
from pathlib import Path, PurePosixPath, PureWindowsPath
import posixpath

from .container_paths import (
    AGENT_WORKSPACE_DIR_NAME,
    CONTAINER_AGENT_HOME,
    container_workspace_path,
)

_SANDBOX_HOME = "/root"
_registered_user_homes: set[Path] = set()


def register_user_home_path(path: str | Path) -> None:
    """Register a host user-home root used by runtime path translation."""
    _registered_user_homes.add(Path(realpath(path)))


def _registered_user_home_for(path: Path) -> Path | None:
    resolved = Path(realpath(path))
    matches = [
        home
        for home in _registered_user_homes
        if resolved == home or home in resolved.parents
    ]
    return max(matches, key=lambda item: len(item.parts), default=None)


class PathOutsideWorkspaceError(ValueError):
    """Raised when a resolved tool path escapes user_workspace."""


@dataclass(frozen=True, slots=True, eq=False)
class ResolvedWorkspacePath:
    """A workspace path that has already passed boundary validation."""

    __hash__ = None

    _host_path: Path
    _user_workspace: Path
    _user_home: Path
    _sandbox_path: str | None = None

    def as_host_path(self) -> Path:
        """Return the absolute host path for filesystem and command execution."""
        return self._host_path

    def as_sandbox_path(self) -> str:
        """Return the container-visible session workspace path."""
        if self._sandbox_path is not None:
            return self._sandbox_path
        rel = self._host_path.relative_to(self._user_workspace)
        rel_str = rel.as_posix()
        root = _container_workspace_path_for_host_workspace(self._user_workspace)
        if rel_str in ("", "."):
            return root
        return f"{root}/{rel_str}"

    def as_display(self) -> str:
        """Return the container-visible path shown to tools and the model."""
        return self.as_sandbox_path()

    def differs_from(self, other: "ResolvedWorkspacePath") -> bool:
        """Whether this path points to a different host location than `other`."""
        return self._host_path != other._host_path


def resolve_tool_path(
    raw: str,
    *,
    user_workspace: str | Path,
    runtime_home: str | Path | None = None,
    path_namespace: str = "sandbox",
) -> ResolvedWorkspacePath:
    """Resolve a raw tool path and ensure its realpath stays inside user_workspace."""
    if path_namespace == "native":
        return _resolve_native_path(
            raw,
            user_workspace=user_workspace,
            runtime_home=runtime_home,
            allow_outside_workspace=False,
        )
    if path_namespace != "sandbox":
        raise ValueError(f"unsupported path namespace: {path_namespace}")
    windows_resolved = _resolve_windows_native_path(
        raw,
        user_workspace=user_workspace,
        runtime_home=runtime_home,
        allow_outside_workspace=False,
    )
    if windows_resolved is not None:
        return windows_resolved
    workspace = Path(user_workspace)
    user_home = _infer_user_home(workspace)
    workspace_root = _container_workspace_path_for_host_workspace(workspace)
    sandbox_path = _normalize_sandbox_tool_path(
        raw,
        workspace=workspace,
        user_home=user_home,
        workspace_root=workspace_root,
    )
    host_path = _sandbox_path_to_host(
        sandbox_path,
        workspace=workspace,
        user_home=user_home,
        workspace_root=workspace_root,
    )
    workspace_resolved = Path(realpath(workspace))
    home_resolved = Path(realpath(user_home))
    if _is_under(
        PurePosixPath(sandbox_path), PurePosixPath(_SANDBOX_HOME)
    ) and not _is_under(
        PurePosixPath(sandbox_path),
        PurePosixPath(workspace_root),
    ):
        try:
            rel = host_path.relative_to(home_resolved)
        except ValueError as exc:
            raise PathOutsideWorkspaceError(
                f"path '{raw}' must stay within {workspace_root} or {_SANDBOX_HOME}"
            ) from exc
        sandbox_path = (
            PurePosixPath(_SANDBOX_HOME) / PurePosixPath(*rel.parts)
        ).as_posix()
    else:
        try:
            rel = host_path.relative_to(workspace_resolved)
        except ValueError as exc:
            raise PathOutsideWorkspaceError(
                f"path '{raw}' must stay within {workspace_root} or {_SANDBOX_HOME}"
            ) from exc
        sandbox_path = (
            PurePosixPath(workspace_root) / PurePosixPath(*rel.parts)
        ).as_posix()
    return ResolvedWorkspacePath(
        _host_path=host_path,
        _user_workspace=workspace_resolved,
        _user_home=home_resolved,
        _sandbox_path=sandbox_path,
    )


def resolve_read_tool_path(
    raw: str,
    *,
    user_workspace: str | Path,
    runtime_home: str | Path | None = None,
    path_namespace: str = "sandbox",
) -> ResolvedWorkspacePath:
    """Resolve a Read tool path without restricting it to workspace roots."""
    if path_namespace == "native":
        return _resolve_native_path(
            raw,
            user_workspace=user_workspace,
            runtime_home=runtime_home,
            allow_outside_workspace=True,
        )
    if path_namespace != "sandbox":
        raise ValueError(f"unsupported path namespace: {path_namespace}")
    windows_resolved = _resolve_windows_native_path(
        raw,
        user_workspace=user_workspace,
        runtime_home=runtime_home,
        allow_outside_workspace=True,
    )
    if windows_resolved is not None:
        return windows_resolved
    try:
        return resolve_tool_path(
            raw,
            user_workspace=user_workspace,
            runtime_home=runtime_home,
            path_namespace=path_namespace,
        )
    except PathOutsideWorkspaceError:
        pass

    workspace = Path(user_workspace)
    workspace_resolved = Path(realpath(workspace))
    user_home = _infer_user_home(workspace)
    text = (raw or ".").strip() or "."
    if text == "$HOME":
        text = _SANDBOX_HOME
    elif text.startswith("$HOME/"):
        text = f"{_SANDBOX_HOME}/{text.removeprefix('$HOME/')}"

    path = PurePosixPath(text)
    if path.is_absolute():
        sandbox_path = PurePosixPath(posixpath.normpath(path.as_posix())).as_posix()
        host_path = Path(realpath(text))
    else:
        workspace_root = _container_workspace_path_for_host_workspace(workspace)
        sandbox_path = PurePosixPath(
            posixpath.normpath((PurePosixPath(workspace_root) / path).as_posix())
        ).as_posix()
        host_path = Path(realpath(workspace / Path(*path.parts)))

    return ResolvedWorkspacePath(
        _host_path=host_path,
        _user_workspace=workspace_resolved,
        _user_home=Path(realpath(user_home)),
        _sandbox_path=sandbox_path,
    )


def _resolve_windows_native_path(
    raw: str,
    *,
    user_workspace: str | Path,
    runtime_home: str | Path | None = None,
    allow_outside_workspace: bool,
) -> ResolvedWorkspacePath | None:
    workspace_text = str(user_workspace)
    workspace = PureWindowsPath(workspace_text)
    if not workspace.is_absolute():
        return None
    text = (raw or ".").strip() or "."
    home = PureWindowsPath(str(runtime_home)) if runtime_home is not None else workspace
    if text == "$HOME":
        text = str(home)
    elif text.startswith(("$HOME\\", "$HOME/")):
        text = str(home / text[6:])
    candidate = PureWindowsPath(text)
    if not candidate.is_absolute():
        candidate = workspace / candidate
    candidate = PureWindowsPath(ntpath.normpath(str(candidate)))
    if not allow_outside_workspace and not (
        _is_under_windows(candidate, workspace)
        or _is_under_windows(candidate, home)
    ):
        raise PathOutsideWorkspaceError(
            f"path '{raw}' must stay within {workspace} or {home}"
        )
    return ResolvedWorkspacePath(
        _host_path=candidate,  # type: ignore[arg-type]
        _user_workspace=workspace,  # type: ignore[arg-type]
        _user_home=home,  # type: ignore[arg-type]
        _sandbox_path=str(candidate),
    )


def _resolve_native_path(
    raw: str,
    *,
    user_workspace: str | Path,
    runtime_home: str | Path | None,
    allow_outside_workspace: bool,
) -> ResolvedWorkspacePath:
    windows_resolved = _resolve_windows_native_path(
        raw,
        user_workspace=user_workspace,
        runtime_home=runtime_home,
        allow_outside_workspace=allow_outside_workspace,
    )
    if windows_resolved is not None:
        return windows_resolved

    workspace = PurePosixPath(str(user_workspace))
    if not workspace.is_absolute():
        raise ValueError(f"native workspace must be absolute: {user_workspace}")
    home = (
        PurePosixPath(str(runtime_home))
        if runtime_home is not None
        else workspace
    )
    text = (raw or ".").strip() or "."
    if text == "$HOME":
        text = home.as_posix()
    elif text.startswith("$HOME/"):
        text = (home / text.removeprefix("$HOME/")).as_posix()
    candidate = PurePosixPath(text)
    if not candidate.is_absolute():
        candidate = workspace / candidate
    candidate = PurePosixPath(posixpath.normpath(candidate.as_posix()))
    if not allow_outside_workspace and not (
        _is_under(candidate, workspace) or _is_under(candidate, home)
    ):
        raise PathOutsideWorkspaceError(
            f"path '{raw}' must stay within {workspace} or {home}"
        )
    return ResolvedWorkspacePath(
        _host_path=Path(candidate.as_posix()),
        _user_workspace=Path(workspace.as_posix()),
        _user_home=Path(home.as_posix()),
        _sandbox_path=candidate.as_posix(),
    )


def _is_under_windows(path: PureWindowsPath, root: PureWindowsPath) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def to_display_cwd(
    user_workspace: str | Path,
    *,
    rel: str | Path | None = None,
    home_alias: bool = False,
) -> str:
    """Return the display form of the workspace cwd, optionally for a subpath."""
    relative = Path(rel) if rel is not None else Path(".")
    rel_posix = PurePosixPath(*relative.parts).as_posix()
    root = _container_workspace_path_for_host_workspace(Path(user_workspace))
    if home_alias and root.startswith(f"{CONTAINER_AGENT_HOME}/"):
        root = f"$HOME/{root.removeprefix(f'{CONTAINER_AGENT_HOME}/')}"
    if rel_posix in ("", "."):
        return root
    return f"{root}/{rel_posix}"


def with_home_alias(runtime_path: str) -> str:
    """Use $HOME in a runtime-native path without changing its identity."""
    if runtime_path == CONTAINER_AGENT_HOME:
        return "$HOME"
    if runtime_path.startswith(f"{CONTAINER_AGENT_HOME}/"):
        return f"$HOME/{runtime_path.removeprefix(f'{CONTAINER_AGENT_HOME}/')}"
    return runtime_path


def _normalize_sandbox_tool_path(
    raw: str,
    *,
    workspace: Path,
    user_home: Path,
    workspace_root: str,
) -> str:
    text = (raw or ".").strip() or "."
    if text == "$HOME":
        text = _SANDBOX_HOME
    elif text.startswith("$HOME/"):
        text = f"{_SANDBOX_HOME}/{text.removeprefix('$HOME/')}"
    host_candidate = Path(text)
    workspace_resolved = Path(realpath(workspace))
    home_resolved = Path(realpath(user_home))
    if host_candidate.is_absolute():
        resolved_host = Path(realpath(host_candidate))
        try:
            rel = resolved_host.relative_to(workspace_resolved)
        except ValueError:
            try:
                home_rel = resolved_host.relative_to(home_resolved)
            except ValueError:
                pass
            else:
                return (
                    PurePosixPath(_SANDBOX_HOME) / PurePosixPath(*home_rel.parts)
                ).as_posix()
        else:
            return (
                PurePosixPath(workspace_root) / PurePosixPath(*rel.parts)
            ).as_posix()

    path = PurePosixPath(text)
    if path.is_absolute():
        normalized = PurePosixPath(posixpath.normpath(path.as_posix()))
        if _is_under(normalized, PurePosixPath(workspace_root)):
            return normalized.as_posix()
        if _is_under(normalized, PurePosixPath(_SANDBOX_HOME)):
            return normalized.as_posix()
    else:
        normalized = PurePosixPath(workspace_root) / path
        normalized = PurePosixPath(posixpath.normpath(normalized.as_posix()))
    if _is_under(normalized, PurePosixPath(workspace_root)):
        return normalized.as_posix()
    raise PathOutsideWorkspaceError(
        f"path '{raw}' must stay within {workspace_root} or {_SANDBOX_HOME}"
    )


def _sandbox_path_to_host(
    sandbox_path: str,
    *,
    workspace: Path,
    user_home: Path,
    workspace_root: str,
) -> Path:
    path = PurePosixPath(sandbox_path)
    if _is_under(path, PurePosixPath(workspace_root)):
        rel = path.relative_to(PurePosixPath(workspace_root))
        return Path(realpath(workspace / Path(*rel.parts)))
    if _is_under(path, PurePosixPath(_SANDBOX_HOME)):
        rel = path.relative_to(PurePosixPath(_SANDBOX_HOME))
        return Path(realpath(user_home / Path(*rel.parts)))
    raise PathOutsideWorkspaceError(
        f"path '{sandbox_path}' must stay within sandbox roots"
    )


def _is_under(path: PurePosixPath, root: PurePosixPath) -> bool:
    return path == root or root in path.parents


def _infer_user_home(workspace: Path) -> Path:
    registered = _registered_user_home_for(workspace)
    if registered is not None:
        return registered
    session_root, _relative = _session_workspace_location(workspace)
    if session_root is not None:
        return session_root.parent.parent.resolve()
    return Path(realpath(workspace)) / ".root"


_daemon_session_paths: dict[str, str] = {}


def register_daemon_session_path(session_id: str, workspace_path: str) -> None:
    """注册 daemon session 的展示路径（daemon 端真实路径，可能是远程机器上的）。"""
    _daemon_session_paths[session_id] = workspace_path


def session_workspace_display_path(session_id: str, workspace: str | Path) -> str:
    """Return the runtime-visible root for one session workspace."""
    resolved = Path(workspace)
    session_root, relative = _session_workspace_location(resolved)
    if session_root is not None:
        root = _daemon_session_paths.get(session_id) or _daemon_session_paths.get(
            session_root.name
        )
        if root is None:
            root = container_workspace_path(session_id)
        return root if relative == Path(".") else f"{root}/{relative.as_posix()}"
    return _daemon_session_paths.get(session_id) or container_workspace_path(session_id)


def _container_workspace_path_for_host_workspace(workspace: Path) -> str:
    resolved = Path(workspace)
    registered_home = _registered_user_home_for(resolved)
    if registered_home is not None:
        relative = Path(realpath(resolved)).relative_to(registered_home)
        if relative == Path("."):
            return CONTAINER_AGENT_HOME
        return (
            PurePosixPath(CONTAINER_AGENT_HOME) / PurePosixPath(*relative.parts)
        ).as_posix()
    session_root, relative = _session_workspace_location(resolved)
    if session_root is not None:
        root = _daemon_session_paths.get(session_root.name) or (
            f"{CONTAINER_AGENT_HOME}/{AGENT_WORKSPACE_DIR_NAME}/{session_root.name}"
        )
        return root if relative == Path(".") else f"{root}/{relative.as_posix()}"
    session_id = (
        resolved.parent.name
        if resolved.name == "workspace" and resolved.parent.name
        else resolved.name or "session"
    )
    return f"{CONTAINER_AGENT_HOME}/{AGENT_WORKSPACE_DIR_NAME}/{session_id}"


def _session_workspace_location(workspace: Path) -> tuple[Path | None, Path]:
    """Find the session workspace ancestor without resolving nested symlinks."""
    for candidate in (workspace, *workspace.parents):
        if candidate.parent.name == AGENT_WORKSPACE_DIR_NAME:
            return candidate, workspace.relative_to(candidate)
    return None, Path(".")
