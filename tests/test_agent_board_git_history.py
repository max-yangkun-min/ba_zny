"""提交历史只读接口：git/log 分页、commit 详情、单文件 diff 与截断闸。"""

from __future__ import annotations

import asyncio
import os
import shlex
import subprocess
from pathlib import Path
from types import MethodType, SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from blade_agent.host._engine_runtime import EngineRuntimeMixin
from blade_agent.host.runner_port import RunState
from blade_agent.server.routes import agent_board as board_routes
from blade_agent.server.routes import agent_board_git as git_routes
from blade_agent.server.routes import (
    _agent_board_runtime_binding as binding_routes,
)
from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime


async def _async_project_runtime(project, runtime: ProjectRuntime):  # noqa: ANN001, ANN201
    return project, runtime


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def _stub_busy_signals(monkeypatch, *, tasks=(), sessions=(), states=None):
    """Keep the real async Engine state query; isolate its runner transport."""
    store = SimpleNamespace(
        list_tasks=lambda _pid: list(tasks),
        list_sessions=lambda _pid: list(sessions),
    )
    monkeypatch.setattr(git_routes, "get_agent_board_store", lambda: store)
    runner = SimpleNamespace(state=AsyncMock(
        side_effect=lambda sid: (states or {}).get(sid, RunState(sid, status="idle")),
    ))
    engine = SimpleNamespace(runner=runner)
    engine.has_running_chat = MethodType(EngineRuntimeMixin.has_running_chat, engine)
    monkeypatch.setattr(git_routes, "get_engine", lambda: engine)
    return runner


