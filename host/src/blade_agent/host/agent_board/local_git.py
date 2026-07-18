"""Local Git repository primitives for Agent Board projects."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path


_TASK_BRANCH_RE = re.compile(r"^task/(?P<task_id>[1-9][0-9]*)$")
_TASK_REF_RE = re.compile(r"^refs/heads/task/(?P<task_id>[1-9][0-9]*)$")
_IMPORTED_TASK_REF_PREFIX = "refs/blade/imported/heads/task/"
_ZERO_OID = "0" * 40
_PROJECT_LOCKS: dict[Path, threading.RLock] = {}
_PROJECT_LOCKS_GUARD = threading.Lock()


class LocalGitError(RuntimeError):
    """A deterministic local Git operation failed."""


@dataclass(frozen=True)
class ChangeRevision:
    branch: str
    base_sha: str
    head_sha: str
    revision: int = 1


@dataclass(frozen=True)
class MaterializeResult:
    state: str
    head_sha: str = ""
    message: str = ""


@dataclass(frozen=True)
class RepositoryMigrationResult:
    default_branch: str
    default_sha: str
    ref_count: int
    created: bool


def task_branch(task_id: int) -> str:
    if task_id <= 0:
        raise ValueError("task_id must be positive")
    return f"task/{task_id}"


def revision_ref(task_id: int, revision: int) -> str:
    if task_id <= 0 or revision <= 0:
        raise ValueError("task_id and revision must be positive")
    return f"refs/blade/revisions/task/{task_id}/{revision}"


def canonical_repo_path(user_home: Path, project_id: int) -> Path:
    if project_id <= 0:
        raise ValueError("project_id must be positive")
    return user_home.resolve() / "projects" / ".repos" / f"p-{project_id}.git"


def container_repo_url(project_id: int) -> str:
    if project_id <= 0:
        raise ValueError("project_id must be positive")
    return f"file:///root/projects/.repos/p-{project_id}.git"


def _project_lock(repo_path: Path) -> threading.RLock:
    key = repo_path.resolve()
    with _PROJECT_LOCKS_GUARD:
        return _PROJECT_LOCKS.setdefault(key, threading.RLock())


class LocalProjectRepository:
    """Manage one canonical bare repo and its visible main worktree."""

    def __init__(self, repo_path: Path, project_root: Path, project_id: int) -> None:
        if project_id <= 0:
            raise ValueError("project_id must be positive")
        self.repo_path = repo_path.resolve()
        self.project_root = project_root.resolve()
        self.project_id = project_id

    @classmethod
    def for_project(
        cls, user_home: Path, project_root: Path, project_id: int
    ) -> LocalProjectRepository:
        return cls(canonical_repo_path(user_home, project_id), project_root, project_id)

    @property
    def file_url(self) -> str:
        return self.repo_path.as_uri()

    @property
    def container_url(self) -> str:
        return container_repo_url(self.project_id)

    @property
    def event_dir(self) -> Path:
        return self.repo_path.parent / ".events" / f"p-{self.project_id}"

    def exists(self) -> bool:
        return (self.repo_path / "HEAD").is_file() and (
            self.repo_path / "objects"
        ).is_dir()

    def bootstrap(self, include_dir: Path | None = None) -> dict[str, str]:
        """Create the bare repo and turn the existing project directory into main."""
        with _project_lock(self.repo_path):
            self.project_root.mkdir(parents=True, exist_ok=True)
            self.repo_path.parent.mkdir(parents=True, exist_ok=True)
            created = not self.exists()
            if created:
                self._git(
                    "init",
                    "--bare",
                    "--initial-branch=main",
                    str(self.repo_path),
                    git_dir=False,
                )
            self._git("config", "core.logAllRefUpdates", "always")
            self._install_hooks()

            if include_dir is not None:
                self._merge_include_dir(include_dir.resolve())

            if not (self.project_root / ".git").exists():
                self._worktree_git("init", "--initial-branch=main")
            self._configure_worktree()

            remote_main = self.resolve_ref("refs/heads/main", required=False)
            local_head = self._worktree_ref("HEAD", required=False)
            if not local_head:
                self._commit_current_files(allow_empty=True)
                local_head = self._worktree_ref("HEAD")
            elif self._worktree_dirty():
                self._commit_current_files(allow_empty=False)
                local_head = self._worktree_ref("HEAD")

            self._ensure_origin()
            if not remote_main:
                self._worktree_git("branch", "-M", "main")
                self._worktree_git("push", "-u", "origin", "main")
            elif local_head == remote_main:
                self._worktree_git("branch", "-M", "main")
                self._worktree_git(
                    "branch", "--set-upstream-to", "origin/main", check=False
                )
            elif self.is_ancestor(remote_main, local_head, worktree=True):
                self._worktree_git("branch", "-M", "main")
                self._worktree_git("push", "-u", "origin", "main")
            elif self.is_ancestor(local_head, remote_main, worktree=True):
                self._worktree_git("branch", "-M", "main")
                self._worktree_git("reset", "--hard", remote_main)
                self._worktree_git(
                    "branch", "--set-upstream-to", "origin/main", check=False
                )
            else:
                raise LocalGitError(
                    "项目目录历史与本地代码源已分叉；请先选择保留哪一份历史"
                )

            main_sha = self.resolve_ref("refs/heads/main")
            return {
                "repo_path": str(self.repo_path),
                "repo_url": self.container_url,
                "default_branch": "main",
                "main_sha": main_sha,
                "created": str(created).lower(),
            }

    def migrate_from(
        self, source_url: str, *, env: dict[str, str] | None = None
    ) -> RepositoryMigrationResult:
        """Mirror Gitea heads/tags into the canonical bare repository."""
        source_url = source_url.strip()
        if not source_url:
            raise LocalGitError("缺少 Gitea 仓库地址")
        with _project_lock(self.repo_path):
            self.repo_path.parent.mkdir(parents=True, exist_ok=True)
            source_refs = self._remote_refs(source_url, env=env)
            default_branch, default_sha = self._remote_default_branch(
                source_url, source_refs, env=env
            )
            temp_path = Path(
                tempfile.mkdtemp(
                    prefix=f".p-{self.project_id}.git.migrate-",
                    dir=self.repo_path.parent,
                )
            )
            temp_repo = LocalProjectRepository(
                temp_path, self.project_root, self.project_id
            )
            created = not self.exists()
            try:
                temp_repo._git(
                    "init",
                    "--bare",
                    f"--initial-branch={default_branch}",
                    str(temp_path),
                    git_dir=False,
                )
                temp_repo._fetch_mirror(source_url, env=env)
                temp_repo._finish_migration(
                    source_url, source_refs, default_branch, default_sha
                )
                if created:
                    os.replace(temp_path, self.repo_path)
                else:
                    recorded_source = self._git(
                        "config", "--get", "blade.migrationSource", check=False
                    ).strip()
                    if recorded_source != source_url:
                        raise LocalGitError(
                            "本地代码库已存在且不是本项目的迁移产物，未执行覆盖"
                        )
                    self._git(
                        "fetch",
                        "--atomic",
                        "--prune",
                        "--force",
                        temp_path.as_uri(),
                        "+refs/heads/*:refs/heads/*",
                        "+refs/tags/*:refs/tags/*",
                        "+refs/blade/imported/heads/*:refs/blade/imported/heads/*",
                    )
                    self._finish_migration(
                        source_url, source_refs, default_branch, default_sha
                    )
            finally:
                if temp_path.exists():
                    shutil.rmtree(temp_path)
            return RepositoryMigrationResult(
                default_branch="main",
                default_sha=default_sha,
                ref_count=len(source_refs),
                created=created,
            )

    def worktree_dirty(self) -> bool:
        if not (self.project_root / ".git").exists():
            raise LocalGitError("项目工作目录不是 Git 工作树")
        return self._worktree_dirty()

    def worktree_origin(self) -> str:
        return self._worktree_git(
            "remote", "get-url", "origin", check=False
        ).strip()

    def worktree_head(self) -> str:
        if not (self.project_root / ".git").exists():
            raise LocalGitError("项目工作目录不是 Git 工作树")
        return self._worktree_ref("HEAD")

    def set_worktree_origin(self, repo_url: str) -> None:
        current = self.worktree_origin()
        if current:
            self._worktree_git("remote", "set-url", "origin", repo_url)
        else:
            self._worktree_git("remote", "add", "origin", repo_url)

    def record_revision(self, task_id: int, revision: int = 1) -> ChangeRevision:
        with _project_lock(self.repo_path):
            branch = task_branch(task_id)
            head = self.resolve_ref(f"refs/heads/{branch}")
            main = self.resolve_ref("refs/heads/main")
            base = self._git("merge-base", main, head).strip()
            ahead = int(self._git("rev-list", "--count", f"{main}..{head}").strip())
            if ahead <= 0:
                raise LocalGitError("任务分支没有可交付的新提交")
            self.anchor_revision(task_id, revision, head)
        return ChangeRevision(
            branch=branch, base_sha=base, head_sha=head, revision=revision
        )

    def anchor_revision(self, task_id: int, revision: int, head_sha: str) -> str:
        """Keep a frozen revision reachable even if its task branch moves."""
        frozen_ref = revision_ref(task_id, revision)
        with _project_lock(self.repo_path):
            self._verify_commit(head_sha)
            existing = self.resolve_ref(frozen_ref, required=False)
            if existing and existing != head_sha:
                raise LocalGitError("冻结 revision 已指向另一个提交")
            if not existing:
                self._git("update-ref", frozen_ref, head_sha, _ZERO_OID)
        return frozen_ref

    def publish_staged_changes(self, task_id: int, message: str) -> ChangeRevision:
        """Publish the visible worktree's staged patch on a new task branch."""
        branch = task_branch(task_id)
        with _project_lock(self.repo_path):
            unstaged = self._run_git(
                ["diff", "--quiet", "--ignore-submodules"],
                cwd=self.project_root,
                git_dir=False,
                check=False,
            )
            if unstaged.returncode == 1:
                raise LocalGitError(
                    "项目中还有未暂存的已跟踪文件修改；请先暂存或还原后再发布"
                )
            if unstaged.returncode != 0:
                raise LocalGitError(
                    (unstaged.stderr or unstaged.stdout).strip() or "检查未暂存修改失败"
                )
            patch_proc = self._run_git(
                ["diff", "--cached", "--binary", "HEAD"],
                cwd=self.project_root,
                git_dir=False,
                text=False,
            )
            patch = patch_proc.stdout
            if not patch:
                raise LocalGitError("没有已暂存的变更，请先添加变更")
            if self.resolve_ref(f"refs/heads/{branch}", required=False):
                raise LocalGitError("任务分支已经存在")
            with tempfile.TemporaryDirectory(prefix="blade-web-change-") as raw_tmp:
                clone = Path(raw_tmp) / "worktree"
                self._git("clone", self.file_url, str(clone), git_dir=False)
                self._run_git(
                    ["config", "user.name", "Blade Web Editor"],
                    cwd=clone,
                    git_dir=False,
                )
                self._run_git(
                    ["config", "user.email", "web-editor@blade.local"],
                    cwd=clone,
                    git_dir=False,
                )
                self._run_git(
                    ["switch", "-c", branch, "origin/main"],
                    cwd=clone,
                    git_dir=False,
                )
                self._run_git(
                    ["apply", "--index", "--binary", "-"],
                    cwd=clone,
                    git_dir=False,
                    input_data=patch,
                    text=False,
                )
                self._run_git(["commit", "-m", message], cwd=clone, git_dir=False)
                self._run_git(
                    ["push", "origin", f"HEAD:{branch}"],
                    cwd=clone,
                    git_dir=False,
                )
            self._worktree_git("reset", "--hard", "HEAD")
        return self.record_revision(task_id)

    def list_task_branches(self) -> dict[int, str]:
        output = self._git(
            "for-each-ref",
            "--format=%(refname:short) %(objectname)",
            "refs/heads/task/",
        )
        result: dict[int, str] = {}
        for line in output.splitlines():
            branch, _, sha = line.partition(" ")
            match = _TASK_BRANCH_RE.fullmatch(branch.strip())
            if match and sha.strip():
                result[int(match.group("task_id"))] = sha.strip()
        return result

    def resolve_ref(self, ref: str, *, required: bool = True) -> str:
        result = self._git("rev-parse", "--verify", ref, check=False).strip()
        if not result and required:
            raise LocalGitError(f"Git ref 不存在: {ref}")
        return result

    def is_ancestor(
        self, ancestor: str, descendant: str, *, worktree: bool = False
    ) -> bool:
        if not ancestor or not descendant:
            return False
        proc = self._run_git(
            ["merge-base", "--is-ancestor", ancestor, descendant],
            cwd=self.project_root if worktree else None,
            git_dir=not worktree,
            check=False,
        )
        return proc.returncode == 0

    def mergeability(self, base_sha: str, head_sha: str) -> str:
        self._verify_commit(base_sha)
        self._verify_commit(head_sha)
        with tempfile.TemporaryDirectory(prefix="blade-merge-tree-") as raw_tmp:
            object_dir = Path(raw_tmp) / "objects"
            object_dir.mkdir()
            env = os.environ.copy()
            env["GIT_OBJECT_DIRECTORY"] = str(object_dir)
            env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = str(self.repo_path / "objects")
            proc = self._run_git(
                ["merge-tree", "--write-tree", base_sha, head_sha],
                env=env,
                check=False,
            )
        if proc.returncode == 0:
            return "clean"
        if proc.returncode == 1:
            return "conflict"
        return "unknown"

    def diff(self, base_sha: str, head_sha: str) -> str:
        self._verify_commit(base_sha)
        self._verify_commit(head_sha)
        return self._git(
            "diff", "--no-ext-diff", "--find-renames", f"{base_sha}..{head_sha}"
        )

    def commits(self, base_sha: str, head_sha: str) -> list[dict[str, str]]:
        self._verify_commit(base_sha)
        self._verify_commit(head_sha)
        output = self._git(
            "log",
            "--reverse",
            "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s",
            f"{base_sha}..{head_sha}",
        )
        commits: list[dict[str, str]] = []
        for line in output.splitlines():
            parts = line.split("\x1f", 4)
            if len(parts) == 5:
                commits.append(
                    {
                        "sha": parts[0],
                        "author_name": parts[1],
                        "author_email": parts[2],
                        "created_at": parts[3],
                        "message": parts[4],
                    }
                )
        return commits

    def archive_and_delete_branch(self, task_id: int, expected_head: str) -> str:
        branch_ref = f"refs/heads/{task_branch(task_id)}"
        archive_ref = f"refs/blade/closed/task/{task_id}"
        with _project_lock(self.repo_path):
            current = self.resolve_ref(branch_ref, required=False)
            archived = self.resolve_ref(archive_ref, required=False)
            if not current and archived == expected_head:
                return archive_ref
            if not current:
                raise LocalGitError("任务分支不存在")
            if current != expected_head:
                raise LocalGitError("任务分支已更新，请刷新后再关闭")
            self._git("update-ref", archive_ref, current)
            self._git("update-ref", "-d", branch_ref, current)
        return archive_ref

    def restore_branch(self, task_id: int) -> str:
        branch_ref = f"refs/heads/{task_branch(task_id)}"
        archive_ref = f"refs/blade/closed/task/{task_id}"
        with _project_lock(self.repo_path):
            current = self.resolve_ref(branch_ref, required=False)
            if current:
                return current
            head = self.resolve_ref(archive_ref)
            self._git("update-ref", branch_ref, head, _ZERO_OID)
        return head

    def materialize(self) -> MaterializeResult:
        if not self.exists():
            return MaterializeResult("missing", message="本地代码源尚未初始化")
        main_sha = self.resolve_ref("refs/heads/main")
        if not self.project_root.exists():
            self.project_root.parent.mkdir(parents=True, exist_ok=True)
            self._git("clone", self.file_url, str(self.project_root), git_dir=False)
            return MaterializeResult("updated", main_sha)
        if not (self.project_root / ".git").exists():
            if any(self.project_root.iterdir()):
                return MaterializeResult(
                    "dirty", main_sha, "项目目录不是 Git 工作树且包含文件"
                )
            self._git("clone", self.file_url, str(self.project_root), git_dir=False)
            return MaterializeResult("updated", main_sha)
        if self._worktree_dirty():
            return MaterializeResult("dirty", main_sha, "项目目录有未提交修改")
        self._ensure_origin()
        self._worktree_git("fetch", "origin", "main")
        self._worktree_git("switch", "main")
        proc = self._run_git(
            ["merge", "--ff-only", "origin/main"],
            cwd=self.project_root,
            git_dir=False,
            check=False,
        )
        if proc.returncode != 0:
            return MaterializeResult(
                "failed", main_sha, (proc.stderr or proc.stdout).strip()
            )
        return MaterializeResult("updated", main_sha)

    def pending_markers(self) -> list[Path]:
        if not self.event_dir.is_dir():
            return []
        return sorted(self.event_dir.glob("materialize-*"))

    def process_markers(self) -> MaterializeResult | None:
        markers = self.pending_markers()
        if not markers:
            return None
        result = self.materialize()
        if result.state == "updated":
            for marker in markers:
                marker.unlink(missing_ok=True)
        return result

    def export_main_zip(self) -> bytes:
        proc = self._run_git(
            ["archive", "--format=zip", "main"], text=False, check=True
        )
        return proc.stdout

    def fsck(self) -> None:
        self._git("fsck", "--no-dangling")

    def delete(self) -> None:
        with _project_lock(self.repo_path):
            if self.repo_path.is_dir():
                shutil.rmtree(self.repo_path)
            if self.event_dir.is_dir():
                shutil.rmtree(self.event_dir)

    def _merge_include_dir(self, include_dir: Path) -> None:
        if not include_dir.is_dir():
            return
        if not include_dir.is_relative_to(self.project_root):
            raise LocalGitError("导入目录必须位于项目目录内")
        for source in sorted(include_dir.rglob("*")):
            if not source.is_file():
                continue
            relative = source.relative_to(include_dir)
            if relative.parts and relative.parts[0] == ".git":
                continue
            target = (self.project_root / relative).resolve()
            if not target.is_relative_to(self.project_root):
                raise LocalGitError("导入文件路径越界")
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
        shutil.rmtree(include_dir)

    def _configure_worktree(self) -> None:
        self._worktree_git("config", "user.name", "Blade Agent")
        self._worktree_git("config", "user.email", "agent@blade.local")
        info_dir = self.project_root / ".git" / "info"
        info_dir.mkdir(parents=True, exist_ok=True)
        exclude_file = info_dir / "exclude"
        existing = (
            exclude_file.read_text(encoding="utf-8") if exclude_file.exists() else ""
        )
        managed = (
            "\n# Blade local project exclusions\n"
            ".agents/\n.include/\nnode_modules/\n.venv/\n__pycache__/\n"
            "dist/\nbuild/\n.next/\ncoverage/\n"
        )
        if "# Blade local project exclusions" not in existing:
            exclude_file.write_text(existing.rstrip() + managed, encoding="utf-8")

    def _commit_current_files(self, *, allow_empty: bool) -> None:
        self._worktree_git("add", "-A")
        args = ["commit", "-m", "chore: 初始化项目"]
        if allow_empty:
            args.insert(1, "--allow-empty")
        self._worktree_git(*args)

    def _worktree_dirty(self) -> bool:
        return bool(self._worktree_git("status", "--porcelain").strip())

    def _worktree_ref(self, ref: str, *, required: bool = True) -> str:
        result = self._worktree_git("rev-parse", "--verify", ref, check=False).strip()
        if not result and required:
            raise LocalGitError(f"工作树 ref 不存在: {ref}")
        return result

    def _ensure_origin(self) -> None:
        current = self._worktree_git("remote", "get-url", "origin", check=False).strip()
        if current:
            if current != self.file_url:
                self._worktree_git("remote", "set-url", "origin", self.file_url)
        else:
            self._worktree_git("remote", "add", "origin", self.file_url)
        self._worktree_git("fetch", "origin", check=False)

    def _fetch_mirror(
        self, source_url: str, *, env: dict[str, str] | None = None
    ) -> None:
        self._run_git(
            [
                "fetch",
                "--atomic",
                "--prune",
                "--force",
                source_url,
                "+refs/heads/*:refs/heads/*",
                "+refs/tags/*:refs/tags/*",
            ],
            env=env,
        )

    def _remote_refs(
        self, source_url: str, *, env: dict[str, str] | None = None
    ) -> dict[str, str]:
        proc = self._run_git(
            ["ls-remote", "--refs", "--heads", "--tags", source_url],
            git_dir=False,
            env=env,
        )
        refs: dict[str, str] = {}
        for line in proc.stdout.splitlines():
            sha, separator, ref = line.partition("\t")
            if separator and ref.startswith(("refs/heads/", "refs/tags/")):
                refs[ref] = sha
        if not any(ref.startswith("refs/heads/") for ref in refs):
            raise LocalGitError("Gitea 仓库没有可迁移的分支")
        return refs

    def _remote_default_branch(
        self,
        source_url: str,
        source_refs: dict[str, str],
        *,
        env: dict[str, str] | None = None,
    ) -> tuple[str, str]:
        proc = self._run_git(
            ["ls-remote", "--symref", source_url, "HEAD"],
            git_dir=False,
            env=env,
        )
        default_ref = ""
        head_sha = ""
        for line in proc.stdout.splitlines():
            if line.startswith("ref: ") and line.endswith("\tHEAD"):
                default_ref = line[5:].split("\t", 1)[0]
            elif line.endswith("\tHEAD"):
                head_sha = line.split("\t", 1)[0]
        if not default_ref.startswith("refs/heads/"):
            raise LocalGitError("无法识别 Gitea 仓库默认分支")
        expected_sha = source_refs.get(default_ref, "")
        if not expected_sha or head_sha != expected_sha:
            raise LocalGitError("Gitea 默认分支与 HEAD 的 SHA 不一致")
        return default_ref.removeprefix("refs/heads/"), expected_sha

    def _finish_migration(
        self,
        source_url: str,
        source_refs: dict[str, str],
        default_branch: str,
        default_sha: str,
    ) -> None:
        self._remap_imported_task_refs(source_refs)
        self.fsck()
        local_refs = self._local_mirrored_refs()
        expected_refs = {
            self._migration_target_ref(ref): sha for ref, sha in source_refs.items()
        }
        main_ref = "refs/heads/main"
        source_main_sha = source_refs.get(main_ref, "")
        if (
            default_branch != "main"
            and source_main_sha
            and source_main_sha != default_sha
        ):
            raise LocalGitError(
                "Gitea 默认分支不是 main，且 main 指向另一份历史；"
                "请先在 Gitea 对齐默认分支与 main 后重试"
            )
        allowed_extra_refs = (
            {main_ref} if default_branch != "main" and not source_main_sha else set()
        )
        missing = sorted(expected_refs.keys() - local_refs.keys())
        extra = sorted(local_refs.keys() - expected_refs.keys() - allowed_extra_refs)
        changed = sorted(
            ref
            for ref in expected_refs.keys() & local_refs.keys()
            if expected_refs[ref] != local_refs[ref]
        )
        if missing or extra or changed:
            summary = ", ".join(
                part
                for part in (
                    f"缺少 {len(missing)} 个" if missing else "",
                    f"多出 {len(extra)} 个" if extra else "",
                    f"SHA 不同 {len(changed)} 个" if changed else "",
                )
                if part
            )
            raise LocalGitError(f"分支和标签校验失败：{summary}")
        default_ref = self._migration_target_ref(f"refs/heads/{default_branch}")
        if local_refs.get(default_ref) != default_sha:
            raise LocalGitError("本地默认分支 SHA 校验失败")
        if not source_main_sha:
            self._git("update-ref", main_ref, default_sha)
        if self.resolve_ref(main_ref) != default_sha:
            raise LocalGitError("本地 main 与 Gitea 默认分支 SHA 不一致")
        self._git("symbolic-ref", "HEAD", main_ref)
        self._git("config", "core.logAllRefUpdates", "always")
        self._git("config", "blade.migrationSource", source_url)
        self._install_hooks()

    @staticmethod
    def _migration_target_ref(source_ref: str) -> str:
        match = _TASK_REF_RE.fullmatch(source_ref)
        if not match:
            return source_ref
        return f"{_IMPORTED_TASK_REF_PREFIX}{match.group('task_id')}"

    def _remap_imported_task_refs(self, source_refs: dict[str, str]) -> None:
        for source_ref, expected_sha in source_refs.items():
            target_ref = self._migration_target_ref(source_ref)
            if target_ref == source_ref:
                continue
            source_sha = self.resolve_ref(source_ref, required=False)
            target_sha = self.resolve_ref(target_ref, required=False)
            if source_sha:
                if source_sha != expected_sha:
                    raise LocalGitError(f"迁移分支 SHA 不一致: {source_ref}")
                self._git("update-ref", target_ref, source_sha)
                self._git("update-ref", "-d", source_ref, source_sha)
            elif target_sha != expected_sha:
                raise LocalGitError(f"迁移分支缺失: {source_ref}")

    def _local_mirrored_refs(self) -> dict[str, str]:
        output = self._git(
            "for-each-ref",
            "--format=%(objectname) %(refname)",
            "refs/heads/",
            "refs/tags/",
            _IMPORTED_TASK_REF_PREFIX,
        )
        refs: dict[str, str] = {}
        for line in output.splitlines():
            sha, separator, ref = line.partition(" ")
            if separator:
                refs[ref] = sha
        return refs

    def _verify_commit(self, sha: str) -> None:
        if not re.fullmatch(r"[0-9a-fA-F]{40,64}", sha):
            raise LocalGitError("commit SHA 格式不正确")
        self._git("cat-file", "-e", f"{sha}^{{commit}}")

    def _install_hooks(self) -> None:
        hooks_dir = self.repo_path / "hooks"
        hooks_dir.mkdir(parents=True, exist_ok=True)
        pre_receive = hooks_dir / "pre-receive"
        pre_receive.write_text(
            """#!/bin/sh
set -eu
zero=0000000000000000000000000000000000000000
while read old new ref; do
  case "$ref" in
    refs/heads/main)
      [ "$new" != "$zero" ] || { echo "main 不能删除" >&2; exit 1; }
      if [ "$old" != "$zero" ] && ! git merge-base --is-ancestor "$old" "$new"; then
        echo "main 禁止非快进更新，请 fetch 后重新合并" >&2
        exit 1
      fi
      ;;
    refs/heads/task/*)
      echo "$ref" | grep -Eq '^refs/heads/task/[1-9][0-9]*$' || {
        echo "任务分支必须使用 task/<task_id>" >&2
        exit 1
      }
      ;;
  esac
done
""",
            encoding="utf-8",
        )
        post_receive = hooks_dir / "post-receive"
        post_receive.write_text(
            f"""#!/bin/sh
set -eu
repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
events_dir="$(dirname -- "$repo_dir")/.events/p-{self.project_id}"
mkdir -p "$events_dir"
while read old new ref; do
  [ "$ref" = "refs/heads/main" ] || continue
  tmp="$events_dir/.materialize-$new.$$"
  printf '%s %s %s\\n' "$old" "$new" "$ref" > "$tmp"
  mv "$tmp" "$events_dir/materialize-$new"
done
""",
            encoding="utf-8",
        )
        pre_receive.chmod(0o755)
        post_receive.chmod(0o755)

    def _git(
        self,
        *args: str,
        check: bool = True,
        git_dir: bool = True,
    ) -> str:
        proc = self._run_git(list(args), check=check, git_dir=git_dir)
        return proc.stdout.strip()

    def _worktree_git(self, *args: str, check: bool = True) -> str:
        proc = self._run_git(
            list(args), cwd=self.project_root, check=check, git_dir=False
        )
        return proc.stdout.strip()

    def _run_git(
        self,
        args: list[str],
        *,
        cwd: Path | None = None,
        git_dir: bool = True,
        env: dict[str, str] | None = None,
        check: bool = True,
        text: bool = True,
        input_data: str | bytes | None = None,
    ) -> subprocess.CompletedProcess:
        command = ["git"]
        if git_dir:
            command.extend([f"--git-dir={self.repo_path}"])
        command.extend(args)
        proc = subprocess.run(
            command,
            cwd=cwd,
            env=env,
            capture_output=True,
            text=text,
            input=input_data,
            timeout=120,
            check=False,
        )
        if check and proc.returncode != 0:
            stderr = (
                proc.stderr
                if isinstance(proc.stderr, str)
                else proc.stderr.decode(errors="replace")
            )
            stdout = (
                proc.stdout
                if isinstance(proc.stdout, str)
                else proc.stdout.decode(errors="replace")
            )
            raise LocalGitError(
                (stderr or stdout).strip() or f"git exited {proc.returncode}"
            )
        return proc
