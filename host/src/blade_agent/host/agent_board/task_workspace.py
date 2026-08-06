"""Choose and clean up the workspace used by an agent-board task."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import secrets
import shutil
import threading
from dataclasses import asdict, dataclass
from pathlib import Path

from .git_runner import GitRunner

logger = logging.getLogger(__name__)


_REPO_LOCKS: dict[str, asyncio.Lock] = {}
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


def _repo_lock(repo_identity: str) -> asyncio.Lock:
    with _REPO_LOCKS_GUARD:
        return _REPO_LOCKS.setdefault(repo_identity, asyncio.Lock())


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


def _under_task_worktrees(path: Path) -> bool:
    parts = path.parts
    return any(
        parts[index : index + 2] == (".blade", "worktrees")
        for index in range(len(parts) - 1)
    )


def _worktree_metadata_dir(
    worktree_root: Path, user_home: Path | None
) -> Path | None:
    """Locate `<common-dir>/worktrees/<name>` from the worktree's own `.git` pointer.

    指针有三种形态都要认得：相对路径（创建后改写的）、宿主机绝对路径（历史数据），
    以及 `/root/...` 沙盒绝对路径（智能体自己修过的，也是将来 Git 操作搬进沙盒后
    的默认形态）。
    """
    try:
        text = (worktree_root / ".git").read_text(encoding="utf-8").strip()
    except OSError:
        return None
    raw = text.removeprefix("gitdir:").strip() if text.startswith("gitdir:") else ""
    if not raw:
        return None
    target = (
        _host_path(raw, user_home)
        if Path(raw).is_absolute()
        else (worktree_root / raw).resolve()
    )
    return target if target.parent.name == "worktrees" else None


def _remove_worktree_files(worktree_root: Path, *, user_home: Path | None) -> None:
    """Drop a task worktree by deleting files, never by invoking Git.

    `git worktree remove --force` 加 `prune` 做的就是删掉这两个目录。手工删有两个
    好处：服务端进程不必再为了清理去碰用户仓库（仓库内容是不可信输入，`core.
    hooksPath=/dev/null` 只挡得住 hook），以及清理不再依赖"服务端和沙盒看到的绝对
    路径一致"——启动时的孤儿扫描要遍历所有用户，那时一个沙盒都没有。
    """
    metadata = _worktree_metadata_dir(worktree_root, user_home)
    if metadata is not None and metadata.is_dir():
        shutil.rmtree(metadata, ignore_errors=True)
    # 只删平台自己创建的任务工作区：execution_json 里的脏路径不能把用户目录带走。
    if worktree_root.is_dir() and _under_task_worktrees(worktree_root):
        shutil.rmtree(worktree_root, ignore_errors=True)


async def prepare_task_workspace(
    *,
    git: GitRunner,
    user_home: Path,
    project_workspace: Path,
    visible_project_workspace: str,
    project_id: int,
    task_id: int,
) -> TaskWorkspace:
    """Use a worktree only when the repository is ready for safe parallel work."""
    repo_text = await git.run(
        project_workspace, "rev-parse", "--show-toplevel", check=False
    )
    if not repo_text:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "non_git",
            visible_project_workspace,
        )
    # Git 报的是它自己看到的路径：在沙盒里跑就是 /root 下的。
    repo_root = _host_path(repo_text, user_home)
    try:
        relative = project_workspace.resolve().relative_to(repo_root)
    except ValueError:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "outside_repo",
            visible_project_workspace,
        )

    base_commit = await git.run(repo_root, "rev-parse", "--verify", "HEAD", check=False)
    if not base_commit:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "no_head",
            visible_project_workspace,
        )
    branch = await git.run(
        repo_root, "symbolic-ref", "--quiet", "--short", "HEAD", check=False
    )
    if not branch:
        return TaskWorkspace(
            "shared_workspace", visible_project_workspace, "detached_head",
            visible_project_workspace,
        )
    status = await git.run(repo_root, "status", "--porcelain", "--untracked-files=all")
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

    common_dir_text = await git.run(repo_root, "rev-parse", "--git-common-dir")
    common_dir = (
        _host_path(common_dir_text, user_home)
        if Path(common_dir_text).is_absolute()
        else repo_root / common_dir_text
    )
    runtime_repo_root = _runtime_path(repo_root, user_home)
    runtime_common_dir = _runtime_path(common_dir, user_home)
    repo_identity = hashlib.sha256(runtime_common_dir.encode("utf-8")).hexdigest()
    short_id = base64.b32encode(secrets.token_bytes(5)).decode("ascii").lower()[:8]
    worktree_root = (
        user_home / ".blade" / "worktrees" / str(project_id) / short_id
    )
    task_branch = f"blade/task/{task_id}-{short_id}"
    worktree_root.parent.mkdir(parents=True, exist_ok=True)
    async with _repo_lock(repo_identity):
        await git.run(
            repo_root,
            "worktree",
            "add",
            "-b",
            task_branch,
            git.path(worktree_root),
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


async def validate_task_handoff(
    workspace: TaskWorkspace, *, git: GitRunner, user_home: Path | None = None
) -> str | None:
    """Return an actionable submit_result error, or None when handoff is ready."""
    if workspace.mode != "git_worktree":
        return None
    worktree = _host_path(workspace.worktree_root, user_home)
    if await git.run(worktree, "status", "--porcelain", "--untracked-files=all"):
        return (
            "当前任务工作区还有未提交的修改。请先检查修改并提交到当前任务分支，"
            "再调用 submit_result。"
        )
    current_branch = await git.run(
        worktree,
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
        check=False,
    )
    branch_head = await git.run(
        worktree,
        "rev-parse",
        "--verify",
        workspace.branch,
        check=False,
    )
    current_head = await git.run(worktree, "rev-parse", "HEAD", check=False)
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


async def enrich_task_handoff(
    workspace: TaskWorkspace, *, git: GitRunner, user_home: Path | None = None
) -> TaskWorkspace:
    if workspace.mode != "git_worktree":
        return workspace
    worktree = _host_path(workspace.worktree_root, user_home)
    head = await git.run(worktree, "rev-parse", "HEAD")
    data = asdict(workspace)
    data["head_sha"] = head
    data["commit_count"] = int(
        await git.run(
            worktree,
            "rev-list",
            "--count",
            f"{workspace.base_sha}..{head}",
        )
    )
    data["diffstat"] = await git.run(
        worktree,
        "diff",
        "--stat",
        f"{workspace.base_sha}..{head}",
    )
    repo_root = _host_path(workspace.repo_root, user_home)
    target_head = await git.run(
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
    # 清理只删文件，不碰仓库状态，所以不需要和 worktree 创建互斥。
    _remove_worktree_files(
        _host_path(workspace.worktree_root, user_home), user_home=user_home
    )


def task_workspace_is_registered(
    workspace: TaskWorkspace, *, user_home: Path
) -> bool:
    if workspace.mode != "git_worktree":
        return False
    worktree_root = _host_path(workspace.worktree_root, user_home)
    if not worktree_root.is_dir():
        return False
    metadata = _worktree_metadata_dir(worktree_root, user_home)
    return metadata is not None and metadata.is_dir()


async def reopen_task_workspace(
    workspace: TaskWorkspace, *, git: GitRunner, user_home: Path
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
    branch_head = await git.run(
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
    async with _repo_lock(workspace.repo_identity or str(repo_root.resolve())):
        await git.run(
            repo_root, "worktree", "add", git.path(worktree_root), branch
        )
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
        # sessions/ 是历史版本前台会话的独立工作区（功能已下线），
        # 里面可能有未合并的用户修改，绝不能当孤儿删掉。
        if child.name == _SESSION_WORKTREE_DIR_NAME:
            continue
        resolved = child.resolve()
        if not child.is_dir() or resolved in known:
            continue
        _remove_worktree_files(resolved, user_home=user_home)
        cleaned += 1
    return cleaned