@pytest.fixture()
def repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project_root = tmp_path / "project"
    project_root.mkdir()
    _git(project_root, "init", "-b", "main")
    _git(project_root, "config", "user.email", "test@example.com")
    _git(project_root, "config", "user.name", "Tester")
    project = SimpleNamespace(workspace_path=str(project_root))
    runtime = ProjectRuntime(
        runtime_type="sandbox", home_path="/root", host_home=tmp_path
    )
    monkeypatch.setattr(
        git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(
        git_routes,
        "_resolve_project_root",
        lambda *_args: (project, tmp_path, project_root),
    )
    monkeypatch.setattr(
        git_routes,
        "_resolve_project_relative_path",
        lambda _pid, path, _uid: (project, tmp_path, project_root / path),
    )
    # checkout 的守卫要查「项目里有没有智能体在跑」；默认给一个都不在跑的桩，
    # 需要验证守卫本身的用例再用 _stub_busy_signals 覆盖
    _stub_busy_signals(monkeypatch)
    return project_root


def _commit(repo_path: Path, name: str, content: str, message: str) -> str:
    (repo_path / name).write_text(content, encoding="utf-8")
    _git(repo_path, "add", name)
    _git(repo_path, "commit", "-m", message)
    return _git(repo_path, "rev-parse", "HEAD")


@pytest.mark.asyncio
async def test_git_log_paginates_and_orders(repo: Path) -> None:
    shas = [_commit(repo, "a.txt", str(i), f"提交 {i}") for i in range(5)]

    page1 = await git_routes.get_project_git_log(1, cursor=0, limit=2, user_id="u1")
    assert [c["sha"] for c in page1["commits"]] == [shas[4], shas[3]]
    assert page1["next_cursor"] == 2
    assert page1["commits"][0]["subject"] == "提交 4"
    assert page1["commits"][0]["author"] == "Tester"
    assert "main" in page1["commits"][0]["refs"]

    page3 = await git_routes.get_project_git_log(1, cursor=4, limit=2, user_id="u1")
    assert [c["sha"] for c in page3["commits"]] == [shas[0]]
    assert page3["next_cursor"] is None


@pytest.mark.asyncio
async def test_git_log_snapshot_head_survives_new_commits(repo: Path) -> None:
    shas = [_commit(repo, "a.txt", str(i), f"提交 {i}") for i in range(4)]
    page1 = await git_routes.get_project_git_log(1, cursor=0, limit=2, user_id="u1")
    assert page1["head"] == shas[3]

    # 浏览期间智能体又提交了：带 head 快照翻页不受影响
    _commit(repo, "a.txt", "new", "新提交")
    page2 = await git_routes.get_project_git_log(
        1, cursor=2, limit=2, user_id="u1", head=page1["head"]
    )
    assert [c["sha"] for c in page2["commits"]] == [shas[1], shas[0]]
    assert page2["next_cursor"] is None


@pytest.mark.asyncio
async def test_git_log_empty_and_non_git(repo: Path) -> None:
    # 空仓库（HEAD 未诞生）
    result = await git_routes.get_project_git_log(1, cursor=0, limit=10, user_id="u1")
    assert result == {"commits": [], "next_cursor": None, "head": None}


@pytest.mark.asyncio
async def test_git_log_excludes_blade_refs_from_decorations(repo: Path) -> None:
    sha = _commit(repo, "a.txt", "x", "基线")
    _git(repo, "update-ref", "refs/blade/checkpoints/1", sha)
    result = await git_routes.get_project_git_log(1, cursor=0, limit=10, user_id="u1")
    refs = result["commits"][0]["refs"]
    assert "main" in refs
    assert not any("blade" in ref for ref in refs)


@pytest.mark.asyncio
async def test_commit_detail_numstat(repo: Path) -> None:
    _commit(repo, "a.txt", "line1\n", "第一版")
    (repo / "b.bin").write_bytes(b"\x00\x01\x02")
    (repo / "a.txt").write_text("line1\nline2\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", "第二版")
    sha = _git(repo, "rev-parse", "HEAD")

    detail = await git_routes.get_project_git_commit(1, sha, user_id="u1")
    assert detail["sha"] == sha
    assert detail["subject"] == "第二版"
    by_path = {f["path"]: f for f in detail["files"]}
    assert by_path["a.txt"]["additions"] == 1
    assert by_path["a.txt"]["binary"] is False
    assert by_path["b.bin"]["binary"] is True
    assert detail["truncated_files"] == 0


@pytest.mark.asyncio
async def test_commit_detail_root_and_merge(repo: Path) -> None:
    root_sha = _commit(repo, "a.txt", "base\n", "根提交")
    root = await git_routes.get_project_git_commit(1, root_sha, user_id="u1")
    assert [f["path"] for f in root["files"]] == ["a.txt"]

    _git(repo, "checkout", "-b", "feature")
    _commit(repo, "feature.txt", "f\n", "分支提交")
    _git(repo, "checkout", "main")
    _commit(repo, "main.txt", "m\n", "主线提交")
    _git(repo, "merge", "--no-ff", "-m", "合并分支", "feature")
    merge_sha = _git(repo, "rev-parse", "HEAD")

    merge = await git_routes.get_project_git_commit(1, merge_sha, user_id="u1")
    assert len(merge["parents"]) == 2
    # merge 对比第一父：应看到分支带来的文件
    assert [f["path"] for f in merge["files"]] == ["feature.txt"]


@pytest.mark.asyncio
async def test_renamed_file_shows_real_paths(repo: Path) -> None:
    _commit(repo, "old.txt", "same content\n" * 30, "旧文件")
    (repo / "old.txt").rename(repo / "new.txt")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", "重命名")
    sha = _git(repo, "rev-parse", "HEAD")

    # 重命名按删除+新增两条真实路径展示，可直接用于拉取 diff
    detail = await git_routes.get_project_git_commit(1, sha, user_id="u1")
    paths = sorted(f["path"] for f in detail["files"])
    assert paths == ["new.txt", "old.txt"]
    diff = await git_routes.get_project_git_commit_diff(
        1, sha, path="new.txt", user_id="u1"
    )
    assert "+same content" in diff["content"]


@pytest.mark.asyncio
async def test_commit_diff_and_truncation(repo: Path) -> None:
    _commit(repo, "a.txt", "old\n", "第一版")
    sha = _commit(repo, "a.txt", "new\n", "第二版")

    result = await git_routes.get_project_git_commit_diff(
        1, sha, path="a.txt", user_id="u1"
    )
    assert result["truncated"] is False
    assert "-old" in result["content"]
    assert "+new" in result["content"]

    # 超大改动被 numstat 预检直接拦下，不再拉取完整 diff
    big = "\n".join(f"line {i}" for i in range(9000)) + "\n"
    big_sha = _commit(repo, "big.txt", big, "大文件")
    truncated = await git_routes.get_project_git_commit_diff(
        1, big_sha, path="big.txt", user_id="u1"
    )
    assert truncated["truncated"] is True
    assert "超出可展示范围" in truncated["content"]

    # 二进制文件由服务端自行判定，不依赖前端先查文件清单
    (repo / "b.bin").write_bytes(bytes(range(256)))
    _git(repo, "add", "b.bin")
    _git(repo, "commit", "-m", "二进制")
    bin_sha = _git(repo, "rev-parse", "HEAD")
    binary = await git_routes.get_project_git_commit_diff(
        1, bin_sha, path="b.bin", user_id="u1"
    )
    assert binary["type"] == "binary"


@pytest.mark.asyncio
async def test_subdirectory_project_sees_scoped_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repository = tmp_path / "monorepo"
    repository.mkdir()
    _git(repository, "init", "-b", "main")
    _git(repository, "config", "user.email", "test@example.com")
    _git(repository, "config", "user.name", "Tester")
    project_root = repository / "apps" / "a"
    project_root.mkdir(parents=True)
    sibling = repository / "apps" / "b"
    sibling.mkdir(parents=True)

    (project_root / "a.txt").write_text("a\n", encoding="utf-8")
    _git(repository, "add", "-A")
    _git(repository, "commit", "-m", "项目 a 的提交")
    a_sha = _git(repository, "rev-parse", "HEAD")
    (sibling / "b.txt").write_text("b\n", encoding="utf-8")
    _git(repository, "add", "-A")
    _git(repository, "commit", "-m", "邻居项目 b 的提交")

    project = SimpleNamespace(workspace_path=str(project_root))
    runtime = ProjectRuntime(
        runtime_type="sandbox", home_path="/root", host_home=tmp_path
    )
    monkeypatch.setattr(
        git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    monkeypatch.setattr(
        git_routes,
        "_resolve_project_root",
        lambda *_args: (project, tmp_path, project_root),
    )

    # 只动过邻居目录的分支 + merge：不应出现在本项目的历史里
    _git(repository, "checkout", "-b", "sibling-only")
    (sibling / "b2.txt").write_text("b2\n", encoding="utf-8")
    _git(repository, "add", "-A")
    _git(repository, "commit", "-m", "邻居分支提交")
    _git(repository, "checkout", "main")
    _git(repository, "merge", "--no-ff", "-m", "合并邻居分支", "sibling-only")

    # 历史只包含动过本项目目录的提交
    log = await git_routes.get_project_git_log(1, cursor=0, limit=10, user_id="u1")
    assert [c["subject"] for c in log["commits"]] == ["项目 a 的提交"]

    # 文件清单与 diff 的路径是项目相对路径
    detail = await git_routes.get_project_git_commit(1, a_sha, user_id="u1")
    assert [f["path"] for f in detail["files"]] == ["a.txt"]
    diff = await git_routes.get_project_git_commit_diff(
        1, a_sha, path="a.txt", user_id="u1"
    )
    assert "+a" in diff["content"]


@pytest.mark.asyncio
async def test_commit_endpoints_reject_bad_input(repo: Path) -> None:
    _commit(repo, "a.txt", "x", "基线")
    with pytest.raises(HTTPException) as exc:
        await git_routes.get_project_git_commit(1, "not-a-sha", user_id="u1")
    assert exc.value.status_code == 422

    with pytest.raises(HTTPException) as exc:
        await git_routes.get_project_git_commit(1, "deadbeef", user_id="u1")
    assert exc.value.status_code == 404

    sha = _git(repo, "rev-parse", "HEAD")
    # pathspec magic（如 :(top)）可穿透子目录项目的范围限制，必须拒绝
    for bad_path in ("../outside.txt", "/etc/passwd", "", ":(top)apps/b/x.txt", ":/x"):
        with pytest.raises(HTTPException) as exc:
            await git_routes.get_project_git_commit_diff(
                1, sha, path=bad_path, user_id="u1"
            )
        assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_uncommitted_diff_gets_truncation_gate(repo: Path) -> None:
    _commit(repo, "a.txt", "base\n", "基线")
    (repo / "huge.txt").write_text(
        "\n".join(f"line {i}" for i in range(9000)), encoding="utf-8"
    )
    result = await git_routes.get_project_git_diff(1, path="huge.txt", user_id="u1")
    assert result["type"] == "new"
    assert result["truncated"] is True


@pytest.mark.asyncio
async def test_uncommitted_diff_rejects_oversized_untracked_file(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 超大未跟踪文件先看尺寸，不整块读进内存
    monkeypatch.setattr(git_routes, "_DIFF_MAX_BLOB_BYTES", 1000)
    _commit(repo, "a.txt", "base\n", "基线")
    (repo / "bundle.js").write_text("x" * 5000, encoding="utf-8")
    result = await git_routes.get_project_git_diff(1, path="bundle.js", user_id="u1")
    assert result["truncated"] is True
    assert "超出可展示范围" in result["content"]


@pytest.mark.asyncio
async def test_uncommitted_diff_detects_binary(repo: Path) -> None:
    _commit(repo, "a.txt", "base\n", "基线")
    # 未跟踪的二进制文件
    (repo / "photo.bin").write_bytes(b"\x00\x01" * 100)
    untracked = await git_routes.get_project_git_diff(1, path="photo.bin", user_id="u1")
    assert untracked["type"] == "binary"
    # 已跟踪的二进制文件被修改
    (repo / "logo.bin").write_bytes(bytes(range(256)))
    _git(repo, "add", "logo.bin")
    _git(repo, "commit", "-m", "二进制基线")
    (repo / "logo.bin").write_bytes(bytes(reversed(range(256))))
    tracked = await git_routes.get_project_git_diff(1, path="logo.bin", user_id="u1")
    assert tracked["type"] == "binary"


@pytest.mark.asyncio
async def test_commit_diff_rejects_oversized_blob(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 单行超大文件：行数极少但字节巨大，必须被 blob 尺寸预检拦下
    monkeypatch.setattr(git_routes, "_DIFF_MAX_BLOB_BYTES", 1000)
    sha = _commit(repo, "bundle.js", "x" * 5000 + "\n", "单行大文件")
    result = await git_routes.get_project_git_commit_diff(
        1, sha, path="bundle.js", user_id="u1"
    )
    assert result["truncated"] is True
    assert "超出可展示范围" in result["content"]


@pytest.mark.asyncio
async def test_uncommitted_diff_rejects_oversized_tracked_file(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 已跟踪文件被换成超大单行内容：numstat 只报 1 行，必须靠尺寸预检拦下
    monkeypatch.setattr(git_routes, "_DIFF_MAX_BLOB_BYTES", 1000)
    _commit(repo, "bundle.js", "small\n", "基线")
    (repo / "bundle.js").write_text("x" * 5000, encoding="utf-8")
    result = await git_routes.get_project_git_diff(1, path="bundle.js", user_id="u1")
    assert result["truncated"] is True
    assert "超出可展示范围" in result["content"]

    # 超大内容只进了暂存区、工作区已还原：--cached 回退路径同样要被拦下
    _git(repo, "add", "bundle.js")
    (repo / "bundle.js").write_text("small\n", encoding="utf-8")
    staged = await git_routes.get_project_git_diff(1, path="bundle.js", user_id="u1")
    assert staged["truncated"] is True
    assert "超出可展示范围" in staged["content"]


@pytest.mark.asyncio
async def test_commit_files_with_special_chars_roundtrip(repo: Path) -> None:
    # 文件名含制表符/引号时，非 -z 的 numstat 会输出带引号的展示形式，
    # 拿它当 pathspec 查 diff 会查空；-z 输出真实路径才能闭环
    name = 'tab\tand"quote.txt'
    sha = _commit(repo, name, "content\n", "特殊文件名")
    detail = await git_routes.get_project_git_commit(1, sha, user_id="u1")
    assert [f["path"] for f in detail["files"]] == [name]
    diff = await git_routes.get_project_git_commit_diff(1, sha, path=name, user_id="u1")
    assert diff["type"] == "diff"
    assert "content" in diff["content"]


@pytest.mark.asyncio
async def test_diff_endpoints_reject_directory_path(repo: Path) -> None:
    # 目录的 :(literal) pathspec 会递归匹配整棵子树，绕过单文件输出预算
    (repo / "pkg").mkdir()
    (repo / "pkg" / "a.txt").write_text("one\n", encoding="utf-8")
    (repo / "pkg" / "b.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "目录基线")
    sha = _git(repo, "rev-parse", "HEAD")

    with pytest.raises(HTTPException) as history_error:
        await git_routes.get_project_git_commit_diff(1, sha, path="pkg", user_id="u1")
    assert history_error.value.status_code == 422

    (repo / "pkg" / "a.txt").write_text("changed\n", encoding="utf-8")
    with pytest.raises(HTTPException) as worktree_error:
        await git_routes.get_project_git_diff(1, path="pkg", user_id="u1")
    assert worktree_error.value.status_code == 422

    with pytest.raises(HTTPException) as dot_error:
        await git_routes.get_project_git_commit_diff(1, sha, path=".", user_id="u1")
    assert dot_error.value.status_code == 403


@pytest.mark.asyncio
async def test_commit_detail_omits_oversized_body(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 超大提交说明不整块读进内存：详情省略 body，列表本就不取 %b
    monkeypatch.setattr(git_routes, "_COMMIT_OBJECT_MAX_BYTES", 500)
    (repo / "a.txt").write_text("one\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "标题", "-m", "b" * 5000)
    sha = _git(repo, "rev-parse", "HEAD")

    detail = await git_routes.get_project_git_commit(1, sha, user_id="u1")
    # subject/author 与 body 同属超限的提交对象，一律不展开
    assert detail["subject"] == "(提交说明过长，已省略)"
    assert detail["body"] == "(提交说明过长，已省略)"
    assert detail["sha"] == sha

    log = await git_routes.get_project_git_log(1, cursor=0, limit=50, user_id="u1")
    assert "body" not in log["commits"][0]


@pytest.mark.asyncio
async def test_diff_keeps_leading_and_trailing_space_in_path(repo: Path) -> None:
    # 首尾空格是合法文件名字符，校验不得 strip
    name = " padded.txt "
    sha = _commit(repo, name, "content\n", "空白文件名")
    diff = await git_routes.get_project_git_commit_diff(1, sha, path=name, user_id="u1")
    assert diff["type"] == "diff"
    assert "content" in diff["content"]


@pytest.mark.asyncio
async def test_log_record_separator_survives_forged_subject(repo: Path) -> None:
    # subject 里塞入 \x01/\x02 不能伪造出"另一条提交"：记录分隔符是 NUL
    real = _commit(repo, "a.txt", "one\n", "正常提交")
    forged_subject = "标题\x02" + "f" * 40 + "\x01\x01evil\x011700000000\x01\x01伪造行"
    top = _commit(repo, "b.txt", "two\n", forged_subject)

    log = await git_routes.get_project_git_log(1, cursor=0, limit=50, user_id="u1")
    shas = [c["sha"] for c in log["commits"]]
    assert shas == [top, real]
    assert "f" * 40 not in shas


@pytest.mark.asyncio
async def test_local_runner_kills_oversized_git_output(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 运行器级硬预算：超出即 413，而不是整块收集后再截断
    monkeypatch.setattr(git_routes, "_GIT_OUTPUT_MAX_BYTES", 10_000)
    monkeypatch.setattr(git_routes, "_DIFF_MAX_BLOB_BYTES", 10_000_000)
    monkeypatch.setattr(git_routes, "_DIFF_MAX_LINES", 10_000_000)
    _commit(repo, "big.txt", "line\n" * 20_000, "大文件")
    sha = _git(repo, "rev-parse", "HEAD")
    with pytest.raises(HTTPException) as error:
        await git_routes.get_project_git_commit_diff(
            1, sha, path="big.txt", user_id="u1"
        )
    assert error.value.status_code == 413


@pytest.mark.asyncio
async def test_log_fields_survive_control_chars_in_author(repo: Path) -> None:
    # author/subject 里的 \x01 不能挤歪同记录的其他字段：字段分隔符是 NUL
    (repo / "a.txt").write_text("one\n", encoding="utf-8")
    _git(repo, "add", ".")
    subprocess.run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            "user.name=评\x01审\x01者",
            "-c",
            "user.email=x@y",
            "commit",
            "-m",
            "带\x01控制符的标题",
        ],
        check=True,
        capture_output=True,
    )
    sha = _git(repo, "rev-parse", "HEAD")

    log = await git_routes.get_project_git_log(1, cursor=0, limit=10, user_id="u1")
    row = log["commits"][0]
    assert row["sha"] == sha
    assert row["author"] == "评\x01审\x01者"
    assert row["subject"] == "带\x01控制符的标题"
    assert row["date"] > 0

    detail = await git_routes.get_project_git_commit(1, sha, user_id="u1")
    assert detail["subject"] == "带\x01控制符的标题"
    assert detail["author"] == "评\x01审\x01者"


@pytest.mark.asyncio
async def test_diff_ignores_repository_textconv(repo: Path) -> None:
    # 仓库自带的 textconv/external diff 是任意命令，绝不能在服务进程里执行
    marker = repo / "textconv-executed"
    sha = _commit(repo, "data.bin", "v1\n", "基线")
    (repo / ".gitattributes").write_text("*.bin diff=evil\n", encoding="utf-8")
    _git(repo, "add", ".gitattributes")
    _git(repo, "commit", "-m", "attributes")
    _git(repo, "config", "diff.evil.textconv", f"touch {marker} #")
    (repo / "data.bin").write_text("v2\n", encoding="utf-8")
    _git(repo, "add", "data.bin")
    _git(repo, "commit", "-m", "改动")
    sha = _git(repo, "rev-parse", "HEAD")

    history = await git_routes.get_project_git_commit_diff(
        1, sha, path="data.bin", user_id="u1"
    )
    assert "v2" in history["content"]

    (repo / "data.bin").write_text("v3\n", encoding="utf-8")
    worktree = await git_routes.get_project_git_diff(1, path="data.bin", user_id="u1")
    assert "v3" in worktree["content"]
    assert not marker.exists()


@pytest.mark.asyncio
async def test_author_name_is_truncated(repo: Path) -> None:
    (repo / "a.txt").write_text("one\n", encoding="utf-8")
    _git(repo, "add", ".")
    subprocess.run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            f"user.name={'n' * 5000}",
            "-c",
            "user.email=x@y",
            "commit",
            "-m",
            "超长作者",
        ],
        check=True,
        capture_output=True,
    )
    log = await git_routes.get_project_git_log(1, cursor=0, limit=10, user_id="u1")
    assert len(log["commits"][0]["author"]) == 200


@pytest.mark.asyncio
async def test_diff_allows_symlink_to_directory(repo: Path) -> None:
    # 指向目录的符号链接在 git 里是单个 blob，不能按目录拒绝
    (repo / "docs").mkdir()
    (repo / "docs" / "a.txt").write_text("one\n", encoding="utf-8")
    (repo / "link").symlink_to("docs")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "符号链接基线")
    (repo / "link").unlink()
    (repo / "link").symlink_to("docs/.")

    result = await git_routes.get_project_git_diff(1, path="link", user_id="u1")
    assert result["type"] == "diff"
    assert "docs/." in result["content"]


@pytest.mark.asyncio
async def test_status_carries_line_counts(repo: Path) -> None:
    """未提交变更也要带增删行数，图顶那个虚节点的文件清单靠它显示 +x -y。"""
    _commit(repo, "a.txt", "line1\n", "第一版")
    (repo / "a.txt").write_text("line1\nline2\nline3\n", encoding="utf-8")
    (repo / "new.txt").write_text("hello\n", encoding="utf-8")
    (repo / "b.bin").write_bytes(b"\x00\x01\x02")
    _git(repo, "add", "b.bin")

    status = await git_routes.get_project_git_status(1, user_id="u1")
    by_path = {c["path"]: c for c in status["changes"]}

    assert by_path["a.txt"]["additions"] == 2
    assert by_path["a.txt"]["deletions"] == 0
    assert by_path["a.txt"]["binary"] is False
    # 未跟踪文件不在 git diff 里，留 None 而不是 +0 -0
    assert by_path["new.txt"]["additions"] is None
    assert by_path["b.bin"]["binary"] is True


@pytest.mark.asyncio
async def test_status_truncates_long_change_list_but_reports_total(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """变更太多时只返回上限内的部分，总数照实给。

    没有上限的话，未跟踪的 node_modules 一来就是几十万条，序列化那一段跑在事件
    循环上，会把整个后端一起拖住。
    """
    monkeypatch.setattr(git_routes, "STATUS_CHANGES_LIMIT", 3)
    _commit(repo, "tracked.txt", "line1\n", "第一版")
    (repo / "tracked.txt").write_text("line1\nline2\n", encoding="utf-8")
    for index in range(10):
        (repo / f"untracked{index}.txt").write_text("x\n", encoding="utf-8")

    status = await git_routes.get_project_git_status(1, user_id="u1")

    assert status["total_count"] == 11
    assert status["truncated"] is True
    assert len(status["changes"]) == 3
    # git 先输出已跟踪的变更，所以截断丢的只会是未跟踪文件；行数统计仍然照跑
    assert status["changes"][0]["path"] == "tracked.txt"
    assert status["changes"][0]["additions"] == 1


@pytest.mark.asyncio
async def test_status_reports_not_truncated_when_under_limit(repo: Path) -> None:
    (repo / "only.txt").write_text("hello\n", encoding="utf-8")

    status = await git_routes.get_project_git_status(1, user_id="u1")

    assert status["total_count"] == 1
    assert status["truncated"] is False


@pytest.mark.asyncio
async def test_status_of_non_git_project_keeps_the_same_shape(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """没被 Git 管理时也要给出同样的字段，前端才不用分两套读法。"""
    monkeypatch.setattr(git_routes, "_is_git_worktree", _false_worktree)

    status = await git_routes.get_project_git_status(1, user_id="u1")

    assert status == {
        "is_git": False,
        "has_project_repo": False,
        "project_repo": "",
        "branch": "",
        "remote_url": "",
        "changes": [],
        "total_count": 0,
        "truncated": False,
    }


async def _false_worktree(_project_root: Path) -> bool:
    return False


@pytest.mark.asyncio
async def test_status_reads_the_project_row_only_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """一次 status 只查一次成员校验的 JOIN。

    这个接口被前端持续轮询，之前 `get_for_member`（projects ⋈ members）在一次
    请求里被重复执行三次，全是同一行，白白压 sqlite。
    """
    project_root = tmp_path / "root" / "project"
    project_root.mkdir(parents=True)
    _git(project_root, "init", "-b", "main")

    project = SimpleNamespace(workspace_path="/root/project", id=1, user_id="u1")
    member_calls: list[tuple[int, str]] = []

    class CountingStore:
        def get_for_member(self, project_id: int, user_id: str):  # noqa: ANN201
            member_calls.append((project_id, user_id))
            return project

        def get_runtime(self, project_id: int):  # noqa: ANN201
            del project_id
            return SimpleNamespace(runtime_type="sandbox", daemon_id=None)

    store = CountingStore()
    engine = SimpleNamespace(
        _ensure_user_home=lambda _uid: tmp_path / "root",
        ensure_user_home_async=_async_user_home(tmp_path / "root"),
    )
    monkeypatch.setattr(board_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(binding_routes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(board_routes, "get_engine", lambda: engine)
    monkeypatch.setattr(binding_routes, "get_engine", lambda: engine)

    status = await git_routes.get_project_git_status(1, user_id="u1")

    assert status["is_git"] is True
    assert member_calls == [(1, "u1")]


def _async_user_home(home: Path):  # noqa: ANN202
    async def _resolve(_user_id: str) -> Path:
        return home

    return _resolve


@pytest.mark.asyncio
async def test_status_line_counts_survive_empty_repo(repo: Path) -> None:
    """还没有 HEAD 时不跑 numstat，也不能把整个 status 带崩。"""
    (repo / "first.txt").write_text("hello\n", encoding="utf-8")

    status = await git_routes.get_project_git_status(1, user_id="u1")
    assert [c["path"] for c in status["changes"]] == ["first.txt"]
    assert status["changes"][0]["additions"] is None


@pytest.mark.asyncio
async def test_branches_lists_local_and_dedupes_remote(repo: Path) -> None:
    """远端分支已有同名本地分支的不再列出，选它等于选本地那条。"""
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")
    # 造一个假 origin：release 没有本地同名分支，feature 有
    _git(repo, "update-ref", "refs/remotes/origin/release", "HEAD")
    _git(repo, "update-ref", "refs/remotes/origin/feature", "HEAD")
    _git(
        repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release"
    )

    result = await git_routes.list_project_git_branches(1, user_id="u1")

    assert sorted(result["local"]) == ["feature", "main"]
    # origin/feature 与本地 feature 重名被去掉；origin/HEAD 的 short name 是裸
    # 的 "origin"，同样不是能切过去的分支
    assert result["remote"] == ["origin/release"]


@pytest.mark.asyncio
async def test_checkout_switches_local_branch(repo: Path) -> None:
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")

    result = await git_routes.checkout_project_branch(
        1, git_routes.CheckoutBranchRequest(branch="feature"), user_id="u1"
    )

    assert result["branch"] == "feature"
    assert _git(repo, "branch", "--show-current") == "feature"


@pytest.mark.asyncio
async def test_checkout_remote_branch_creates_tracking_branch(repo: Path) -> None:
    """选远端分支时建一条同名本地分支跟踪它。"""
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "update-ref", "refs/remotes/origin/release", "HEAD")

    result = await git_routes.checkout_project_branch(
        1, git_routes.CheckoutBranchRequest(branch="origin/release"), user_id="u1"
    )

    assert result["branch"] == "release"
    assert "release" in _git(repo, "branch", "--format=%(refname:short)").splitlines()


@pytest.mark.asyncio
async def test_checkout_rejects_unknown_branch(repo: Path) -> None:
    """分支名只能来自 git 自己列出的集合，且不得是选项形态。"""
    _commit(repo, "a.txt", "one\n", "第一版")

    for bad, expected in (("does-not-exist", 404), ("--track", 422), ("-f", 422)):
        with pytest.raises(HTTPException) as excinfo:
            await git_routes.checkout_project_branch(
                1, git_routes.CheckoutBranchRequest(branch=bad), user_id="u1"
            )
        assert excinfo.value.status_code == expected
    assert _git(repo, "branch", "--show-current") == "main"


@pytest.mark.asyncio
async def test_checkout_surfaces_git_refusal(repo: Path) -> None:
    """本地改动会被覆盖时不自己发明策略，把 git 的原话返回给用户。"""
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")
    _git(repo, "checkout", "feature")
    (repo / "a.txt").write_text("feature 版\n", encoding="utf-8")
    _git(repo, "commit", "-am", "分支上改了同一个文件")
    _git(repo, "checkout", "main")
    (repo / "a.txt").write_text("工作区改了同一个文件\n", encoding="utf-8")

    with pytest.raises(HTTPException) as excinfo:
        await git_routes.checkout_project_branch(
            1, git_routes.CheckoutBranchRequest(branch="feature"), user_id="u1"
        )

    assert excinfo.value.status_code == 400
    assert "a.txt" in str(excinfo.value.detail)
    assert _git(repo, "branch", "--show-current") == "main"


@pytest.mark.asyncio
async def test_checkout_rejects_branch_named_like_option(repo: Path) -> None:
    """`git update-ref refs/heads/-f` 能真的建出一条叫 `-f` 的分支。

    它会出现在 `git branch` 输出里，白名单挡不住；一旦放行，`git checkout -f`
    会把未提交改动全部丢弃——正是这个接口承诺不做的事。
    """
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "update-ref", "refs/heads/-f", "HEAD")
    (repo / "a.txt").write_text("还没提交的重要改动\n", encoding="utf-8")

    with pytest.raises(HTTPException) as excinfo:
        await git_routes.checkout_project_branch(
            1, git_routes.CheckoutBranchRequest(branch="-f"), user_id="u1"
        )

    assert excinfo.value.status_code == 422
    # 关键断言：工作区改动必须还在
    assert (repo / "a.txt").read_text(encoding="utf-8") == "还没提交的重要改动\n"


@pytest.mark.asyncio
async def test_branches_keeps_same_name_from_different_remotes(repo: Path) -> None:
    """origin/release 与 upstream/release 是两条分支，藏掉哪条用户都切不过去。"""
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "remote", "add", "origin", "https://example.com/o.git")
    _git(repo, "remote", "add", "upstream", "https://example.com/u.git")
    _git(repo, "update-ref", "refs/remotes/origin/release", "HEAD")
    _git(repo, "update-ref", "refs/remotes/upstream/release", "HEAD")
    _git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")

    result = await git_routes.list_project_git_branches(1, user_id="u1")

    assert sorted(result["remote"]) == ["origin/release", "upstream/release"]
    # origin/main 与本地 main 重名，仍然去掉
    assert "origin/main" not in result["remote"]


@pytest.mark.asyncio
async def test_branches_handles_remote_name_with_slash(repo: Path) -> None:
    """remote 名本身可以带 "/"，不能按第一个 "/" 猜边界。"""
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "remote", "add", "team/foo", "https://example.com/t.git")
    _git(repo, "update-ref", "refs/remotes/team/foo/release", "HEAD")

    result = await git_routes.list_project_git_branches(1, user_id="u1")
    assert result["remote"] == ["team/foo/release"]

    await git_routes.checkout_project_branch(
        1, git_routes.CheckoutBranchRequest(branch="team/foo/release"), user_id="u1"
    )
    # 本地分支名是 release，不是被切错的 foo/release
    assert _git(repo, "branch", "--show-current") == "release"


@pytest.mark.asyncio
async def test_status_omits_line_counts_for_rename(repo: Path) -> None:
    """重命名按目标路径匹配 numstat 只会拿到 +N -0，看起来像凭空新增，宁可不显示。"""
    _commit(repo, "old.txt", "1\n2\n3\n", "第一版")
    _git(repo, "mv", "old.txt", "new.txt")

    status = await git_routes.get_project_git_status(1, user_id="u1")
    by_path = {c["path"]: c for c in status["changes"]}

    assert "new.txt" in by_path
    assert by_path["new.txt"]["additions"] is None
    assert by_path["new.txt"]["deletions"] is None


@pytest.mark.asyncio
async def test_checkout_refuses_while_board_task_running(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """看板任务在跑 = 智能体正在写这个工作区，服务端必须自己挡住。

    前端那层门禁挡不住陈旧标签页、别的浏览器和直接调 API。
    """
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")
    _stub_busy_signals(
        monkeypatch,
        tasks=[SimpleNamespace(assignee_type="agent", status="running")],
    )

    with pytest.raises(HTTPException) as excinfo:
        await git_routes.checkout_project_branch(
            1, git_routes.CheckoutBranchRequest(branch="feature"), user_id="u1"
        )

    assert excinfo.value.status_code == 409
    assert _git(repo, "branch", "--show-current") == "main"


@pytest.mark.asyncio
async def test_checkout_refuses_while_project_session_streaming(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """项目里任意一个会话在跑都算——不限于用户当前打开的那个。"""
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")

    runner = _stub_busy_signals(
        monkeypatch,
        sessions=[SimpleNamespace(session_id="s-other")],
        states={"s-other": RunState("s-other", "other-run", "running")},
    )

    with pytest.raises(HTTPException) as excinfo:
        await git_routes.checkout_project_branch(
            1, git_routes.CheckoutBranchRequest(branch="feature"), user_id="u1"
        )

    runner.state.assert_awaited_once_with("s-other")
    assert excinfo.value.status_code == 409
    assert _git(repo, "branch", "--show-current") == "main"


@pytest.mark.asyncio
async def test_checkout_allowed_when_nothing_running(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """守卫不能把正常切换也挡了：已完成的任务和已结束的会话都不算在跑。"""
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")
    runner = _stub_busy_signals(
        monkeypatch,
        tasks=[SimpleNamespace(assignee_type="agent", status="done")],
        sessions=[SimpleNamespace(session_id="s-done")],
        states={"s-done": RunState("s-done", "done-run", "completed")},
    )

    result = await git_routes.checkout_project_branch(
        1, git_routes.CheckoutBranchRequest(branch="feature"), user_id="u1"
    )

    runner.state.assert_awaited_once_with("s-done")
    assert result["branch"] == "feature"
    assert _git(repo, "branch", "--show-current") == "feature"


@pytest.mark.asyncio
async def test_checkout_authorizes_before_touching_busy_state(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """非成员必须先撞 404，不能先撞忙碌检查。

    顺序反了会有两个后果：409 而不是 404 泄露「这个项目存在且正在工作」；
    以及 list_tasks 的 _archive_stale_done_tasks 隐式写副作用落到他访问不到的
    项目上。这条用例锁住顺序，防止后续重构把守卫又挪到鉴权前面。
    """
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")

    touched: list[str] = []

    def _forbidden(*_args, **_kwargs):
        raise HTTPException(404, "项目不存在")

    monkeypatch.setattr(git_routes, "_daemon_project", _forbidden)
    store = SimpleNamespace(
        list_tasks=lambda _pid: touched.append("list_tasks") or [],
        list_sessions=lambda _pid: touched.append("list_sessions") or [],
    )
    monkeypatch.setattr(git_routes, "get_agent_board_store", lambda: store)

    with pytest.raises(HTTPException) as excinfo:
        await git_routes.checkout_project_branch(
            1, git_routes.CheckoutBranchRequest(branch="feature"), user_id="outsider"
        )

    assert excinfo.value.status_code == 404
    # 鉴权失败时一次都不该碰到任务表
    assert touched == []


@pytest.mark.asyncio
async def test_git_writes_serialize_per_project(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """同一项目的 git 写操作必须串行。

    commit-push 是「查暂存区 → 提交」两步，中间被 checkout 插进来的话，暂存的
    改动会被带到目标分支上提交。这条用例在 commit-push 的两步之间放行一次
    checkout，断言它只能排队等待。
    """
    _commit(repo, "a.txt", "one\n", "第一版")
    _git(repo, "branch", "feature")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")

    order: list[str] = []
    entered_commit = asyncio.Event()
    real_run_git = git_routes._run_git

    async def slow_run_git(project_root, *args, **kwargs):
        # commit 真正落盘之前让出控制权，给 checkout 抢跑的机会
        if args[:1] == ("commit",):
            entered_commit.set()
            await asyncio.sleep(0.05)
            order.append("commit")
        return await real_run_git(project_root, *args, **kwargs)

    monkeypatch.setattr(git_routes, "_run_git", slow_run_git)

    async def do_commit():
        await git_routes.commit_and_push_project(
            1, git_routes.CommitProjectRequest(message="并发提交"), user_id="u1"
        )

    async def do_checkout():
        await entered_commit.wait()
        await git_routes.checkout_project_branch(
            1, git_routes.CheckoutBranchRequest(branch="feature"), user_id="u1"
        )
        order.append("checkout")

    await asyncio.gather(do_commit(), do_checkout())

    # 锁生效时 checkout 只能排在 commit 之后
    assert order == ["commit", "checkout"]


# ── 面板提交的 Git 身份兜底 ──────────────────────────────────────────────────


def _stub_user_db(monkeypatch, display_name="张三"):
    user = SimpleNamespace(display_name=display_name, username="zhangsan")
    monkeypatch.setattr(
        git_routes, "get_user_db", lambda: SimpleNamespace(get_by_id=lambda _uid: user)
    )


@pytest.mark.asyncio
async def test_commit_injects_identity_when_repo_has_none(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """服务进程里代提交：仓库没配身份时按用户注入，而不是报 identity unknown。"""
    _commit(repo, "a.txt", "one\n", "基线")
    _git(repo, "config", "--unset", "user.email")
    _git(repo, "config", "--unset", "user.name")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)

    result = await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    assert result["ok"] is True
    author = _git(repo, "log", "-1", "--format=%an <%ae>")
    from blade_agent.host.sandbox._docker_agent_home import build_anonymous_git_email

    assert author == f"张三 <{build_anonymous_git_email('u1')}>"


@pytest.mark.asyncio
async def test_commit_keeps_repo_local_identity(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """仓库自己配了身份（如智能体配置的）就尊重，不被注入身份覆盖。"""
    _commit(repo, "a.txt", "one\n", "基线")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    assert _git(repo, "log", "-1", "--format=%an <%ae>") == "Tester <test@example.com>"


@pytest.mark.asyncio
async def test_commit_injects_full_identity_on_half_config(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """仓库只配了 email 没配 name：不算有身份，整对注入，不让 git 拿系统账号猜。"""
    _commit(repo, "a.txt", "one\n", "基线")
    _git(repo, "config", "--unset", "user.name")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    from blade_agent.host.sandbox._docker_agent_home import build_anonymous_git_email

    author = _git(repo, "log", "-1", "--format=%an <%ae>")
    assert author == f"张三 <{build_anonymous_git_email('u1')}>"


@pytest.mark.asyncio
async def test_commit_strips_service_git_env(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """服务进程环境里的 GIT_AUTHOR_*/GIT_COMMITTER_* 是服务身份，不能签进用户提交。"""
    _commit(repo, "a.txt", "one\n", "基线")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)
    monkeypatch.setenv("GIT_AUTHOR_NAME", "Service Process")
    monkeypatch.setenv("GIT_AUTHOR_EMAIL", "svc@example.com")
    monkeypatch.setenv("GIT_COMMITTER_NAME", "Service Process")
    monkeypatch.setenv("GIT_COMMITTER_EMAIL", "svc@example.com")

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    # 仓库级身份完整：既不被服务环境变量覆盖，也不被注入身份覆盖
    assert _git(repo, "log", "-1", "--format=%an <%ae>") == "Tester <test@example.com>"


@pytest.mark.asyncio
async def test_daemon_history_passes_output_budget_and_rejects_truncation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    observed: list[int | None] = []

    async def fake_exec(_runtime, *, command, cwd, timeout, max_output_bytes=None):
        observed.append(max_output_bytes)
        return {"exit_code": 0, "output": "partial", "truncated": True}

    monkeypatch.setattr(git_routes, "daemon_execute_command", fake_exec)
    runtime = ProjectRuntime(
        runtime_type="daemon", home_path="/home/u", daemon_id="dmi_1"
    )
    project = SimpleNamespace(workspace_path="/home/u/proj")
    monkeypatch.setattr(
        git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )

    run = await git_routes._project_git_runner(1, "u1")
    with pytest.raises(HTTPException) as exc:
        await run("log", "-1")

    assert exc.value.status_code == 413
    assert observed == [git_routes._GIT_OUTPUT_MAX_BYTES]


@pytest.mark.parametrize("complete_env", [False, True])
@pytest.mark.asyncio
async def test_daemon_commit_injects_identity_when_missing(
    monkeypatch: pytest.MonkeyPatch,
    complete_env: bool,
    tmp_path: Path,
) -> None:
    """覆盖半套身份，但保留用户在 daemon 环境中完整配置的身份。"""
    commands: list[str] = []
    async def fake_exec(_runtime, command, cwd, timeout, env=None):
        commands.append(command)
        if "config --list" in command:
            return {"exit_code": 0, "output": "core.bare=false\nauthor.name=Partial"}
        if "printenv GIT_AUTHOR_NAME" in command:
            return {
                "exit_code": 0 if complete_env else 3,
                "output": "login banner\n" if complete_env else "shell notice\n",
            }
        if "diff --cached --name-only" in command:
            return {"exit_code": 0, "output": "a.txt"}
        if "branch --show-current" in command:
            return {"exit_code": 0, "output": "main"}
        if "rev-parse HEAD" in command:
            return {"exit_code": 0, "output": "deadbeef"}
        return {"exit_code": 0, "output": ""}

    monkeypatch.setattr(git_routes, "daemon_execute_command", fake_exec)
    runtime = ProjectRuntime(
        runtime_type="daemon", home_path="/home/u", daemon_id="dmi_1"
    )
    project = SimpleNamespace(workspace_path="/home/u/proj")
    monkeypatch.setattr(
        git_routes,
        "_daemon_project",
        lambda *_args: _async_project_runtime(project, runtime),
    )
    _stub_user_db(monkeypatch)

    result = await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    assert result["ok"] is True
    commit_cmd = next(c for c in commands if "git commit" in c)
    from blade_agent.host.sandbox._docker_agent_home import build_anonymous_git_email

    anon_email = build_anonymous_git_email("u1")
    if complete_env:
        assert "GIT_AUTHOR_NAME=" not in commit_cmd
    else:
        expected_env = {
            "GIT_AUTHOR_NAME": "张三",
            "GIT_AUTHOR_EMAIL": anon_email,
            "GIT_COMMITTER_NAME": "张三",
            "GIT_COMMITTER_EMAIL": anon_email,
        }
        for key, value in expected_env.items():
            assert f"{key}={shlex.quote(value)}" in commit_cmd
        startup = tmp_path / "bash-startup.sh"
        startup.write_text(
            "export GIT_AUTHOR_NAME=Startup; unset GIT_AUTHOR_EMAIL\n",
            encoding="utf-8",
        )
        git_var = git_routes._git_shell_command(  # noqa: SLF001
            runtime, "var", "GIT_AUTHOR_IDENT", env=expected_env
        )
        actual_ident = subprocess.run(
            ["bash", "-lc", git_var],
            cwd=tmp_path,
            env={**os.environ, "BASH_ENV": str(startup)},
            capture_output=True,
            text=True,
            check=False,
        )
        assert actual_ident.returncode == 0
        assert f"张三 <{anon_email}>" in actual_ident.stdout
    probe = next(command for command in commands if "printenv GIT_AUTHOR_NAME" in command)
    identity_keys = (
        "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"
    )
    shell_locals = "; ".join(f"{key}=local" for key in identity_keys)
    inherited = {
        key: value for key, value in os.environ.items()
        if not key.startswith(("GIT_AUTHOR_", "GIT_COMMITTER_"))
    }
    if complete_env:
        inherited.update({key: "User" for key in identity_keys})
    actual = subprocess.run(
        ["sh", "-c", f"{shell_locals}; {probe}"],
        env=inherited,
        capture_output=True,
        check=False,
    )
    assert actual.returncode == (0 if complete_env else 3)


def test_windows_daemon_git_identity_is_set_after_shell_startup() -> None:
    runtime = ProjectRuntime(
        runtime_type="daemon", home_path=r"C:\Users\user", daemon_id="dmi_1",
        daemon_os="windows",
    )
    command = git_routes._git_shell_command(  # noqa: SLF001
        runtime, "commit", "-m", "save", env={"GIT_AUTHOR_NAME": "O'Neil"}
    )

    assert command == "$env:GIT_AUTHOR_NAME = 'O''Neil'; git 'commit' '-m' 'save'"


@pytest.mark.asyncio
async def test_commit_keeps_identity_from_local_include(
    repo: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """仓库级配置通过 [include] 引入的身份同样算已配置，不被注入覆盖。"""
    _commit(repo, "a.txt", "one\n", "基线")
    _git(repo, "config", "--unset", "user.email")
    _git(repo, "config", "--unset", "user.name")
    identity_file = tmp_path / "identity.gitconfig"
    identity_file.write_text(
        "[user]\n\tname = Includer\n\temail = includer@example.com\n",
        encoding="utf-8",
    )
    _git(repo, "config", "include.path", str(identity_file))
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    author = _git(repo, "log", "-1", "--format=%an <%ae>")
    assert author == "Includer <includer@example.com>"


@pytest.mark.asyncio
async def test_commit_keeps_worktree_scoped_identity(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """extensions.worktreeConfig 下配在 worktree 作用域的身份同样被尊重。"""
    _commit(repo, "a.txt", "one\n", "基线")
    _git(repo, "config", "--unset", "user.email")
    _git(repo, "config", "--unset", "user.name")
    _git(repo, "config", "extensions.worktreeConfig", "true")
    _git(repo, "config", "--worktree", "user.name", "Worktree User")
    _git(repo, "config", "--worktree", "user.email", "worktree@example.com")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    author = _git(repo, "log", "-1", "--format=%an <%ae>")
    assert author == "Worktree User <worktree@example.com>"


@pytest.mark.asyncio
async def test_commit_keeps_author_committer_identity(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """仓库只配了 author.*/committer.*（没有 user.*）同样算身份完整，不注入覆盖。"""
    _commit(repo, "a.txt", "one\n", "基线")
    _git(repo, "config", "--unset", "user.email")
    _git(repo, "config", "--unset", "user.name")
    _git(repo, "config", "author.name", "Author Only")
    _git(repo, "config", "author.email", "author@example.com")
    _git(repo, "config", "committer.name", "Committer Only")
    _git(repo, "config", "committer.email", "committer@example.com")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    ident = _git(repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>")
    assert (
        ident
        == "Author Only <author@example.com>|Committer Only <committer@example.com>"
    )


@pytest.mark.asyncio
async def test_commit_shields_service_global_author_config(
    repo: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """服务进程全局配了更具体的 author.*/committer.*：仓库身份完整时也要显式
    注入解析出的仓库身份，不能让服务全局键压过仓库级 user.*。"""
    _commit(repo, "a.txt", "one\n", "基线")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    service_global = tmp_path / "service-global.gitconfig"
    service_global.write_text(
        "[author]\n\tname = Service Author\n\temail = svc@example.com\n"
        "[committer]\n\tname = Service Committer\n\temail = svc@example.com\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(service_global))
    _stub_user_db(monkeypatch)

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    ident = _git(repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>")
    assert ident == "Tester <test@example.com>|Tester <test@example.com>"


@pytest.mark.asyncio
async def test_commit_parses_multiline_identity_value(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """仓库身份值含换行时按 NUL 解析，不把值截成第一行注入。"""
    _commit(repo, "a.txt", "one\n", "基线")
    _git(repo, "config", "user.name", "Line1\nLine2")
    (repo / "a.txt").write_text("two\n", encoding="utf-8")
    _git(repo, "add", "a.txt")
    _stub_user_db(monkeypatch)

    await git_routes.commit_and_push_project(
        1, git_routes.CommitProjectRequest(message="面板提交"), user_id="u1"
    )

    author = _git(repo, "log", "-1", "--format=%an")
    # git 会自行净化换行；关键是不能被行解析截成只剩 "Line1"
    assert author != "Line1"
    assert "Line2" in author
