"""Project file and Git routes for Agent Board."""

from __future__ import annotations

import asyncio
import base64
import re
import shlex
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Awaitable, Callable
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from ..deps import get_current_user_id
from .agent_board import (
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

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])


class UpdateProjectFileRequest(BaseModel):
    content: str


class CommitProjectRequest(BaseModel):
    message: str


class StageGitFileRequest(BaseModel):
    path: str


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


def _git_shell_command(runtime: ProjectRuntime, *args: str) -> str:
    if (runtime.daemon_os or "").lower().startswith("windows"):
        quoted = ["'" + arg.replace("'", "''") + "'" for arg in args]
        return "git " + " ".join(quoted)
    return shlex.join(["git", *args])


async def _daemon_git(
    runtime: ProjectRuntime,
    project_path: str,
    *args: str,
    timeout: float = 20,
    check: bool = True,
) -> tuple[int, str]:
    result = await daemon_execute_command(
        runtime,
        command=_git_shell_command(runtime, *args),
        cwd=project_path,
        timeout=timeout,
    )
    code = int(result.get("exit_code", 1)) if isinstance(result, dict) else 1
    output = (
        str(result.get("output") or "").rstrip("\r\n")
        if isinstance(result, dict)
        else ""
    )
    if check and code != 0:
        raise HTTPException(400, output or f"Git 命令失败: {code}")
    return code, output


def _daemon_project(project_id: int, user_id: str):
    project = _get_project_or_404(project_id, user_id)
    runtime = project_runtime(project_id, user_id)
    return project, runtime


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


def _project_git_runner(project_id: int, user_id: str) -> GitRunner:
    """Resolve the project once and return a bounded git runner for its runtime."""
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":

        async def run_daemon(*args: str, timeout: float = 10, check: bool = True):
            code, output = await _daemon_git(
                runtime, project.workspace_path, *args, timeout=timeout, check=check
            )
            # daemon 进程在用户自己的机器上，其内存不是多租户边界；
            # 这里保证回传内容进入服务进程前有同一道预算
            if len(output) > _GIT_OUTPUT_MAX_BYTES:
                raise HTTPException(413, "这个版本的内容过大，超出可展示范围")
            return code, output

        return run_daemon
    _, _, project_root = _resolve_project_root(project_id, user_id)

    async def run_local(*args: str, timeout: float = 10, check: bool = True):
        code, output = await _run_git_bounded(
            project_root, *args, timeout=timeout
        )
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
    run = _project_git_runner(project_id, user_id)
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
    run = _project_git_runner(project_id, user_id)
    # 先看提交对象尺寸（含完整提交说明）再决定展开哪些字段：
    # 恶意仓库可以塞进超大提交说明，%s/%b 都会让完整内容先被收集进内存
    include_text = (
        0 < await _blob_size(run, sha) <= _COMMIT_OBJECT_MAX_BYTES
    )
    meta_format = (
        _COMMIT_META_FORMAT if include_text else _COMMIT_META_MINIMAL_FORMAT
    )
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
            "diff", *_DIFF_SAFETY_ARGS, "--numstat", "-z", "--no-renames",
            "--relative", f"{sha}^1", sha, "--", ".",
        )
    else:
        numstat_args = (
            "show", *_DIFF_SAFETY_ARGS, "--numstat", "-z", "--no-renames",
            "--format=", "--relative", sha, "--", ".",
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
    run = _project_git_runner(project_id, user_id)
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
            "diff", *_DIFF_SAFETY_ARGS, "--numstat", "--no-renames",
            "--relative", f"{sha}^1", sha,
        )
        diff_args = (
            "diff", *_DIFF_SAFETY_ARGS, "--no-renames", "--relative", f"{sha}^1", sha,
        )
    else:
        numstat_args = (
            "show", *_DIFF_SAFETY_ARGS, "--numstat", "--no-renames",
            "--format=", "--relative", sha,
        )
        diff_args = (
            "show", *_DIFF_SAFETY_ARGS, "--no-renames", "--format=", "--relative", sha,
        )
    # numstat 预检：服务端自行拦下二进制与超大改动，不依赖前端调用顺序。
    # ponytail: 行数预算挡不住单行超长文件（如 minified JS），残余部分由截断闸兜底
    _, numstat_output = await run(
        "-c", "core.quotepath=false", *numstat_args, "--", _literal_pathspec(path),
        check=False, timeout=15,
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
        "-c", "core.quotepath=false", *diff_args, "--", _literal_pathspec(path),
        check=False, timeout=15,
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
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
    _, user_home, resolved = _resolve_project_file_path(
        project_id, dir_path, user_id
    )
    if not resolved.is_dir():
        return []
    try:
        children = sorted(
            resolved.iterdir(),
            key=lambda item: (not item.is_dir(), item.name.lower()),
        )
    except PermissionError as exc:
        raise HTTPException(403, "无权访问该目录") from exc
    return [
        {
            "name": child.name,
            "path": _to_user_visible_path(child, user_home),
            "is_dir": child.is_dir(),
        }
        for child in children
        if child.name != ".git"
    ]


@router.get("/projects/{project_id}/files-raw/{file_path:path}")
async def read_project_file_raw(
    project_id: int,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        raw_content = await read_daemon_file(
            runtime,
            root=project.workspace_path,
            path=path,
        )
        try:
            content = raw_content.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(415, "仅支持 UTF-8 文本文件") from exc
        return {"path": path, "name": name, "content": content}
    _, user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    if not resolved.exists() or not resolved.is_file():
        raise HTTPException(404, "文件不存在")
    try:
        content = resolved.read_text(encoding="utf-8")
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        path, name = _remote_path(runtime, project.workspace_path, file_path)
        encoded = base64.b64encode(req.content.encode("utf-8")).decode("ascii")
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
            "bytes_written": len(req.content.encode("utf-8")),
        }
    _, user_home, resolved = _resolve_project_file_path(project_id, file_path, user_id)
    try:
        resolved.parent.mkdir(parents=True, exist_ok=True)
        resolved.write_text(req.content, encoding="utf-8")
    except OSError as exc:
        raise HTTPException(500, f"保存文件失败: {exc}") from exc
    return {
        "path": _to_user_visible_path(resolved, user_home),
        "name": resolved.name,
        "bytes_written": len(req.content.encode("utf-8")),
    }


@router.get("/projects/{project_id}/git/status")
async def get_project_git_status(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    remote_project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        code, _ = await _daemon_git(
            runtime,
            remote_project.workspace_path,
            "rev-parse",
            "--is-inside-work-tree",
            check=False,
            timeout=5,
        )
        if code != 0:
            return {
                "is_git": False,
                "has_project_repo": False,
                "project_repo": "",
                "branch": "",
                "remote_url": "",
                "changes": [],
            }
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
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
            timeout=10,
        )
        return {
            "is_git": True,
            "has_project_repo": has_project_repo,
            "project_repo": display_remote_url,
            "branch": branch or "HEAD",
            "remote_url": display_remote_url,
            "changes": _parse_porcelain_status(
                status_output,
                path_prefix=path_prefix,
            ),
        }
    project, _, project_root = _resolve_project_root(project_id, user_id)
    if not project_root.exists() or not project_root.is_dir():
        raise HTTPException(404, "项目目录不存在")

    if not await _is_git_worktree(project_root):
        return {
            "is_git": False,
            "has_project_repo": False,
            "project_repo": "",
            "branch": "",
            "remote_url": "",
            "changes": [],
        }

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
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--",
        ".",
        timeout=10,
    )
    remote_url = remote_url.strip()
    has_project_repo = bool(remote_url)
    display_remote_url = display_git_url(remote_url)
    return {
        "is_git": True,
        "has_project_repo": has_project_repo,
        "project_repo": display_remote_url,
        "branch": branch or "HEAD",
        "remote_url": display_remote_url,
        "changes": _parse_porcelain_status(
            status_output,
            path_prefix=path_prefix,
        ),
    }


