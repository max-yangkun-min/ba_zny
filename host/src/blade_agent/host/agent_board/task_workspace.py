"""Choose and clean up the workspace used by an agent-board task."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import secrets
import shutil
import subprocess
import threading
from dataclasses import asdict, dataclass
from pathlib import Path

logger = logging.getLogger(__name__)


_REPO_LOCKS: dict[str, threading.Lock] = {}
_REPO_LOCKS_GUARD = threading.Lock()
_CONFLICT_STATUSES = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}
_SESSION_WORKTREE_DIR_NAME = "sessions"


@dataclass(frozen=True)
class TaskWorkspace:
    mode: str
    workspace_path: str
    serial_reason: str
    project_workspace_path: str = ""
    repo_root: str = ""
    worktree_root: str = ""
    branch: str = ""
    target_branch: str = ""
    target_head_sha: str = ""
    target_branch_changed: bool = False
    base_sha: str = ""
    head_sha: str = ""
    short_id: str = ""
    repo_identity: str = ""
    commit_count: int = 0
    diffstat: str = ""
    changes_already_applied: bool = True

    def to_json(self) -> str:
        return json.dumps(asdict(self), ensure_ascii=False)

    @classmethod
    def from_json(cls, value: str) -> TaskWorkspace:
        data = json.loads(value or "{}")
        return cls(
            mode=str(data.get("mode") or "shared_workspace"),
            workspace_path=str(data.get("workspace_path") or ""),
            serial_reason=str(data.get("serial_reason") or ""),
            project_workspace_path=str(data.get("project_workspace_path") or ""),
            repo_root=str(data.get("repo_root") or ""),
            worktree_root=str(data.get("worktree_root") or ""),
            branch=str(data.get("branch") or ""),
            target_branch=str(data.get("target_branch") or ""),
            target_head_sha=str(data.get("target_head_sha") or ""),
            target_branch_changed=bool(data.get("target_branch_changed", False)),
            base_sha=str(data.get("base_sha") or ""),
            head_sha=str(data.get("head_sha") or ""),
            short_id=str(data.get("short_id") or ""),
            repo_identity=str(data.get("repo_identity") or ""),
            commit_count=int(data.get("commit_count") or 0),
            diffstat=str(data.get("diffstat") or ""),
            changes_already_applied=bool(data.get("changes_already_applied", True)),
        )


def _git(cwd: Path, *args: str, check: bool = True) -> str:
    # 平台侧的仓库维护操作一律不执行仓库自带的钩子：钩子由项目内容决定，
    # 不能在服务端进程里运行（`worktree add` 也会触发 post-checkout）。
    try:
        result = subprocess.run(
            ["git", "-C", str(cwd), "-c", "core.hooksPath=/dev/null", *args],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        # 超时按普通 Git 失败处理，调用方的错误分支才能接住并做清理。
        raise RuntimeError("Git 操作超时，请稍后重试") from exc
    if check and result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or "Git 操作失败"
        raise RuntimeError(detail)
    return result.stdout.strip() if result.returncode == 0 else ""


def _repo_lock(repo_identity: str) -> threading.Lock:
    with _REPO_LOCKS_GUARD:
        return _REPO_LOCKS.setdefault(repo_identity, threading.Lock())


def _runtime_path(host_path: Path, user_home: Path) -> str:
    resolved = host_path.resolve()
    try:
        relative = resolved.relative_to(user_home.resolve())
    except ValueError:
        return str(resolved)
    return "/root" if relative == Path(".") else f"/root/{relative.as_posix()}"


def _host_path(runtime_path: str, user_home: Path | None) -> Path:
    if user_home is not None and (
        runtime_path == "/root" or runtime_path.startswith("/root/")
    ):
        relative = runtime_path.removeprefix("/root").lstrip("/")
        return (user_home / relative).resolve()
    return Path(runtime_path).resolve()


def prepare_task_workspace(
    *,
    user_home: Path,
    project_workspace: Path,
    visible_project_workspace: str,
    project_id: int,
    task_id: int,
) -> TaskWorkspace:
    """Use a worktree only when the repository is ready for safe parallel work."""
    repo_text = _git(project_workspace, "rev-parse", "--show-toplevel", check=False)
    if not repo_text:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "non_git",
            visible_project_workspace,
        )
    repo_root = Path(repo_text).resolve()
    try:
        relative = project_workspace.resolve().relative_to(repo_root)
    except ValueError:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "outside_repo",
            visible_project_workspace,
        )

    base_commit = _git(repo_root, "rev-parse", "--verify", "HEAD", check=False)
    if not base_commit:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "no_head",
            visible_project_workspace,
        )
    branch = _git(repo_root, "symbolic-ref", "--quiet", "--short", "HEAD", check=False)
    if not branch:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "detached_head",
            visible_project_workspace,
        )
    status = _git(repo_root, "status", "--porcelain", "--untracked-files=all")
    if status:
        reason = (
            "conflict"
            if any(line[:2] in _CONFLICT_STATUSES for line in status.splitlines())
            else "dirty"
        )
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, reason,
            visible_project_workspace,
        )

    common_dir_text = _git(repo_root, "rev-parse", "--git-common-dir")
    common_dir = Path(common_dir_text)
    if not common_dir.is_absolute():
        common_dir = repo_root / common_dir
    runtime_repo_root = _runtime_path(repo_root, user_home)
    runtime_common_dir = _runtime_path(common_dir, user_home)
    repo_identity = hashlib.sha256(runtime_common_dir.encode("utf-8")).hexdigest()
    short_id = base64.b32encode(secrets.token_bytes(5)).decode("ascii").lower()[:8]
    worktree_root = (
        user_home / ".blade" / "worktrees" / str(project_id) / short_id
    )
    task_branch = f"blade/task/{task_id}-{short_id}"
    worktree_root.parent.mkdir(parents=True, exist_ok=True)
    with _repo_lock(repo_identity):
        _git(
            repo_root,
            "worktree",
            "add",
            "-b",
            task_branch,
            str(worktree_root),
            base_commit,
        )
    visible_root = f"/root/.blade/worktrees/{project_id}/{short_id}"
    visible_workspace = (
        visible_root if relative == Path(".") else f"{visible_root}/{relative.as_posix()}"
    )
    return TaskWorkspace(
        mode="git_worktree",
        workspace_path=visible_workspace,
        serial_reason="",
        project_workspace_path=visible_project_workspace,
        repo_root=runtime_repo_root,
        worktree_root=visible_root,
        branch=task_branch,
        target_branch=branch,
        base_sha=base_commit,
        short_id=short_id,
        repo_identity=repo_identity,
        changes_already_applied=False,
    )


def prepare_session_worktree(
    *,
    user_home: Path,
    project_workspace: Path,
    visible_project_workspace: str,
    project_id: int,
    session_id: str,
) -> TaskWorkspace:
    """Create an isolated Git worktree for a foreground project session."""
    repo_text = _git(project_workspace, "rev-parse", "--show-toplevel", check=False)
    if not repo_text:
        raise RuntimeError("当前项目没有使用 Git，不能创建独立工作区")
    repo_root = Path(repo_text).resolve()
    try:
        relative = project_workspace.resolve().relative_to(repo_root)
    except ValueError as exc:
        raise RuntimeError("项目文件夹不在 Git 仓库内") from exc
    base_commit = _git(repo_root, "rev-parse", "--verify", "HEAD", check=False)
    if not base_commit:
        raise RuntimeError("Git 仓库还没有提交，不能创建独立工作区")

    common_dir_text = _git(repo_root, "rev-parse", "--git-common-dir")
    common_dir = Path(common_dir_text)
    if not common_dir.is_absolute():
        common_dir = (repo_root / common_dir).resolve()
    repo_identity = hashlib.sha256(
        _runtime_path(common_dir, user_home).encode("utf-8")
    ).hexdigest()
    short_id = base64.b32encode(secrets.token_bytes(5)).decode("ascii").lower()[:8]
    worktree_root = (
        user_home
        / ".blade"
        / "worktrees"
        / str(project_id)
        / _SESSION_WORKTREE_DIR_NAME
        / short_id
    )
    safe_session_id = "".join(
        character if character.isalnum() or character in "-_" else "-"
        for character in session_id
    )[:48]
    branch = f"blade/session/{safe_session_id}-{short_id}"
    worktree_root.parent.mkdir(parents=True, exist_ok=True)
    with _repo_lock(repo_identity):
        try:
            _git(
                repo_root,
                "worktree",
                "add",
                "-b",
                branch,
                str(worktree_root),
                base_commit,
            )
        except RuntimeError:
            # 创建失败（含超时被杀）时 Git 可能已经写了一半：目录、注册项和
            # 分支都要收干净，否则每次重试都留下一个残缺工作区。
            _discard_partial_worktree(repo_root, worktree_root, branch)
            raise
    visible_root = f"/root/.blade/worktrees/{project_id}/sessions/{short_id}"
    visible_workspace = (
        visible_root if relative == Path(".") else f"{visible_root}/{relative.as_posix()}"
    )
    return TaskWorkspace(
        mode="git_worktree",
        workspace_path=visible_workspace,
        serial_reason="",
        project_workspace_path=visible_project_workspace,
        repo_root=_runtime_path(repo_root, user_home),
        worktree_root=visible_root,
        branch=branch,
        base_sha=base_commit,
        short_id=short_id,
        repo_identity=repo_identity,
        changes_already_applied=False,
    )


class WorktreeChangesAtRisk(RuntimeError):
    """Raised when pending edits cannot be saved, so removal must not continue."""


def _snapshot_dirty_worktree(worktree_root: Path) -> bool:
    """Commit pending edits onto the retained branch so removal never loses work.

    Returns False when edits are still uncommitted, so the caller keeps the
    directory instead of deleting work that cannot be recovered. Repository
    hooks and signing stay off: they are project-controlled programs and must
    not run in the server process.
    """
    if not worktree_root.exists():
        return True
    if not _git(worktree_root, "status", "--porcelain", "--untracked-files=all"):
        return True
    _git(worktree_root, "add", "--all", check=False)
    _git(
        worktree_root,
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Blade",
        "-c",
        "user.email=blade@localhost",
        "commit",
        "--no-verify",
        "--no-gpg-sign",
        "-m",
        "保存移除对话前的未提交修改",
        check=False,
    )
    return not _git(worktree_root, "status", "--porcelain", "--untracked-files=all")


def _discard_partial_worktree(repo_root: Path, worktree_root: Path, branch: str) -> None:
    """Clean up a worktree whose creation failed halfway."""
    _git(
        repo_root,
        "worktree",
        "remove",
        "--force",
        "--force",
        str(worktree_root),
        check=False,
    )
    _git(repo_root, "worktree", "prune", check=False)
    if worktree_root.exists():
        shutil.rmtree(worktree_root, ignore_errors=True)
    _git(repo_root, "branch", "-D", branch, check=False)


def _session_worktree_root(
    workspace_path: str,
    *,
    project_id: int,
    user_home: Path,
) -> Path | None:
    """Resolve the platform-created worktree root, or None for other workspaces."""
    prefix = f"/root/.blade/worktrees/{project_id}/sessions/"
    if not workspace_path.startswith(prefix):
        return None
    short_id = workspace_path.removeprefix(prefix).split("/", 1)[0]
    if not short_id:
        return None
    worktree_root = (
        user_home
        / ".blade"
        / "worktrees"
        / str(project_id)
        / _SESSION_WORKTREE_DIR_NAME
        / short_id
    ).resolve()
    allowed_parent = (
        user_home / ".blade" / "worktrees" / str(project_id) / _SESSION_WORKTREE_DIR_NAME
    ).resolve()
    if not worktree_root.is_relative_to(allowed_parent):
        return None
    return worktree_root


def is_platform_session_worktree(workspace_path: str, *, project_id: int) -> bool:
    """Whether this workspace is a worktree the platform created for a session."""
    return workspace_path.startswith(f"/root/.blade/worktrees/{project_id}/sessions/")


def preserve_session_worktree_changes(
    workspace_path: str,
    *,
    project_id: int,
    user_home: Path,
) -> None:
    """Commit pending edits so a later removal cannot lose them.

    Callers that remove several worktrees run this for all of them first, so a
    worktree that cannot be saved stops the whole operation before anything is
    deleted.
    """
    worktree_root = _session_worktree_root(
        workspace_path, project_id=project_id, user_home=user_home
    )
    if worktree_root is None:
        return
    if _snapshot_dirty_worktree(worktree_root):
        return
    logger.warning(
        "keep session worktree: uncommitted changes could not be saved: %s",
        worktree_root,
    )
    raise WorktreeChangesAtRisk(
        "这个对话的独立工作区还有未提交的修改，系统无法自动保存，"
        "请先在对话里提交这些修改再移除。"
    )


def cleanup_session_worktree(
    workspace_path: str,
    *,
    project_id: int,
    project_workspace: Path,
    user_home: Path,
) -> bool:
    """Remove a platform-created foreground-session worktree, keeping its branch."""
    worktree_root = _session_worktree_root(
        workspace_path, project_id=project_id, user_home=user_home
    )
    if worktree_root is None:
        return False
    repo_text = _git(project_workspace, "rev-parse", "--show-toplevel", check=False)
    if not repo_text:
        return False
    repo_root = Path(repo_text).resolve()
    preserve_session_worktree_changes(
        workspace_path, project_id=project_id, user_home=user_home
    )
    # 双 --force 才能移除被 lock 的 worktree，否则注册项会留在仓库里。
    _git(
        repo_root,
        "worktree",
        "remove",
        "--force",
        "--force",
        str(worktree_root),
        check=False,
    )
    _git(repo_root, "worktree", "prune", check=False)
    if worktree_root.exists():
        shutil.rmtree(worktree_root)
    return True


def validate_task_handoff(
    workspace: TaskWorkspace, *, user_home: Path | None = None
) -> str | None:
    """Return an actionable submit_result error, or None when handoff is ready."""
    if workspace.mode != "git_worktree":
        return None
    worktree = _host_path(workspace.worktree_root, user_home)
    if _git(worktree, "status", "--porcelain", "--untracked-files=all"):
        return (
            "当前任务工作区还有未提交的修改。请先检查修改并提交到当前任务分支，"
            "再调用 submit_result。"
        )
    current_branch = _git(
        worktree,
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
        check=False,
    )
    branch_head = _git(
        worktree,
        "rev-parse",
        "--verify",
        workspace.branch,
        check=False,
    )
    current_head = _git(worktree, "rev-parse", "HEAD", check=False)
    if (
        not workspace.branch
        or current_branch != workspace.branch
        or not branch_head
        or branch_head != current_head
    ):
        return (
            f"当前任务工作区不在任务分支 {workspace.branch} 上。"
            "请把修改提交或合并到该任务分支并切回该分支，"
            "再调用 submit_result。"
        )
    return None


def enrich_task_handoff(
    workspace: TaskWorkspace, *, user_home: Path | None = None
) -> TaskWorkspace:
    if workspace.mode != "git_worktree":
        return workspace
    worktree = _host_path(workspace.worktree_root, user_home)
    head = _git(worktree, "rev-parse", "HEAD")
    data = asdict(workspace)
    data["head_sha"] = head
    data["commit_count"] = int(
        _git(
            worktree,
            "rev-list",
            "--count",
            f"{workspace.base_sha}..{head}",
        )
    )
    data["diffstat"] = _git(
        worktree,
        "diff",
        "--stat",
        f"{workspace.base_sha}..{head}",
    )
    repo_root = _host_path(workspace.repo_root, user_home)
    target_head = _git(
        repo_root,
        "rev-parse",
        "--verify",
        f"refs/heads/{workspace.target_branch}",
        check=False,
    )
    data["target_head_sha"] = target_head
    data["target_branch_changed"] = target_head != workspace.base_sha
    return TaskWorkspace(**data)


def cleanup_task_workspace(
    workspace: TaskWorkspace, *, user_home: Path | None = None
) -> None:
    """Remove only the temporary worktree; keep its branch for the parent agent."""
    if workspace.mode != "git_worktree" or not workspace.worktree_root:
        return
    repo_root = _host_path(workspace.repo_root, user_home)
    worktree_root = _host_path(workspace.worktree_root, user_home)
    with _repo_lock(workspace.repo_identity or str(repo_root.resolve())):
        _git(
            repo_root,
            "worktree",
            "remove",
            "--force",
            str(worktree_root),
            check=False,
        )
        _git(repo_root, "worktree", "prune", check=False)
    if (
        user_home is not None
        and worktree_root.exists()
        and worktree_root.is_relative_to(
            (user_home / ".blade" / "worktrees").resolve()
        )
    ):
        shutil.rmtree(worktree_root)


def task_workspace_is_registered(
    workspace: TaskWorkspace, *, user_home: Path
) -> bool:
    if workspace.mode != "git_worktree":
        return False
    repo_root = _host_path(workspace.repo_root, user_home)
    worktree_root = _host_path(workspace.worktree_root, user_home)
    if not repo_root.is_dir() or not worktree_root.is_dir():
        return False
    listing = _git(repo_root, "worktree", "list", "--porcelain", check=False)
    registered = {
        Path(line.removeprefix("worktree ")).resolve()
        for line in listing.splitlines()
        if line.startswith("worktree ")
    }
    return worktree_root in registered


def reopen_task_workspace(
    workspace: TaskWorkspace, *, user_home: Path
) -> TaskWorkspace:
    """Recreate a cleaned task worktree from its retained task branch."""
    if workspace.mode != "git_worktree":
        return workspace
    repo_root = _host_path(workspace.repo_root, user_home)
    worktree_root = _host_path(workspace.worktree_root, user_home)
    branch = workspace.branch.strip()
    if not repo_root.is_dir() or not branch:
        raise RuntimeError("原任务分支不可用，无法继续返工")
    if worktree_root.exists():
        raise RuntimeError("原任务工作区状态异常，无法继续返工")
    branch_head = _git(
        repo_root,
        "rev-parse",
        "--verify",
        branch,
        check=False,
    )
    if not branch_head:
        raise RuntimeError("原任务分支已不存在，无法继续返工")
    if workspace.head_sha and branch_head != workspace.head_sha:
        raise RuntimeError("原任务分支已发生变化，请由主智能体确认后再返工")
    worktree_root.parent.mkdir(parents=True, exist_ok=True)
    with _repo_lock(workspace.repo_identity or str(repo_root.resolve())):
        _git(repo_root, "worktree", "add", str(worktree_root), branch)
    return workspace


def cleanup_orphan_task_worktrees(
    *,
    user_home: Path,
    project_id: int,
    known_worktree_roots: set[str],
) -> int:
    """Remove task worktrees that were created before their DB record was saved."""
    parent = (user_home / ".blade" / "worktrees" / str(project_id)).resolve()
    if not parent.is_dir():
        return 0
    known = {
        _host_path(path, user_home).resolve()
        for path in known_worktree_roots
        if path
    }
    cleaned = 0
    for child in parent.iterdir():
        # sessions/ 放的是前台会话的独立工作区，不是任务工作区，绝不能当孤儿删掉。
        if child.name == _SESSION_WORKTREE_DIR_NAME:
            continue
        resolved = child.resolve()
        if not child.is_dir() or resolved in known:
            continue
        common_text = _git(child, "rev-parse", "--git-common-dir", check=False)
        if common_text:
            common = Path(common_text)
            if not common.is_absolute():
                common = (child / common).resolve()
            repo_root = common.parent if common.name == ".git" else common
            _git(
                repo_root,
                "worktree",
                "remove",
                "--force",
                str(child),
                check=False,
            )
            _git(repo_root, "worktree", "prune", check=False)
        if child.exists():
            shutil.rmtree(child)
        cleaned += 1
    return cleaned
