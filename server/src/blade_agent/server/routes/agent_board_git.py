"""Project file and Git routes for Agent Board."""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import re
import shlex
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Awaitable, Callable
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from blade_agent.host.sessions import is_daemon_backed
from blade_agent.host.sandbox._docker_agent_home import (
    build_anonymous_git_email,
    normalize_git_user_name,
)

from ..deps import get_agent_board_store, get_current_user_id, get_engine, get_user_db
from .agent_board import (
    STATUS_CHANGES_LIMIT,
    _get_project_or_404,
    _is_git_worktree,
    _parse_porcelain_status,
    _resolve_project_file_path,
    _resolve_project_relative_path,
    _resolve_project_root,
    _run_git,
    _to_user_visible_path,
)
from ._agent_board_runtime_binding import (
    ProjectRuntime,
    daemon_execute_command,
    daemon_request,
    project_runtime,
)
from ._git_url import display_git_url
from ._session_daemon_files import read_daemon_file

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])

_PROJECT_TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024


def _read_project_text(path: Path) -> str:
    with path.open("rb") as file:
        content = file.read(_PROJECT_TEXT_PREVIEW_MAX_BYTES + 1)
    if len(content) > _PROJECT_TEXT_PREVIEW_MAX_BYTES:
        raise HTTPException(413, "文件超过 2 MB 展示限制，请下载后查看")
    return content.decode("utf-8")


