"""Host-private path facade for workspace-bound tool paths."""

from __future__ import annotations

from dataclasses import dataclass
import ntpath
from os.path import realpath
from pathlib import Path, PurePosixPath, PureWindowsPath
import posixpath
import re
from collections.abc import Mapping

from .container_paths import (
    AGENT_WORKSPACE_DIR_NAME,
    CONTAINER_AGENT_HOME,
    container_workspace_path,
)

_SANDBOX_HOME = "/root"
_registered_user_homes: set[Path] = set()
_PATH_VARIABLE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)")


def _expand_runtime_path(
    raw: str, *, home: str, cwd: str, path_env: Mapping[str, str] | None,
) -> str:
    """Expand path arguments using runtime values, never the BA process env."""
    values = path_env or {}
    home = values.get("HOME") or home
    text = raw
    if text == "~" or text.startswith(("~/", "~\\")):
        text = home + text[1:]

    def replace(match: re.Match[str]) -> str:
        name = match.group(1) or match.group(2)
        if name == "HOME":
            return home
        if name == "PWD":
            return cwd
        return values.get(name, match.group(0))

    return _PATH_VARIABLE.sub(replace, text)


def register_user_home_path(path: str | Path) -> None:
    """Register a host user-home root used by runtime path translation."""
    _registered_user_homes.add(Path(realpath(path)))


def _registered_user_home_for(path: Path) -> Path | None:
    resolved = Path(realpath(path))
    # Walk nearest parents instead of scanning a set that other users extend.
    return next((home for home in (resolved, *resolved.parents)
                 if home in _registered_user_homes), None)


@dataclass(frozen=True, slots=True, eq=False)
class ResolvedWorkspacePath:
    """A normalized path with host and runtime-visible identities."""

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
    path_env: Mapping[str, str] | None = None,
) -> ResolvedWorkspacePath:
    """Resolve a tool path without imposing a workspace allowlist.

    The selected runtime (Docker sandbox or native daemon) is the authority for
    filesystem access.  This facade only normalizes path namespaces and maps
    mounted workspace/Home paths back to their host identities when possible.
    """
    if path_namespace == "native":
        raw = _expand_runtime_path(
            raw,
            home=str(runtime_home or user_workspace),
            cwd=str(user_workspace),
            path_env=path_env,
        )
        return _resolve_native_path(
            raw,
            user_workspace=user_workspace,
            runtime_home=runtime_home,
        )
    if path_namespace != "sandbox":
        raise ValueError(f"unsupported path namespace: {path_namespace}")
    windows_resolved = _resolve_windows_native_path(
        raw,
        user_workspace=user_workspace,
        runtime_home=runtime_home,
    )
    if windows_resolved is not None:
        return windows_resolved
    workspace = Path(user_workspace)
    user_home = _infer_user_home(workspace)
    workspace_root = _container_workspace_path_for_host_workspace(workspace)
    raw = _expand_runtime_path(
        raw, home=_SANDBOX_HOME, cwd=workspace_root, path_env=path_env,
    )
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
    sandbox_identity = PurePosixPath(sandbox_path)
    prefer_home = _is_under(
        sandbox_identity, PurePosixPath(_SANDBOX_HOME)
    ) and not _is_under(sandbox_identity, PurePosixPath(workspace_root))
    if prefer_home:
        try:
            home_rel = host_path.relative_to(home_resolved)
        except ValueError:
            home_rel = None
        if home_rel is not None:
            sandbox_path = (
                PurePosixPath(_SANDBOX_HOME) / PurePosixPath(*home_rel.parts)
            ).as_posix()
    else:
        try:
            workspace_rel = host_path.relative_to(workspace_resolved)
        except ValueError:
            workspace_rel = None
        if workspace_rel is not None:
            sandbox_path = (
                PurePosixPath(workspace_root) / PurePosixPath(*workspace_rel.parts)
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
    path_env: Mapping[str, str] | None = None,
) -> ResolvedWorkspacePath:
    """Resolve a Read path with the same unrestricted semantics as other tools."""
    return resolve_tool_path(
        raw,
        user_workspace=user_workspace,
        runtime_home=runtime_home,
        path_namespace=path_namespace,
        path_env=path_env,
    )


def _resolve_windows_native_path(
    raw: str,
    *,
    user_workspace: str | Path,
    runtime_home: str | Path | None = None,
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
) -> ResolvedWorkspacePath:
    windows_resolved = _resolve_windows_native_path(
        raw,
        user_workspace=user_workspace,
        runtime_home=runtime_home,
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
    return ResolvedWorkspacePath(
        _host_path=Path(candidate.as_posix()),
        _user_workspace=Path(workspace.as_posix()),
        _user_home=Path(home.as_posix()),
        _sandbox_path=candidate.as_posix(),
    )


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
    else:
        normalized = PurePosixPath(workspace_root) / path
        normalized = PurePosixPath(posixpath.normpath(normalized.as_posix()))
    return normalized.as_posix()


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
    return Path(realpath(sandbox_path))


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