@router.post("/projects/{project_id}/git/init")
async def init_project_git(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
):
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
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
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        _remote_path(runtime, project.workspace_path, req.path)
        await _daemon_git(runtime, project.workspace_path, "add", "--", req.path)
        return {"ok": True}
    _, _, project_root = _resolve_project_root(project_id, user_id)
    if not await _is_git_worktree(project_root):
        raise HTTPException(400, "当前项目没有被 Git 管理")
    _resolve_project_relative_path(project_id, req.path, user_id)
    await _run_git(project_root, "add", "--", req.path, timeout=20)
    return {"ok": True}


@router.get("/projects/{project_id}/git/diff")
async def get_project_git_diff(
    project_id: int,
    path: str = Query(...),
    user_id: str = Depends(get_current_user_id),
):
    """Return diff for a single file. For untracked files, return the full content."""
    path = _validate_repo_relative_path(path)
    project, runtime = _daemon_project(project_id, user_id)
    if runtime.runtime_type == "daemon":
        remote_file, _ = _remote_path(runtime, project.workspace_path, path)
        _, status_output = await _daemon_git(
            runtime,
            project.workspace_path,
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
        daemon_head_type = await _object_type(
            run_daemon, f"HEAD:{daemon_repo_path}"
        )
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
            raw_bytes = file_path.read_bytes()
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
    if (
        (file_path.is_dir() and not file_path.is_symlink())
        or await _object_type(run_local, f"HEAD:{repo_path}") == "tree"
    ):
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
    project, runtime = _daemon_project(project_id, user_id)
    message = req.message.strip()
    if not message:
        raise HTTPException(422, "提交说明不能为空")
    if runtime.runtime_type == "daemon":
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
        await _daemon_git(
            runtime, project.workspace_path, "commit", "-m", message, timeout=30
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

    await _run_git(project_root, "commit", "-m", message, timeout=30)
    _, branch, _ = await _run_git(
        project_root, "branch", "--show-current", check=False, timeout=5
    )
    _, head, _ = await _run_git(project_root, "rev-parse", "HEAD", timeout=5)
    return {"ok": True, "branch": branch or "HEAD", "head": head}