def _write_project_bytes(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


async def _encode_project_text(content: str) -> bytes:
    if len(content) > _PROJECT_TEXT_PREVIEW_MAX_BYTES:
        raise HTTPException(413, "文件超过 2 MB 编辑限制，请使用文件上传")
    encoded = await asyncio.to_thread(content.encode, "utf-8")
    if len(encoded) > _PROJECT_TEXT_PREVIEW_MAX_BYTES:
        raise HTTPException(413, "文件超过 2 MB 编辑限制，请使用文件上传")
    return encoded


class UpdateProjectFileRequest(BaseModel):
    content: str


class CommitProjectRequest(BaseModel):
    message: str


class StageGitFileRequest(BaseModel):
    path: str


class CheckoutBranchRequest(BaseModel):
    branch: str


_PROJECT_GIT_LOCKS: dict[int, asyncio.Lock] = {}


def _project_git_lock(project_id: int) -> asyncio.Lock:
    """同一个项目的 git 写操作互斥。

    checkout / stage / stage-file / commit-push 改的是同一个仓库。commit-push 是
    「查暂存区 → 提交」两步，中间被 checkout 插进来的话，暂存的改动会被带到目标
    分支上提交；几条命令并发还会互相撞 index.lock。

    锁是进程内的，多 worker 下不是全局锁（见 #1563），但已经覆盖了最常见的来源：
    同一个用户开着多个标签页，或者一边点提交一边切分支。
    """
    return _PROJECT_GIT_LOCKS.setdefault(project_id, asyncio.Lock())


# 分支名一律取自 git 自己的输出，不接受前端自造的名字
_BRANCH_LIST_ARGS = ("branch", "--format=%(refname:short)")
_BRANCH_LIST_REMOTE_ARGS = ("branch", "-r", "--format=%(refname:short)")


def _remote_path(
    runtime: ProjectRuntime,
    project_path: str,
    raw_path: str,
) -> tuple[str, str]:
    path_type = (
        PureWindowsPath
        if (runtime.daemon_os or "").lower().startswith("windows")
        else PurePosixPath
    )
    root = path_type(project_path)
    requested = path_type(raw_path)
    if ".." in requested.parts:
        raise HTTPException(403, "路径越界")
    candidate = requested
    if not candidate.is_absolute():
        candidate = root / candidate
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise HTTPException(403, "路径越界") from exc
    return str(candidate), candidate.name


def _git_shell_command(
    runtime: ProjectRuntime, *args: str, env: dict[str, str] | None = None
) -> str:
    if (runtime.daemon_os or "").lower().startswith("windows"):
        quoted = ["'" + arg.replace("'", "''") + "'" for arg in args]
        command = "git " + " ".join(quoted)
        if env:
            assignments = "; ".join(
                "$env:" + key + " = '" + value.replace("'", "''") + "'"
                for key, value in env.items()
            )
            return f"{assignments}; {command}"
        return command
    command = shlex.join(["git", *args])
    if env:
        assignments = " ".join(f"{key}={shlex.quote(value)}" for key, value in env.items())
        return f"{assignments} {command}"
    return command


async def _daemon_git(
    runtime: ProjectRuntime,
    project_path: str,
    *args: str,
    timeout: float = 20,
    check: bool = True,
    max_output_bytes: int | None = None,
    env: dict[str, str] | None = None,
) -> tuple[int, str]:
    command = _git_shell_command(runtime, *args, env=env)
    if max_output_bytes is not None:
        result = await daemon_execute_command(
            runtime, command=command, cwd=project_path, timeout=timeout,
            max_output_bytes=max_output_bytes,
        )
    else:
        result = await daemon_execute_command(
            runtime, command=command, cwd=project_path, timeout=timeout,
        )
    if isinstance(result, dict) and result.get("truncated"):
        raise HTTPException(413, "这个版本的内容过大，超出可展示范围")
    code = int(result.get("exit_code", 1)) if isinstance(result, dict) else 1
    output = (
        str(result.get("output") or "").rstrip("\r\n")
        if isinstance(result, dict)
        else ""
    )
    if check and code != 0:
        raise HTTPException(400, output or f"Git 命令失败: {code}")
    return code, output


async def _daemon_has_complete_git_identity_env(
    runtime: ProjectRuntime, project_path: str
) -> bool:
    keys = (
        "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
        "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
    )
    if (runtime.daemon_os or "").lower().startswith("windows"):
        checks = " -and ".join(f"$env:{key}" for key in keys)
        command = f"if ({checks}) {{ exit 0 }} else {{ exit 3 }}"
    else:
        # printenv runs as a child, so shell-local but unexported assignments
        # in bash startup files cannot masquerade as Git's inherited env.
        checks = " && ".join(f'test -n "$(printenv {key} 2>/dev/null)"' for key in keys)
        command = f"if {checks}; then exit 0; else exit 3; fi"
    result = await daemon_execute_command(
        runtime, command=command, cwd=project_path, timeout=5,
    )
    if not isinstance(result, dict):
        raise HTTPException(400, "无法核对 daemon 的 Git 提交身份")
    code = int(result.get("exit_code", 1))
    if code not in (0, 3):
        raise HTTPException(400, "无法核对 daemon 的 Git 提交身份")
    return code == 0


async def _daemon_project(project_id: int, user_id: str):
    # 只查一次成员校验的 JOIN，再把同一行交给 project_runtime 复用。
    project = _get_project_or_404(project_id, user_id)
    runtime = await project_runtime(project_id, user_id, project=project)
    return project, runtime


def _commit_identity(user_id: str) -> tuple[str, str]:
    """面板提交的兜底 Git 身份 (name, email)。

    沙盒运行时的面板提交在服务进程里执行 git，daemon 运行时在用户机器上执行，
    两边都吃不到沙盒容器里配置的全局身份（见 _docker_agent_home），身份缺失时
    git 会报 "Author identity unknown"。这里按用户逐次显式补上，与沙盒内配置
    同源：显示名 + 匿名邮箱。
    """
    display_name: str | None = None
    try:
        user = get_user_db().get_by_id(user_id)
        if user is not None:
            # 只用认证方的显示名：username 可能是飞书 open_id 等内部标识，
            # 不能写进永久 Git 历史（同 260729-sandbox-git-identity 设计约束）
            display_name = user.display_name
    except Exception:
        # 用户库不可用时退回默认名，不能因此挡住提交
        logger.warning("读取用户显示名失败，Git 身份使用默认名", exc_info=True)
    return normalize_git_user_name(display_name), build_anonymous_git_email(user_id)


# git 解析作者/提交者身份认这六个键：author.*/committer.* 优先，缺省落回 user.*
_IDENTITY_CONFIG_KEYS = frozenset(
    {
        "user.name",
        "user.email",
        "author.name",
        "author.email",
        "committer.name",
        "committer.email",
    }
)


def _parse_identity_config(lines: str) -> dict[str, str]:
    """从 git config --list 输出提取身份键；同键后出现的覆盖先出现的（同 git 优先级）。

    行解析对含换行的配置值不精确，但这里的结果只用于「身份是否配齐」的判断
    （daemon 路径），值本身不会被注入，误差无害；服务端注入用的是下面的 -z 解析。
    """
    config: dict[str, str] = {}
    for line in lines.splitlines():
        key, sep, value = line.partition("=")
        if sep and key in _IDENTITY_CONFIG_KEYS:
            config[key] = value.strip()
    return config


def _parse_identity_config_z(output: str) -> dict[str, str]:
    """解析 git config --show-scope --list -z 输出：scope 与 key\\n value 交替、
    均以 NUL 结尾，值里的换行不会与下一条记录混淆。只认 local/worktree 作用域——
    global/system 属于服务进程自己，不算仓库身份。"""
    config: dict[str, str] = {}
    tokens = output.split("\x00")
    for scope, record in zip(tokens[::2], tokens[1::2]):
        if scope not in ("local", "worktree"):
            continue
        key, sep, value = record.partition("\n")
        if sep and key in _IDENTITY_CONFIG_KEYS:
            config[key] = value
    return config


def _resolve_identity_env(config: dict[str, str]) -> dict[str, str]:
    """按 git 自己的解析顺序（author.*/committer.* 优先、缺省落回 user.*）
    把配置解析成四项身份环境变量；任一项为空即身份不完整。"""

    def resolve(specific: str, fallback: str) -> str:
        return config.get(specific) or config.get(fallback) or ""

    return {
        "GIT_AUTHOR_NAME": resolve("author.name", "user.name"),
        "GIT_AUTHOR_EMAIL": resolve("author.email", "user.email"),
        "GIT_COMMITTER_NAME": resolve("committer.name", "user.name"),
        "GIT_COMMITTER_EMAIL": resolve("committer.email", "user.email"),
    }


def _has_full_identity(config: dict[str, str]) -> bool:
    """author 与 committer 两组 name/email 都能解析出来才算身份完整。"""
    return all(_resolve_identity_env(config).values())


# ── 提交历史（只读） ──────────────────────────────────────────────────────────

# 单文件 diff 的截断闸：二进制早退 + 字符/行数上限，防止大文件拖崩前端。
_DIFF_MAX_CHARS = 200_000
_DIFF_MAX_LINES = 5_000
# blob 尺寸预检：单行超大文件（如 minified 产物）行数极少但字节巨大，
# 必须在物化 diff 之前拒绝，否则完整输出会先占满子进程与服务内存
_DIFF_MAX_BLOB_BYTES = 5_000_000
_COMMIT_FILES_LIMIT = 500
_LOG_BODY_MAX_CHARS = 1_000
_LOG_SUBJECT_MAX_CHARS = 500
_AUTHOR_MAX_CHARS = 200
# 恶意构造的八爪合并可带数千个父提交，拖垮前端泳道布局与 SVG 宽度
_PARENTS_MAX = 32
_SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")
# 字段用 NUL（%x00）分隔、记录用 NUL+\x1e 哨兵分隔：提交对象的任何字段
# （author、subject、body、ref 名）都无法包含 NUL，这两个分隔符都不可伪造。
# 早期版本字段用 \x01，author/subject 里的 \x01 会挤歪同记录的其他字段。
# 列表不取 %b：完整 body 会被整块收集进内存，恶意仓库可用超大提交说明放大 N 倍；
# body 只在单个 commit 的详情接口返回，且先经提交对象尺寸预检。
_LOG_FORMAT = "%H%x00%P%x00%an%x00%at%x00%D%x00%s%x00%x1e"
_LOG_RECORD_SEPARATOR = "\x00\x1e"
_COMMIT_META_FORMAT = "%H%x00%P%x00%an%x00%at%x00%s%x00%b"
# 提交对象超限时的兜底格式：subject/author 与 body 同属这个对象、同样不受控，
# 一律不再展开，只保留定长的 sha/parents/时间戳
_COMMIT_META_MINIMAL_FORMAT = "%H%x00%P%x00%at"
# 提交对象（含完整提交说明）超过此尺寸时不再读取 body
_COMMIT_OBJECT_MAX_BYTES = 100_000

# 仓库自带的 external diff / textconv 是任意命令，绝不能在服务进程里执行
_DIFF_SAFETY_ARGS = ("--no-ext-diff", "--no-textconv")

GitRunner = Callable[..., Awaitable[tuple[int, str]]]

# 单条 git 命令允许收集的最大输出：所有历史/diff 接口的硬预算。
# 正常路径远小于此值（diff 已有 blob 预检 + 截断闸）；恶意仓库构造的
# 超大 subject/numstat/diff 在这里被掐断，而不是先整块进内存。
_GIT_OUTPUT_MAX_BYTES = 10_000_000


async def _run_git_bounded(
    project_root: Path,
    *args: str,
    timeout: float = 10,
    max_bytes: int | None = None,
) -> tuple[int, str]:
    """Run git collecting at most ``max_bytes`` of stdout, killing the rest."""
    limit = _GIT_OUTPUT_MAX_BYTES if max_bytes is None else max_bytes
    try:
        proc = await asyncio.create_subprocess_exec(
            "git",
            *args,
            cwd=project_root,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except FileNotFoundError as exc:
        raise HTTPException(500, "系统未安装 git 命令") from exc
    assert proc.stdout is not None
    chunks: list[bytes] = []
    collected = 0
    try:
        async with asyncio.timeout(timeout):
            while True:
                chunk = await proc.stdout.read(65536)
                if not chunk:
                    break
                collected += len(chunk)
                if collected > limit:
                    proc.kill()
                    await proc.wait()
                    raise HTTPException(413, "这个版本的内容过大，超出可展示范围")
                chunks.append(chunk)
        code = await proc.wait()
    except TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise HTTPException(504, "Git 操作超时") from exc
    output = b"".join(chunks).decode("utf-8", errors="replace").rstrip("\r\n")
    return code, output


async def _project_git_runner(project_id: int, user_id: str) -> GitRunner:
    """Resolve the project once and return a bounded git runner for its runtime."""
    project, runtime = await _daemon_project(project_id, user_id)
    if is_daemon_backed(runtime.runtime_type):

        async def run_daemon(*args: str, timeout: float = 10, check: bool = True):
            code, output = await _daemon_git(
                runtime, project.workspace_path, *args, timeout=timeout, check=check,
                max_output_bytes=_GIT_OUTPUT_MAX_BYTES,
            )
            # daemon 进程在用户自己的机器上，其内存不是多租户边界；
            # 这里保证回传内容进入服务进程前有同一道预算
            if len(output.encode("utf-8")) > _GIT_OUTPUT_MAX_BYTES:
                raise HTTPException(413, "这个版本的内容过大，超出可展示范围")
            return code, output

        return run_daemon
    _, _, project_root = _resolve_project_root(project_id, user_id)

    async def run_local(*args: str, timeout: float = 10, check: bool = True):
        code, output = await _run_git_bounded(project_root, *args, timeout=timeout)
        if check and code != 0:
            raise HTTPException(400, f"Git 命令失败: {code}")
        return code, output

    return run_local


def _validate_commit_sha(sha: str) -> str:
    value = sha.strip().lower()
    if not _SHA_RE.fullmatch(value):
        raise HTTPException(422, "无效的版本标识")
    return value


def _validate_repo_relative_path(path: str) -> str:
    # 不做 strip：首尾空白是合法文件名字符，修剪后 pathspec 会查不到文件
    value = path
    pure = PurePosixPath(value)
    # 拒绝 ":" 开头（git pathspec magic 可穿透子目录范围限制）与 "."（空 parts，
    # 会匹配整个目录树，绕过单文件防护）
    if (
        not value
        or not pure.parts
        or value.startswith(":")
        or pure.is_absolute()
        or ".." in pure.parts
    ):
        raise HTTPException(403, "路径越界")
    return value


async def _object_type(run: GitRunner, rev_path: str) -> str:
    """某个 rev:path 的对象类型（blob/tree/...）；不存在时返回空串。"""
    code, output = await run("cat-file", "-t", rev_path, check=False, timeout=5)
    return output.strip() if code == 0 else ""


def _literal_pathspec(path: str) -> str:
    """按字面量传给 git 的 pathspec：禁用 magic 前缀与通配符匹配。"""
    return f":(literal){path}"


def _looks_binary(raw: bytes) -> bool:
    """与 git 一致的二进制启发式：开头 8000 字节内出现 NUL。"""
    return b"\0" in raw[:8000]


def _numstat_reports_binary(numstat_output: str) -> bool:
    for line in numstat_output.splitlines():
        parts = line.split("\t", 2)
        if len(parts) == 3 and parts[0] == "-":
            return True
    return False


async def _blob_size(run: GitRunner, rev_path: str) -> int:
    """某个 rev:path 的 blob 字节数；不存在或非法时返回 0。"""
    code, output = await run("cat-file", "-s", rev_path, check=False, timeout=5)
    output = output.strip()
    return int(output) if code == 0 and output.isdigit() else 0


def _truncate_diff(content: str) -> tuple[str, bool]:
    truncated = False
    if len(content) > _DIFF_MAX_CHARS:
        content = content[:_DIFF_MAX_CHARS]
        truncated = True
    lines = content.split("\n")
    if len(lines) > _DIFF_MAX_LINES:
        content = "\n".join(lines[:_DIFF_MAX_LINES])
        truncated = True
    return content, truncated


def _parse_decorations(decorations: str) -> list[str]:
    refs: list[str] = []
    for part in decorations.split(","):
        item = part.strip()
        if not item or item == "HEAD":
            continue
        item = item.removeprefix("HEAD -> ").removeprefix("tag: ")
        refs.append(item)
    return refs


def _parse_log_records(output: str) -> list[dict]:
    commits: list[dict] = []
    for record in output.split(_LOG_RECORD_SEPARATOR):
        # sha 校验兜底 daemon 把 stderr/警告混进输出的情况
        fields = record.strip("\r\n").split("\x00", 5)
        if len(fields) != 6 or not _SHA_RE.fullmatch(fields[0]):
            continue
        sha, parents, author, date, decorations, subject = fields
        commits.append(
            {
                "sha": sha,
                "parents": parents.split()[:_PARENTS_MAX],
                "author": author[:_AUTHOR_MAX_CHARS],
                "date": int(date) if date.isdigit() else 0,
                "refs": _parse_decorations(decorations),
                "subject": subject[:_LOG_SUBJECT_MAX_CHARS],
            }
        )
    return commits


def _parse_numstat(output: str) -> tuple[list[dict], int]:
    """解析 `--numstat -z` 的 NUL 分隔输出。

    必须用 `-z`：普通输出对含制表符/换行/引号的文件名给出带引号的展示形式，
    拿它当 pathspec 查 diff 会查不到文件。`--no-renames` 已保证每条记录都是
    `add\\tdel\\tpath` 单段形态。
    """
    files: list[dict] = []
    total = 0
    for record in output.split("\0"):
        parts = record.split("\t", 2)
        if len(parts) != 3:
            continue
        additions, deletions, path = parts
        total += 1
        if len(files) >= _COMMIT_FILES_LIMIT:
            continue
        binary = additions == "-"
        files.append(
            {
                "path": path,
                "additions": 0 if binary else int(additions or 0),
                "deletions": 0 if binary else int(deletions or 0),
                "binary": binary,
            }
        )
    return files, max(0, total - len(files))


# `--no-optional-locks` 让 status 不再顺手重写 `.git/index`。这个接口被前端持续
# 轮询，而智能体自己也在同一个仓库上跑 git：不加的话双方反复抢 index 锁、反复
# 写盘，尾延迟会被拉长，也在和 sqlite 抢同一块盘。它是 git 层的开关，必须排在
# 子命令前面。
_NO_OPTIONAL_LOCKS = "--no-optional-locks"

# 工作区整体状态：两种运行时读的是同一份东西，参数只写一份，避免只改一边。
_STATUS_ARGS = (
    _NO_OPTIONAL_LOCKS,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ".",
)


def _not_a_repo_status() -> dict:
    """项目还没被 Git 管理时的空状态。两个运行时分支共用，字段形状必须一致。"""
    return {
        "is_git": False,
        "has_project_repo": False,
        "project_repo": "",
        "branch": "",
        "remote_url": "",
        "changes": [],
        "total_count": 0,
        "truncated": False,
    }


# 未提交变更的增删行数：与提交详情的文件清单显示同一套 +x -y。
_STATUS_NUMSTAT_ARGS = (
    "diff",
    *_DIFF_SAFETY_ARGS,
    "--numstat",
    "-z",
    "--no-renames",
    # --relative 让路径与 status 剥掉 prefix 后的相对路径对齐
    "--relative",
    "HEAD",
    "--",
    ".",
)


def _needs_change_stats(changes: list[dict]) -> bool:
    """只有存在已跟踪的变更才值得再起一个 git 进程算行数。

    干净仓库和只有未跟踪文件的仓库都直接跳过——status 是项目首页也在轮询的
    公共接口，不该为详情面板的展示需求无条件多付一次全仓库 diff。
    """
    return any(change["status"] != "untracked" for change in changes)


def _attach_change_stats(changes: list[dict], numstat_output: str) -> list[dict]:
    """给 status 的每条变更补上增删行数。

    未跟踪文件不在 `git diff` 输出里，仓库还没有 HEAD 时整段输出为空——两种
    情况都留 None。前端只对未跟踪文件显示「新文件」，已跟踪但查不到统计的
    （例如暂存后又把工作区改回 HEAD）不显示行数，不能反过来当成新文件。
    """
    stats: dict[str, dict] = {}
    for record in numstat_output.split("\0"):
        parts = record.split("\t", 2)
        if len(parts) != 3:
            continue
        additions, deletions, path = parts
        binary = additions == "-"
        stats[path.replace("\\", "/")] = {
            "additions": None if binary else int(additions or 0),
            "deletions": None if binary else int(deletions or 0),
            "binary": binary,
        }
    for change in changes:
        # 重命名：status 把它折叠成目标路径一条，而 numstat 用 --no-renames 拆成
        # "旧路径删除 + 新路径新增"两条，按目标路径匹配只会拿到 +N -0，看起来像
        # 凭空新增了 N 行。宁可不显示行数，也不显示错的。
        renamed = "R" in (change["index_status"] + change["worktree_status"])
        stat = None if renamed else stats.get(change["path"])
        change["additions"] = stat["additions"] if stat else None
        change["deletions"] = stat["deletions"] if stat else None
        change["binary"] = bool(stat["binary"]) if stat else False
    return changes


@router.get("/projects/{project_id}/git/log")
async def get_project_git_log(
    project_id: int,
    cursor: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=200),
    head: str | None = None,
    user_id: str = Depends(get_current_user_id),
):
    """Paginated topo-ordered history of the current branch.

    首页解析当前 HEAD 并随响应返回；后续页把它作为 `head` 传回来，
    保证浏览期间智能体继续提交不会让 skip 游标漏掉或重排提交。
    """
    run = await _project_git_runner(project_id, user_id)
    if head is not None:
        head = _validate_commit_sha(head)
    else:
        code, resolved = await run(
            "rev-parse", "--verify", "HEAD", check=False, timeout=5
        )
        resolved = resolved.strip().lower()
        if code != 0 or not _SHA_RE.fullmatch(resolved):
            # 非 git 目录或空仓库（HEAD 未诞生）按空历史返回
            return {"commits": [], "next_cursor": None, "head": None}
        head = resolved
    # 项目位于仓库子目录时，只展示动过本项目文件的提交（--parents 重写父指针）。
    # 不用 --full-history：它会保留只动过邻居目录的 merge 节点，默认简化才是干净的项目视角
    _, prefix = await run("rev-parse", "--show-prefix", check=False, timeout=5)
    scope_args = ("--parents",) if prefix.strip() else ()
    path_args = ("--", ".") if prefix.strip() else ("--",)
    _, output = await run(
        "log",
        "--topo-order",
        f"--skip={cursor}",
        f"--max-count={limit + 1}",
        "--decorate-refs-exclude=refs/blade/*",
        f"--format={_LOG_FORMAT}",
        *scope_args,
        head,
        *path_args,
        timeout=15,
    )
    commits = _parse_log_records(output)
    has_more = len(commits) > limit
    return {
        "commits": commits[:limit],
        "next_cursor": cursor + limit if has_more else None,
        "head": head,
    }


@router.get("/projects/{project_id}/git/commits/{sha}")
async def get_project_git_commit(
    project_id: int,
    sha: str,
    user_id: str = Depends(get_current_user_id),
):
    """Commit metadata plus its numstat file list (no diff content)."""
    sha = _validate_commit_sha(sha)
    run = await _project_git_runner(project_id, user_id)
    # 先看提交对象尺寸（含完整提交说明）再决定展开哪些字段：
    # 恶意仓库可以塞进超大提交说明，%s/%b 都会让完整内容先被收集进内存
    include_text = 0 < await _blob_size(run, sha) <= _COMMIT_OBJECT_MAX_BYTES
    meta_format = _COMMIT_META_FORMAT if include_text else _COMMIT_META_MINIMAL_FORMAT
    code, meta_output = await run(
        "show", "-s", f"--format={meta_format}", sha, "--", check=False
    )
    if include_text:
        fields = meta_output.split("\x00", 5)
    else:
        omitted = "(提交说明过长，已省略)"
        head_fields = meta_output.split("\x00", 2)
        fields = (
            [head_fields[0], head_fields[1], omitted, head_fields[2], omitted, omitted]
            if len(head_fields) == 3
            else []
        )
    if code != 0 or len(fields) != 6 or not _SHA_RE.fullmatch(fields[0]):
        raise HTTPException(404, "找不到这个版本")
    full_sha, parents_raw, author, date, subject, body = fields
    parents = parents_raw.split()[:_PARENTS_MAX]
    # --relative + 「-- .」把文件清单限定并归一到项目目录（项目在仓库子目录时生效）；
    # --no-renames 让重命名显示为删除+新增两条真实路径，避免 numstat 输出「old => new」展示值
    if len(parents) > 1:
        # merge commit：numstat 对比第一父，即“这次合并带来了什么”
        numstat_args = (
            "diff",
            *_DIFF_SAFETY_ARGS,
            "--numstat",
            "-z",
            "--no-renames",
            "--relative",
            f"{sha}^1",
            sha,
            "--",
            ".",
        )
    else:
        numstat_args = (
            "show",
            *_DIFF_SAFETY_ARGS,
            "--numstat",
            "-z",
            "--no-renames",
            "--format=",
            "--relative",
            sha,
            "--",
            ".",
        )
    _, numstat_output = await run(
        "-c", "core.quotepath=false", *numstat_args, check=False, timeout=15
    )
    files, truncated_files = _parse_numstat(numstat_output)
    return {
        "sha": full_sha,
        "parents": parents,
        "author": author[:_AUTHOR_MAX_CHARS],
        "date": int(date) if date.isdigit() else 0,
        "subject": subject,
        "body": body.strip()[:_LOG_BODY_MAX_CHARS],
        "files": files,
        "truncated_files": truncated_files,
    }


@router.get("/projects/{project_id}/git/commits/{sha}/diff")
async def get_project_git_commit_diff(
    project_id: int,
    sha: str,
    path: str = Query(...),
    user_id: str = Depends(get_current_user_id),
):
    """Diff of a single file within one commit, with truncation guards."""
    sha = _validate_commit_sha(sha)
    path = _validate_repo_relative_path(path)
    run = await _project_git_runner(project_id, user_id)
    code, parents_output = await run(
        "show", "-s", "--format=%P", sha, "--", check=False
    )
    if code != 0:
        raise HTTPException(404, "找不到这个版本")
    is_merge = len(parents_output.split()) > 1
    # blob 尺寸预检：任一侧版本超限就拒绝物化 diff（行数预算挡不住单行超大文件）
    _, prefix = await run("rev-parse", "--show-prefix", check=False, timeout=5)
    repo_path = f"{prefix.strip()}{path}"
    base_rev = f"{sha}^1" if is_merge else f"{sha}^"
    # 只允许单个文件：目录（tree）的 :(literal) pathspec 会递归匹配整棵子树，
    # 让"单文件 diff"物化出整个项目的改动，绕过所有输出预算
    side_types = {
        await _object_type(run, f"{sha}:{repo_path}"),
        await _object_type(run, f"{base_rev}:{repo_path}"),
    }
    if "tree" in side_types:
        raise HTTPException(422, "只能查看单个文件的改动")
    if not (side_types - {""}):
        raise HTTPException(404, "这个版本里没有这个文件")
    largest = max(
        await _blob_size(run, f"{sha}:{repo_path}"),
        await _blob_size(run, f"{base_rev}:{repo_path}"),
    )
    if largest > _DIFF_MAX_BLOB_BYTES:
        return {
            "type": "diff",
            "content": f"(这个文件约 {largest // 1_000_000}MB，超出可展示范围)",
            "truncated": True,
        }
    # --no-renames 与文件清单保持一致：重命名按删除+新增处理，路径可直接作为 pathspec
    if is_merge:
        numstat_args = (
            "diff",
            *_DIFF_SAFETY_ARGS,
            "--numstat",
            "--no-renames",
            "--relative",
            f"{sha}^1",
            sha,
        )
        diff_args = (
            "diff",
            *_DIFF_SAFETY_ARGS,
            "--no-renames",
            "--relative",
            f"{sha}^1",
            sha,
        )
    else:
        numstat_args = (
            "show",
            *_DIFF_SAFETY_ARGS,
            "--numstat",
            "--no-renames",
            "--format=",
            "--relative",
            sha,
        )
        diff_args = (
            "show",
            *_DIFF_SAFETY_ARGS,
            "--no-renames",
            "--format=",
            "--relative",
            sha,
        )
    # numstat 预检：服务端自行拦下二进制与超大改动，不依赖前端调用顺序。
    # ponytail: 行数预算挡不住单行超长文件（如 minified JS），残余部分由截断闸兜底
    _, numstat_output = await run(
        "-c",
        "core.quotepath=false",
        *numstat_args,
        "--",
        _literal_pathspec(path),
        check=False,
        timeout=15,
    )
    for line in numstat_output.splitlines():
        parts = line.split("\t", 2)
        if len(parts) != 3:
            continue
        if parts[0] == "-":
            return {"type": "binary", "content": "", "truncated": False}
        changed = int(parts[0] or 0) + int(parts[1] or 0)
        if changed > _DIFF_MAX_LINES:
            return {
                "type": "diff",
                "content": f"(这个文件改动了 {changed} 行，超出可展示范围)",
                "truncated": True,
            }
    code, output = await run(
        "-c",
        "core.quotepath=false",
        *diff_args,
        "--",
        _literal_pathspec(path),
        check=False,
        timeout=15,
    )
    if code != 0:
        raise HTTPException(400, "读取这个版本的改动失败")
    content, truncated = _truncate_diff(output)
    return {
        "type": "diff",
        "content": content or "(没有差异)",
        "truncated": truncated,
    }


@router.get("/projects/{project_id}/dirs/{dir_path:path}")
async def list_project_dir(
    project_id: int,
    dir_path: str,
    user_id: str = Depends(get_current_user_id),
):
    """List a project directory through the runtime bound to that project."""
    project, runtime = await _daemon_project(project_id, user_id)
    if is_daemon_backed(runtime.runtime_type):
        path, _ = _remote_path(runtime, project.workspace_path, dir_path)
        result = await daemon_request(
            runtime,
            "list_dir",
            {"path": path, "root": project.workspace_path},
        )
        items = result if isinstance(result, list) else []
        path_type = (
            PureWindowsPath
            if (runtime.daemon_os or "").lower().startswith("windows")
            else PurePosixPath
        )
        return [
            {
                "name": str(item.get("name") or ""),
                "path": str(path_type(path) / str(item.get("name") or "")),
                "is_dir": bool(item.get("is_dir")),
            }
            for item in items
            if isinstance(item, dict) and str(item.get("name") or "") != ".git"
        ]
    _, user_home, resolved = _resolve_project_file_path(project_id, dir_path, user_id)
    try:
        return await asyncio.to_thread(_scan_project_dir, resolved, user_home)
    except PermissionError as exc:
        raise HTTPException(403, "无权访问该目录") from exc


def _scan_project_dir(resolved: Path, user_home: Path) -> list[dict]:
    """Read one directory level off the event loop (#2055)."""
    if not resolved.is_dir():
        return []
    return [
        {
            "name": child.name,
            "path": _to_user_visible_path(child, user_home),
            "is_dir": child.is_dir(),
        }
        for child in sorted(
            resolved.iterdir(),
            key=lambda item: (not item.is_dir(), item.name.lower()),
        )
        if child.name != ".git"
    ]


@router.get("/projects/{project_id}/files-raw/{file_path:path}")
async def read_project_file_raw(
    project_id: int,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = await _daemon_project(project_id, user_id)
    if is_daemon_backed(runtime.runtime_type):
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        content = await read_daemon_file(
            runtime,
            root=project.workspace_path,
            path=path,
        )
        return Response(
            content=content,
            media_type="application/octet-stream",
            headers={
                "Content-Disposition": (
                    f"attachment; filename*=utf-8''{quote(name, safe='')}"
                )
            },
        )
    _, _user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    if not resolved.exists() or not resolved.is_file():
        raise HTTPException(404, "文件不存在")
    return FileResponse(resolved, filename=resolved.name)


@router.get("/projects/{project_id}/files/{file_path:path}")
async def read_project_file(
    project_id: int,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = await _daemon_project(project_id, user_id)
    if is_daemon_backed(runtime.runtime_type):
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        raw_content = await read_daemon_file(
            runtime,
            root=project.workspace_path,
            path=path,
            max_size=_PROJECT_TEXT_PREVIEW_MAX_BYTES,
        )
        try:
            content = await asyncio.to_thread(raw_content.decode, "utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(415, "仅支持 UTF-8 文本文件") from exc
        return {"path": path, "name": name, "content": content}
    _, user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    if not resolved.exists() or not resolved.is_file():
        raise HTTPException(404, "文件不存在")
    try:
        content = await asyncio.to_thread(_read_project_text, resolved)
    except UnicodeDecodeError as exc:
        raise HTTPException(415, "仅支持 UTF-8 文本文件") from exc
    except OSError as exc:
        raise HTTPException(500, f"读取文件失败: {exc}") from exc
    return {
        "path": _to_user_visible_path(resolved, user_home),
        "name": resolved.name,
        "content": content,
    }


@router.put("/projects/{project_id}/files/{file_path:path}")
async def write_project_file(
    project_id: int,
    file_path: str,
    req: UpdateProjectFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = await _daemon_project(project_id, user_id)
    content_bytes = await _encode_project_text(req.content)
    if is_daemon_backed(runtime.runtime_type):
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        encoded = await asyncio.to_thread(
            lambda: base64.b64encode(content_bytes).decode("ascii")
        )
        await daemon_request(
            runtime,
            "write_file",
            {
                "path": path,
                "root": project.workspace_path,
                "content_base64": encoded,
            },
        )
        return {
            "path": path,
            "name": name,
            "bytes_written": len(content_bytes),
        }
    _, user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    try:
        await asyncio.to_thread(_write_project_bytes, resolved, content_bytes)
    except OSError as exc:
        raise HTTPException(500, f"保存文件失败: {exc}") from exc
    return {
        "path": _to_user_visible_path(resolved, user_home),
        "name": resolved.name,
        "bytes_written": len(content_bytes),
    }


@router.get("/projects/{project_id}/git/status")
async def get_project_git_status(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    remote_project, runtime = await _daemon_project(project_id, user_id)
    if is_daemon_backed(runtime.runtime_type):
        code, _ = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "rev-parse",
            "--is-inside-work-tree",
            check=False,
            timeout=5,
        )
        if code != 0:
            return _not_a_repo_status()
        _, branch = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "branch",
            "--show-current",
            check=False,
            timeout=5,
        )
        remote_code, remote_url = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "remote",
            "get-url",
            "origin",
            check=False,
            timeout=5,
        )
        if remote_code != 0:
            remote_url = ""
        remote_url = remote_url.strip()
        has_project_repo = bool(remote_url)
        display_remote_url = display_git_url(remote_url)
        _, path_prefix = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "rev-parse",
            "--show-prefix",
            timeout=5,
        )
        _, status_output = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            *_STATUS_ARGS,
            timeout=10,
        )
        changes, total_count = _parse_porcelain_status(
            status_output, path_prefix=path_prefix, limit=STATUS_CHANGES_LIMIT
        )
        numstat_output = ""
        if _needs_change_stats(changes):
            try:
                _, numstat_output = await _daemon_git(
                    runtime,
                    remote_project.workspace_path,
                    *_STATUS_NUMSTAT_ARGS,
                    check=False,
                    timeout=10,
                )
            except HTTPException:
                # 行数只是展示用的附加信息，超时/失败就不显示，不能把整个
                # status 带崩——那会让用户连提交历史都看不了
                numstat_output = ""
        return {
            "is_git": True,
            "has_project_repo": has_project_repo,
            "project_repo": display_remote_url,
            "branch": branch or "HEAD",
            "remote_url": display_remote_url,
            "changes": _attach_change_stats(changes, numstat_output),
            "total_count": total_count,
            "truncated": total_count > len(changes),
        }
    # 复用上面已经查到的 project：不传的话这里会把成员校验的 JOIN 再执行一遍，
    # 而这个接口是被前端持续轮询的。
    _, _, project_root = _resolve_project_root(project_id, user_id, remote_project)
    if not project_root.exists() or not project_root.is_dir():
        raise HTTPException(404, "项目目录不存在")

    if not await _is_git_worktree(project_root):
        return _not_a_repo_status()

    _, branch, _ = await _run_git(
        project_root, "branch", "--show-current", check=False, timeout=5
    )
    _, remote_url, _ = await _run_git(
        project_root, "remote", "get-url", "origin", check=False, timeout=5
    )
    _, path_prefix, _ = await _run_git(
        project_root, "rev-parse", "--show-prefix", timeout=5
    )
    _, status_output, _ = await _run_git(
        project_root,
        *_STATUS_ARGS,
        timeout=10,
    )
    changes, total_count = _parse_porcelain_status(
        status_output, path_prefix=path_prefix, limit=STATUS_CHANGES_LIMIT
    )
    numstat_output = ""
    if _needs_change_stats(changes):
        try:
            _, numstat_output, _ = await _run_git(
                project_root, *_STATUS_NUMSTAT_ARGS, check=False, timeout=10
            )
        except HTTPException:
            numstat_output = ""
    remote_url = remote_url.strip()
    has_project_repo = bool(remote_url)
    display_remote_url = display_git_url(remote_url)
    return {
        "is_git": True,
        "has_project_repo": has_project_repo,
        "project_repo": display_remote_url,
        "branch": branch or "HEAD",
        "remote_url": display_remote_url,
        "changes": _attach_change_stats(changes, numstat_output),
        "total_count": total_count,
        "truncated": total_count > len(changes),
    }


@router.post("/projects/{project_id}/git/init")
async def init_project_git(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = await _daemon_project(project_id, user_id)
    if is_daemon_backed(runtime.runtime_type):
        code, _output = await _daemon_git(
            runtime,
            project.workspace_path,
            "rev-parse",
            "--is-inside-work-tree",
            check=False,
            timeout=5,
        )
        if code == 0:
            return {"ok": True}
        await _daemon_git(runtime, project.workspace_path, "init")
        return {"ok": True}
    _project, _user_home, project_root = _resolve_project_root(project_id, user_id)
    if not project_root.exists() or not project_root.is_dir():
        raise HTTPException(404, "项目目录不存在")
    if await _is_git_worktree(project_root):
        return {"ok": True}
    await _run_git(project_root, "init", timeout=20)
    return {"ok": True}


@router.post("/projects/{project_id}/git/stage")
async def stage_project_changes(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = await _daemon_project(project_id, user_id)
    async with _project_git_lock(project_id):
        if is_daemon_backed(runtime.runtime_type):
            await _daemon_git(runtime, project.workspace_path, "add", "-A", "--", ".")
            return {"ok": True}
        _, _, project_root = _resolve_project_root(project_id, user_id)
        if not await _is_git_worktree(project_root):
            raise HTTPException(400, "当前项目没有被 Git 管理")
        await _run_git(project_root, "add", "-A", "--", ".", timeout=20)
        return {"ok": True}


@router.post("/projects/{project_id}/git/stage-file")
async def stage_project_file(
    project_id: int,
    req: StageGitFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = await _daemon_project(project_id, user_id)
    async with _project_git_lock(project_id):
        if is_daemon_backed(runtime.runtime_type):
            _remote_path(runtime, project.workspace_path, req.path)
            await _daemon_git(runtime, project.workspace_path, "add", "--", req.path)
            return {"ok": True}
        _, _, project_root = _resolve_project_root(project_id, user_id)
        if not await _is_git_worktree(project_root):
            raise HTTPException(400, "当前项目没有被 Git 管理")
        _resolve_project_relative_path(project_id, req.path, user_id)
        await _run_git(project_root, "add", "--", req.path, timeout=20)
        return {"ok": True}


@router.get("/projects/{project_id}/git/branches")
async def list_project_git_branches(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    """可切换的本地/远端分支。

    不返回当前分支：`git/status` 已经给了 branch，两处各给一份必然出现"切换成功
    但头部还显示旧分支"的时序问题。

    已有同名本地分支的远端分支不再列出（选它等于选本地那条）。但远端之间不去重
    ——origin/release 与 upstream/release 是两条不同的分支，藏掉任何一条都会让
    用户切不过去。
    """
    run = await _project_git_runner(project_id, user_id)
    code, local_output = await run(*_BRANCH_LIST_ARGS, check=False, timeout=10)
    if code != 0:
        raise HTTPException(400, "当前项目没有被 Git 管理")
    _, remote_output = await run(*_BRANCH_LIST_REMOTE_ARGS, check=False, timeout=10)
    _, remote_names_output = await run("remote", check=False, timeout=5)
    local = [name for name in local_output.splitlines() if name]
    local_set = set(local)
    # remote 名本身可以带 "/"（如 team/foo），所以按真实 remote 列表取最长前缀，
    # 不能想当然地按第一个 "/" 切
    remote_names = _sorted_remote_names(remote_names_output)
    remote = []
    for name in remote_output.splitlines():
        if not name:
            continue
        short = _strip_remote_prefix(name, remote_names)
        # refs/remotes/origin/HEAD 的 short name 就是裸的 remote 名（"origin"），
        # 它是符号引用，不是能切过去的分支
        if not short or short in local_set:
            continue
        remote.append(name)
    return {"local": local, "remote": remote}


def _strip_remote_prefix(ref: str, remote_names: list[str]) -> str:
    """`origin/feature/x` → `feature/x`；remote 名带 "/" 时按最长前缀匹配。"""
    for remote_name in remote_names:
        prefix = f"{remote_name}/"
        if ref.startswith(prefix):
            return ref[len(prefix) :]
    # 没配 remote 却出现在 `git branch -r` 里，退回按第一个 "/" 切
    return ref.split("/", 1)[1] if "/" in ref else ""


def _sorted_remote_names(output: str) -> list[str]:
    """`git remote` 的输出按长度倒序，供最长前缀匹配用。"""
    return sorted((name for name in output.splitlines() if name), key=len, reverse=True)


async def _reject_busy_workspace(project_id: int) -> None:
    """智能体正在这个项目里写文件时不许切分支。

    前端那层门禁只是可用性提示：陈旧标签页、别的浏览器、别的用户、直接调 API
    都绕得过。这里是真正生效的那道，两个信号都在服务端可靠可查——

    - 看板任务：数据库状态，直接查
    - 前台对话：编排器的 running_tasks 就是当前在跑的会话

    没有用 WorkspaceLeaseRegistry：它的 key 是 `binding:host_path`，daemon 运行时
    要宿主机路径，而这里只有远端路径，算错不会报错、只会让守卫静默失效。真正的
    串行化见 #1563。
    """
    store = get_agent_board_store()
    tasks = await asyncio.to_thread(store.list_tasks, project_id)
    if any(
        task.assignee_type == "agent" and task.status == "running"
        for task in tasks
    ):
        raise HTTPException(409, "智能体正在这个项目里工作，请等它完成后再切换分支")
    engine = get_engine()
    linked_sessions = await asyncio.to_thread(store.list_sessions, project_id)
    states = await asyncio.gather(*(engine.has_running_chat(linked.session_id) for linked in linked_sessions))
    if any(states):
        raise HTTPException(409, "智能体正在这个项目里工作，请等它完成后再切换分支")



def _reject_subdirectory_checkout(prefix: str) -> None:
    if prefix.strip():
        raise HTTPException(
            409,
            "这个项目只是代码仓库里的一个文件夹，切换分支会连带改动仓库里的其他项目，"
            "请让智能体来处理",
        )


def _reject_option_like(*names: str) -> None:
    """挡掉以 `-` 开头的分支名。

    白名单挡不住这个：`git update-ref refs/heads/-f HEAD` 能真的建出一条叫 `-f`
    的分支，它会出现在 `git branch` 输出里，于是 `git checkout -f` 通过校验并把
    未提交改动全部丢弃——正好是这个接口承诺不做的事。
    """
    for name in names:
        if name.startswith("-"):
            raise HTTPException(422, "分支名不能以 - 开头")


def _checkout_args(
    branch: str, local: set[str], remote: set[str], remote_names: list[str]
) -> tuple[str, ...]:
    """把「用户点了哪条分支」翻译成 checkout 参数。"""
    _reject_option_like(branch)
    if branch in local:
        return ("checkout", branch)
    if branch not in remote:
        raise HTTPException(404, "分支不存在")
    # 远端分支：建一条同名本地分支。branches 接口已跟本地去过重，这里再挡一次，
    # 避免并发点击时重复创建
    short = _strip_remote_prefix(branch, remote_names)
    _reject_option_like(short)
    if not short:
        raise HTTPException(404, "分支不存在")
    if short in local:
        return ("checkout", short)
    # 不加 --track：起点是 remote-tracking 分支时 git 本来就会自动设上游，
    # 而 --track 在远端没配 fetch refspec 的仓库里会直接失败
    return ("checkout", "-b", short, branch)


@router.post("/projects/{project_id}/git/checkout")
async def checkout_project_branch(
    project_id: int,
    req: CheckoutBranchRequest,
    user_id: str = Depends(get_current_user_id),
):
    """切到已有分支；目标是远端分支时建一条同名本地分支跟踪它。

    不替用户处理未提交的改动：能带过去 git 就带过去，冲突时把 git 的原话返回，
    由用户决定先提交还是让智能体处理。

    项目只是某个大仓库里的子目录时拒绝切换：checkout 是仓库级操作，会连带换掉
    同仓库其他项目的文件，而调用方只知道自己这一个项目。commit-push 对同一条
    边界已有 409 守卫，这里保持一致。
    """
    branch = req.branch.strip()
    # 必须先鉴权再查忙碌状态：反过来的话，非成员拿别人的 project_id 调进来会收到
    # 409 而不是 404，等于泄露「这个项目存在且正在工作」；而且 list_tasks 带
    # _archive_stale_done_tasks 这个隐式写副作用，会落到他访问不到的项目上。
    project, runtime = await _daemon_project(project_id, user_id)
    async with _project_git_lock(project_id):
        await _reject_busy_workspace(project_id)
        if is_daemon_backed(runtime.runtime_type):
            _, prefix = await _daemon_git(
                runtime, project.workspace_path, "rev-parse", "--show-prefix", timeout=5
            )
            _reject_subdirectory_checkout(prefix)
            _, local_output = await _daemon_git(
                runtime, project.workspace_path, *_BRANCH_LIST_ARGS, timeout=10
            )
            _, remote_output = await _daemon_git(
                runtime, project.workspace_path, *_BRANCH_LIST_REMOTE_ARGS, timeout=10
            )
            _, remote_names_output = await _daemon_git(
                runtime, project.workspace_path, "remote", check=False, timeout=5
            )
            args = _checkout_args(
                branch,
                set(local_output.splitlines()),
                set(remote_output.splitlines()),
                _sorted_remote_names(remote_names_output),
            )
            # check=True：_daemon_git 失败时把 git 的原话直接抛成 400
            await _daemon_git(runtime, project.workspace_path, *args, timeout=30)
            _, current = await _daemon_git(
                runtime,
                project.workspace_path,
                "branch",
                "--show-current",
                check=False,
                timeout=5,
            )
            return {"ok": True, "branch": current.strip()}
        _, _, project_root = _resolve_project_root(project_id, user_id)
        if not await _is_git_worktree(project_root):
            raise HTTPException(400, "当前项目没有被 Git 管理")
        _, prefix, _ = await _run_git(
            project_root, "rev-parse", "--show-prefix", timeout=5
        )
        _reject_subdirectory_checkout(prefix)
        _, local_output, _ = await _run_git(
            project_root, *_BRANCH_LIST_ARGS, timeout=10
        )
        _, remote_output, _ = await _run_git(
            project_root, *_BRANCH_LIST_REMOTE_ARGS, timeout=10
        )
        _, remote_names_output, _ = await _run_git(
            project_root, "remote", check=False, timeout=5
        )
        args = _checkout_args(
            branch,
            set(local_output.splitlines()),
            set(remote_output.splitlines()),
            _sorted_remote_names(remote_names_output),
        )
        # check=True：git 拒绝时（例如本地改动会被覆盖）把它的原话抛成 400 给用户
        await _run_git(project_root, *args, timeout=30)
        _, current, _ = await _run_git(
            project_root, "branch", "--show-current", check=False, timeout=5
        )
        return {"ok": True, "branch": current.strip()}


@router.get("/projects/{project_id}/git/diff")
async def get_project_git_diff(
    project_id: int,
    path: str = Query(...),
    user_id: str = Depends(get_current_user_id),
):
    """Return diff for a single file. For untracked files, return the full content."""
    path = _validate_repo_relative_path(path)
    project, runtime = await _daemon_project(project_id, user_id)
    if is_daemon_backed(runtime.runtime_type):
        remote_file, _ = _remote_path(runtime, project.workspace_path, path)
        _, status_output = await _daemon_git(
            runtime,
            project.workspace_path,
            _NO_OPTIONAL_LOCKS,
            "status",
            "--porcelain=v1",
            "--",
            _literal_pathspec(path),
            check=False,
            timeout=5,
        )
        if status_output.strip().startswith("??"):
            raw_content = await read_daemon_file(
                runtime,
                root=project.workspace_path,
                path=remote_file,
            )
            if _looks_binary(raw_content):
                return {"type": "binary", "content": "", "truncated": False}
            content, truncated = _truncate_diff(
                raw_content.decode("utf-8", errors="replace")
            )
            return {"type": "new", "content": content, "truncated": truncated}

        # 尺寸预检：与本地分支同一道闸。daemon 会把完整命令输出收进内存再
        # 回传，超大单行文件必须在物化 diff 之前拦下（numstat 行数挡不住）。
        async def run_daemon(*args: str, timeout: float = 10, check: bool = True):
            return await _daemon_git(
                runtime, project.workspace_path, *args, timeout=timeout, check=check
            )

        _, daemon_prefix = await run_daemon(
            "rev-parse", "--show-prefix", check=False, timeout=5
        )
        daemon_repo_path = f"{daemon_prefix.strip()}{path}"
        daemon_head_type = await _object_type(run_daemon, f"HEAD:{daemon_repo_path}")
        if daemon_head_type == "tree":
            raise HTTPException(422, "只能查看单个文件的改动")
        # 尺寸探测失败必须拒绝而不是当 0：HEAD/暂存区都小、工作区被换成超大
        # 文件时，当 0 恰好放行了这道闸要拦的场景
        info = await daemon_request(
            runtime,
            "path_info",
            {"path": remote_file, "root": project.workspace_path},
        )
        if not isinstance(info, dict):
            raise HTTPException(502, "无法读取文件大小，请稍后重试")
        # HEAD 里是 blob（含符号链接）时不按目录拒绝：path_info 会跟随符号链接
        if info.get("is_dir") and daemon_head_type != "blob":
            raise HTTPException(422, "只能查看单个文件的改动")
        try:
            worktree_size = int(info.get("size") or 0) if info.get("exists") else 0
        except (TypeError, ValueError) as exc:
            raise HTTPException(502, "无法读取文件大小，请稍后重试") from exc
        largest = max(
            await _blob_size(run_daemon, f"HEAD:{daemon_repo_path}"),
            await _blob_size(run_daemon, f":0:{daemon_repo_path}"),
            worktree_size,
        )
        if largest > _DIFF_MAX_BLOB_BYTES:
            return {
                "type": "diff",
                "content": f"(这个文件约 {largest // 1_000_000}MB，超出可展示范围)",
                "truncated": True,
            }

        _, numstat_output = await _daemon_git(
            runtime,
            project.workspace_path,
            "diff",
            *_DIFF_SAFETY_ARGS,
            "HEAD",
            "--numstat",
            "--",
            _literal_pathspec(path),
            check=False,
            timeout=10,
        )
        if _numstat_reports_binary(numstat_output):
            return {"type": "binary", "content": "", "truncated": False}
        _, diff_output = await _daemon_git(
            runtime,
            project.workspace_path,
            "diff",
            *_DIFF_SAFETY_ARGS,
            "HEAD",
            "--",
            _literal_pathspec(path),
            check=False,
            timeout=10,
        )
        if not diff_output:
            _, diff_output = await _daemon_git(
                runtime,
                project.workspace_path,
                "diff",
                *_DIFF_SAFETY_ARGS,
                "--cached",
                "--",
                _literal_pathspec(path),
                check=False,
                timeout=10,
            )
        content, truncated = _truncate_diff(diff_output)
        return {
            "type": "diff",
            "content": content or "(没有差异)",
            "truncated": truncated,
        }
    _, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    _, _, file_path = _resolve_project_relative_path(project_id, path, user_id)

    _, status_output, _ = await _run_git(
        project_root,
        _NO_OPTIONAL_LOCKS,
        "status",
        "--porcelain=v1",
        "--",
        _literal_pathspec(path),
        check=False,
        timeout=5,
    )
    is_untracked = status_output.strip().startswith("??")

    if is_untracked:
        if not file_path.is_file():
            raise HTTPException(404, "文件不存在")
        # 先看尺寸再读取，避免超大生成物整块进内存（daemon 分支由 RPC 尺寸边界兜底）
        file_size = file_path.stat().st_size
        if file_size > _DIFF_MAX_BLOB_BYTES:
            return {
                "type": "new",
                "content": f"(这个文件约 {file_size // 1_000_000}MB，超出可展示范围)",
                "truncated": True,
            }
        try:
            raw_bytes = await asyncio.to_thread(file_path.read_bytes)
        except Exception:
            raw_bytes = "(无法读取文件内容)".encode()
        if _looks_binary(raw_bytes):
            return {"type": "binary", "content": "", "truncated": False}
        content, truncated = _truncate_diff(raw_bytes.decode(errors="replace"))
        return {"type": "new", "content": content, "truncated": truncated}

    # 尺寸预检：文件被换成超大单行内容时 numstat 只报 1 行改动，挡不住完整
    # diff 先整块进内存。HEAD/暂存区/工作区三侧任一超限就拒绝物化 diff，
    # 与历史版本 diff、未跟踪文件保持同一道闸。
    async def run_local(*args: str, timeout: float = 10, check: bool = True):
        code, stdout, _ = await _run_git(
            project_root, *args, timeout=timeout, check=check
        )
        return code, stdout

    _, prefix, _ = await _run_git(
        project_root, "rev-parse", "--show-prefix", check=False, timeout=5
    )
    repo_path = f"{prefix.strip()}{path}"
    # 符号链接在 git 里是单个 blob（内容为目标路径），即使指向目录也允许查看；
    # is_dir() 会跟随符号链接，必须排除
    if (file_path.is_dir() and not file_path.is_symlink()) or await _object_type(
        run_local, f"HEAD:{repo_path}"
    ) == "tree":
        raise HTTPException(422, "只能查看单个文件的改动")
    largest = max(
        await _blob_size(run_local, f"HEAD:{repo_path}"),
        await _blob_size(run_local, f":0:{repo_path}"),
        file_path.stat().st_size if file_path.is_file() else 0,
    )
    if largest > _DIFF_MAX_BLOB_BYTES:
        return {
            "type": "diff",
            "content": f"(这个文件约 {largest // 1_000_000}MB，超出可展示范围)",
            "truncated": True,
        }

    _, numstat_output, _ = await _run_git(
        project_root,
        "diff",
        *_DIFF_SAFETY_ARGS,
        "HEAD",
        "--numstat",
        "--",
        _literal_pathspec(path),
        check=False,
        timeout=10,
    )
    if _numstat_reports_binary(numstat_output):
        return {"type": "binary", "content": "", "truncated": False}
    _, diff_output, _ = await _run_git(
        project_root,
        "diff",
        *_DIFF_SAFETY_ARGS,
        "HEAD",
        "--",
        _literal_pathspec(path),
        check=False,
        timeout=10,
    )
    if not diff_output:
        _, diff_output, _ = await _run_git(
            project_root,
            "diff",
            *_DIFF_SAFETY_ARGS,
            "--cached",
            "--",
            _literal_pathspec(path),
            check=False,
            timeout=10,
        )
    content, truncated = _truncate_diff(diff_output)
    return {
        "type": "diff",
        "content": content or "(没有差异)",
        "truncated": truncated,
    }


@router.post("/projects/{project_id}/git/commit-push")
async def commit_and_push_project(
    project_id: int,
    req: CommitProjectRequest,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = await _daemon_project(project_id, user_id)
    message = req.message.strip()
    if not message:
        raise HTTPException(422, "提交说明不能为空")
    async with _project_git_lock(project_id):
        if is_daemon_backed(runtime.runtime_type):
            _, staged_output = await _daemon_git(
                runtime,
                project.workspace_path,
                "diff",
                "--cached",
                "--name-only",
                "--",
                ".",
                timeout=10,
            )
            if not staged_output:
                raise HTTPException(400, "没有已暂存的变更，请先添加变更")
            _, all_staged_output = await _daemon_git(
                runtime,
                project.workspace_path,
                "diff",
                "--cached",
                "--name-only",
                timeout=10,
            )
            if set(all_staged_output.splitlines()) != set(staged_output.splitlines()):
                raise HTTPException(
                    409,
                    "同一代码仓库的其他文件夹还有待提交修改，本次不会把它们混入项目提交",
                )
            # daemon 是用户自己的机器：name/email 都配齐才算有身份、予以尊重；
            # 半配置（只有其一）时 git 会拿系统账号猜另一半或直接报错，
            # 一律整对注入，保证作者身份完整且确定
            _config_code, config_output = await _daemon_git(
                runtime,
                project.workspace_path,
                "config",
                "--list",
                check=False,
                timeout=5,
            )
            identity_env: dict[str, str] | None = None
            if not _has_full_identity(
                _parse_identity_config(config_output)
            ) and not await _daemon_has_complete_git_identity_env(
                runtime, project.workspace_path
            ):
                # daemon 环境可能残留半套 GIT_AUTHOR_*/GIT_COMMITTER_*；
                # -c 无法覆盖环境变量，单命令环境覆盖才能保证身份完整。
                name, email = await asyncio.to_thread(_commit_identity, user_id)
                identity_env = {
                    "GIT_AUTHOR_NAME": name,
                    "GIT_AUTHOR_EMAIL": email,
                    "GIT_COMMITTER_NAME": name,
                    "GIT_COMMITTER_EMAIL": email,
                }
            await _daemon_git(
                runtime,
                project.workspace_path,
                "commit",
                "-m",
                message,
                timeout=30,
                env=identity_env,
            )
            _, branch = await _daemon_git(
                runtime,
                project.workspace_path,
                "branch",
                "--show-current",
                check=False,
                timeout=5,
            )
            _, head = await _daemon_git(
                runtime,
                project.workspace_path,
                "rev-parse",
                "HEAD",
                timeout=5,
            )
            return {"ok": True, "branch": branch or "HEAD", "head": head}
        _project, _user_home, project_root = _resolve_project_root(project_id, user_id)
        if not await _is_git_worktree(project_root):
            raise HTTPException(400, "当前项目没有被 Git 管理")
        _, staged_output, _ = await _run_git(
            project_root,
            "diff",
            "--cached",
            "--name-only",
            "--",
            ".",
            timeout=10,
        )
        if not staged_output:
            raise HTTPException(400, "没有已暂存的变更，请先添加变更")
        _, all_staged_output, _ = await _run_git(
            project_root, "diff", "--cached", "--name-only", timeout=10
        )
        if set(all_staged_output.splitlines()) != set(staged_output.splitlines()):
            raise HTTPException(
                409,
                "同一代码仓库的其他文件夹还有待提交修改，本次不会把它们混入项目提交",
            )

        # 沙盒运行时的提交在服务进程里执行：服务进程的 HOME 不是这个用户的，
        # 全局 gitconfig 和进程环境里的 GIT_AUTHOR_*/GIT_COMMITTER_* 都属于服务
        # 自己，绝不能拿来给用户签名。仓库自己的身份（local/worktree 作用域，
        # 含 include 引入，user.* 或 author.*/committer.*）配齐就用它，否则用
        # 该用户的兜底身份；两种来源都解析成四项环境变量显式注入——服务全局
        # 若配有更具体的 author.*/committer.* 会压过仓库级 user.*，只有环境
        # 变量能保证提交身份完全由这里决定。
        commit_env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith(("GIT_AUTHOR_", "GIT_COMMITTER_"))
        }
        _config_code, config_output, _err = await _run_git(
            project_root,
            "config",
            "--includes",
            "--show-scope",
            "--list",
            "-z",
            check=False,
            timeout=5,
        )
        repo_config = _parse_identity_config_z(config_output)
        if _has_full_identity(repo_config):
            commit_env.update(_resolve_identity_env(repo_config))
        else:
            name, email = await asyncio.to_thread(_commit_identity, user_id)
            commit_env.update(
                GIT_AUTHOR_NAME=name,
                GIT_AUTHOR_EMAIL=email,
                GIT_COMMITTER_NAME=name,
                GIT_COMMITTER_EMAIL=email,
            )
        await _run_git(
            project_root, "commit", "-m", message, env=commit_env, timeout=30
        )
        _, branch, _ = await _run_git(
            project_root, "branch", "--show-current", check=False, timeout=5
        )
        _, head, _ = await _run_git(project_root, "rev-parse", "HEAD", timeout=5)
        return {"ok": True, "branch": branch or "HEAD", "head": head}
