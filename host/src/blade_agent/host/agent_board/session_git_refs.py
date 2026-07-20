"""Helpers for updating session repository refs without partial writes."""

from __future__ import annotations

import os
import subprocess
import tempfile
from collections.abc import Callable
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator


GitRunner = Callable[..., str]
RefUpdater = Callable[[str], None]


class MissingMainRefError(RuntimeError):
    """The fetched project refs do not contain the required main branch."""


class ProtectedPathsError(RuntimeError):
    """A candidate branch tracks platform-owned session paths."""


class SessionGitError(RuntimeError):
    """A deterministic session Git operation failed."""


def ensure_no_protected_paths(run_git: GitRunner, refs: list[str]) -> None:
    for ref in refs:
        protected = run_git(
            "ls-tree",
            "-r",
            "--name-only",
            ref,
            "--",
            ".agents",
            "项目资料",
        )
        if protected:
            raise ProtectedPathsError


def ensure_main_not_ahead(
    run_git: GitRunner,
    *,
    branch: str,
    source_exists: bool,
    local_exists: bool,
    source_ref: str,
    local_ref: str,
) -> None:
    if branch != "main" or not source_exists or not local_exists:
        return
    ahead = int(run_git("rev-list", "--count", f"{source_ref}..{local_ref}"))
    if ahead:
        raise SessionGitError("会话 main 包含尚未进入项目仓库的本地提交，未自动切换")


def safe_git_env() -> dict[str, str]:
    """Return an environment that ignores executable repository Git config."""
    env = os.environ.copy()
    for key in tuple(env):
        if key.startswith("GIT_CONFIG"):
            env.pop(key)
    env.update(
        {
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_SYSTEM": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_TERMINAL_PROMPT": "0",
        }
    )
    return env


@contextmanager
def isolated_git_config(git_dir: Path) -> Iterator[None]:
    """Hide untrusted local config while a host-side Git command runs."""
    if not git_dir.exists():
        yield
        return
    if git_dir.is_symlink() or not git_dir.is_dir():
        raise RuntimeError("Git directory must be a real directory")

    config_path = git_dir / "config"
    if config_path.is_symlink():
        raise RuntimeError("Git config must not be a symbolic link")
    had_config = config_path.exists()
    backup_fd, backup_name = tempfile.mkstemp(prefix=".blade-config-", dir=git_dir)
    os.close(backup_fd)
    backup_path = Path(backup_name)
    if had_config:
        os.replace(config_path, backup_path)
    config_path.touch(mode=0o600)
    try:
        yield
    finally:
        config_path.unlink(missing_ok=True)
        if had_config:
            os.replace(backup_path, config_path)
        else:
            backup_path.unlink(missing_ok=True)


def run_session_git(
    workspace: Path, args: tuple[str, ...], *, check: bool = True
) -> str:
    with isolated_git_config(workspace / ".git"):
        proc = subprocess.run(
            [
                "git",
                "-c",
                f"core.hooksPath={os.devnull}",
                "-c",
                "core.fsmonitor=false",
                *args,
            ],
            cwd=workspace,
            env=safe_git_env(),
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    if check and proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout).strip() or "Git command failed")
    return proc.stdout.strip()


def run_session_config(
    workspace: Path, args: tuple[str, ...], *, check: bool = True
) -> str:
    config_path = workspace / ".git" / "config"
    if config_path.is_symlink():
        raise RuntimeError("会话工作区的 .git/config 不能是符号链接")
    proc = subprocess.run(
        ["git", "config", "--file", str(config_path), *args],
        cwd=workspace,
        env=safe_git_env(),
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if check and proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout).strip() or "Git config failed")
    return proc.stdout.strip()


def session_git(workspace: Path, *args: str, check: bool = True) -> str:
    try:
        return run_session_git(workspace, args, check=check)
    except RuntimeError as exc:
        raise SessionGitError(str(exc)) from exc


def session_config(workspace: Path, *args: str, check: bool = True) -> str:
    try:
        return run_session_config(workspace, args, check=check)
    except RuntimeError as exc:
        raise SessionGitError(str(exc)) from exc


def session_exclude_file(workspace: Path) -> Path:
    if (workspace / ".git" / "config").is_symlink():
        raise SessionGitError("会话工作区的 .git/config 不能是符号链接")
    raw_path = session_git(workspace, "rev-parse", "--git-path", "info/exclude")
    exclude_file = Path(raw_path)
    if not exclude_file.is_absolute():
        exclude_file = workspace / exclude_file
    if not exclude_file.resolve().is_relative_to((workspace / ".git").resolve()):
        raise SessionGitError("会话工作区的 Git exclude 路径超出 .git 目录")
    return exclude_file


def validate_session_metadata(workspace: Path) -> None:
    session_config(workspace, "--list")
    exclude_file = session_exclude_file(workspace)
    if exclude_file.exists():
        exclude_file.read_bytes()


def configure_session_worktree(workspace: Path) -> None:
    exclude_file = session_exclude_file(workspace)
    exclude_file.parent.mkdir(parents=True, exist_ok=True)
    existing = exclude_file.read_bytes() if exclude_file.exists() else b""
    managed = (
        "\n# Blade session exclusions\n"
        ".agents/\n项目资料/\nnode_modules/\n.venv/\n__pycache__/\n"
        "dist/\nbuild/\n.next/\ncoverage/\n"
    ).encode()
    session_config(workspace, "user.name", "Blade Agent")
    session_config(workspace, "user.email", "agent@blade.local")
    if b"# Blade session exclusions" not in existing:
        exclude_file.write_bytes(existing.rstrip() + managed)


def replace_remote_refs(
    run_git: GitRunner,
    update_refs: RefUpdater,
    temp_prefix: str,
) -> None:
    source_lines = run_git(
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        f"{temp_prefix}/",
    ).splitlines()
    source_refs: dict[str, str] = {}
    for line in source_lines:
        sha, separator, ref = line.partition(" ")
        if separator:
            source_refs[ref.removeprefix(f"{temp_prefix}/")] = sha
    if "main" not in source_refs:
        raise MissingMainRefError

    current_refs = run_git(
        "for-each-ref",
        "--format=%(refname)",
        "refs/remotes/origin/",
    ).splitlines()
    desired_refs = {
        f"refs/remotes/origin/{name}": sha for name, sha in source_refs.items()
    }
    commands = ["start", "option no-deref"]
    commands.extend(f"delete {ref}" for ref in current_refs if ref not in desired_refs)
    commands.extend(f"update {ref} {sha}" for ref, sha in sorted(desired_refs.items()))
    commands.extend(("prepare", "commit"))
    update_refs("\n".join(commands) + "\n")


def delete_refs(run_git: GitRunner, prefix: str) -> None:
    refs = run_git(
        "for-each-ref",
        "--format=%(refname)",
        f"{prefix}/",
    ).splitlines()
    for ref in refs:
        run_git("update-ref", "-d", ref)


def restore_checkout(
    run_git: GitRunner,
    *,
    original_branch: str,
    original_head: str,
    target_branch: str,
    target_head: str,
) -> None:
    """Restore a previously clean checkout after preparation was rejected."""
    if not original_head:
        return
    if original_branch:
        run_git("switch", original_branch)
    else:
        run_git("switch", "--detach", original_head)

    target_ref = f"refs/heads/{target_branch}"
    if original_branch == target_branch:
        run_git("reset", "--hard", original_head)
    elif target_head:
        run_git("update-ref", target_ref, target_head)
    else:
        run_git("update-ref", "-d", target_ref)
