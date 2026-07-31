"""Tests for file tool path resolution — ensures relative paths resolve against context.cwd."""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import (
    EditResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import FileToolProvider


class _FakeFileSystem:
    def __init__(self) -> None:
        self.read_calls: list[tuple[str, int, int | None]] = []
        self.write_calls: list[tuple[str, str]] = []
        self.edit_calls: list[tuple[str, str, str]] = []
        self.list_calls: list[str] = []
        self.grep_calls: list[tuple[str, str, str | None]] = []
        self._edited = False
        self._reads = {
            "notes.txt": ReadResult("alpha\nbeta\n", "sum-1", 2),
            "edited.txt": ReadResult("one\ntwo\n", "sum-2", 2),
        }

    async def read_file(self, path: str, *, offset: int = 0, limit: int | None = None) -> ReadResult:
        self.read_calls.append((path, offset, limit))
        name = Path(path).name
        if name == "edited.txt" and self._edited:
            return ReadResult("one\nthree\n", "sum-3", 2)
        return self._reads[name]

    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        return WriteResult(chars_written=len(content), path=f"/tmp/{Path(path).name}")

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        self.edit_calls.append((path, old, new))
        self._edited = True
        return EditResult(path=f"/tmp/{Path(path).name}")

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        self.list_calls.append(path)
        return [LsEntry(name="src", is_dir=True, size=0)]

    async def grep(self, pattern: str, *, path: str = ".", include: str | None = None) -> list[GrepMatch]:
        self.grep_calls.append((pattern, path, include))
        return [GrepMatch(path="app.py", line_number=3, line="print('x')")]


def _context(cwd: Path) -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(cwd))


def _daemon_context() -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd="/opt/blade-workspace/llm2-proxy",
        runtime_home="/opt/blade-workspace",
        path_namespace="native",
    )


def _user_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "session-1" / "workspace"
    workspace.mkdir(parents=True)
    return workspace


DISPLAY_ROOT = "/root/智能助手工作空间/session-1"


@pytest.mark.asyncio
async def test_file_tool_provider_resolves_relative_paths_from_context_cwd(tmp_path: Path) -> None:
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system)
    user_workspace = _user_workspace(tmp_path)
    nested = user_workspace / "nested"
    nested.mkdir(parents=True)
    (nested / "notes.txt").write_text("alpha\nbeta\n", encoding="utf-8")
    (nested / "edited.txt").write_text("", encoding="utf-8")

    await provider.call_tool("Read", {"file_path": "nested/notes.txt"}, context=_context(user_workspace))
    await provider.call_tool(
        "Write",
        {"file_path": "nested/written.txt", "content": "hello"},
        context=_context(user_workspace),
    )
    await provider.call_tool(
        "Edit",
        {
            "file_path": "nested/edited.txt",
            "edits": [{"old_text": "two", "new_text": "three"}],
            "expected_checksum": "sum-2",
        },
        context=_context(user_workspace),
    )
    await provider.call_tool("Ls", {"path": "nested"}, context=_context(user_workspace))
    await provider.call_tool(
        "Grep",
        {"pattern": "print", "path": "nested"},
        context=_context(user_workspace),
    )

    assert file_system.read_calls == [
        (f"{DISPLAY_ROOT}/nested/notes.txt", 0, 2000),
        (f"{DISPLAY_ROOT}/nested/edited.txt", 0, None),
        (f"{DISPLAY_ROOT}/nested/edited.txt", 0, None),
    ]
    assert file_system.write_calls == [
        (f"{DISPLAY_ROOT}/nested/written.txt", "hello"),
        (f"{DISPLAY_ROOT}/nested/edited.txt", "one\nthree\n"),
    ]
    assert file_system.edit_calls == []
    assert file_system.list_calls == [f"{DISPLAY_ROOT}/nested"]
    assert file_system.grep_calls == [("print", f"{DISPLAY_ROOT}/nested", None)]


@pytest.mark.asyncio
async def test_file_tool_provider_preserves_daemon_native_paths() -> None:
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system)

    result = await provider.call_tool(
        "Ls",
        {"path": "internal"},
        context=_daemon_context(),
    )

    assert not result.is_error
    assert file_system.list_calls == [
        "/opt/blade-workspace/llm2-proxy/internal"
    ]


@pytest.mark.asyncio
async def test_daemon_project_write_is_not_reported_outside_workspace() -> None:
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system)

    result = await provider.call_tool(
        "Write",
        {"file_path": "notes.md", "content": "ok"},
        context=_daemon_context(),
    )

    assert not result.is_error
    assert file_system.write_calls == [
        ("/opt/blade-workspace/llm2-proxy/notes.md", "ok")
    ]
    assert "位于当前工作空间之外" not in result.output


@pytest.mark.asyncio
async def test_file_tool_provider_keeps_legacy_path_argument(tmp_path: Path) -> None:
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system)
    user_workspace = _user_workspace(tmp_path)
    (user_workspace / "notes.txt").write_text("alpha\nbeta\n", encoding="utf-8")

    await provider.call_tool("Read", {"path": "notes.txt"}, context=_context(user_workspace))
    await provider.call_tool(
        "Write",
        {"path": "legacy.txt", "content": "hello"},
        context=_context(user_workspace),
    )

    assert file_system.read_calls == [(f"{DISPLAY_ROOT}/notes.txt", 0, 2000)]
    assert file_system.write_calls == [(f"{DISPLAY_ROOT}/legacy.txt", "hello")]


@pytest.mark.asyncio
async def test_file_tool_provider_rewrites_root_workspace_absolute_paths(
    tmp_path: Path,
) -> None:
    """沙盒启用时 LLM 用 /root/智能助手工作空间/xxx 绝对路径，应映射到宿主 session_dir。"""
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system)
    user_workspace = _user_workspace(tmp_path)
    (user_workspace / "notes.txt").write_text("", encoding="utf-8")

    await provider.call_tool(
        "Read",
        {"file_path": f"{DISPLAY_ROOT}/notes.txt"},
        context=_context(user_workspace),
    )
    await provider.call_tool(
        "Write",
        {"file_path": f"{DISPLAY_ROOT}/sub/out.txt", "content": "hi"},
        context=_context(user_workspace),
    )
    await provider.call_tool(
        "Ls",
        {"path": DISPLAY_ROOT},
        context=_context(user_workspace),
    )

    assert file_system.read_calls == [(f"{DISPLAY_ROOT}/notes.txt", 0, 2000)]
    assert file_system.write_calls == [(f"{DISPLAY_ROOT}/sub/out.txt", "hi")]
    assert file_system.list_calls == [DISPLAY_ROOT]


@pytest.mark.asyncio
async def test_write_guides_user_to_my_files_for_path_outside_workspace(
    tmp_path: Path,
) -> None:
    provider = FileToolProvider(_FakeFileSystem())
    user_workspace = _user_workspace(tmp_path)

    result = await provider.call_tool(
        "Write",
        {"file_path": "/root/文档/财务报告.md", "content": "report"},
        context=_context(user_workspace),
    )

    assert result.is_error is False
    assert "切换到“我的文件”" in result.output
    assert "/root/文档/财务报告.md" in result.output


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "file_path",
    [
        ".财务报告.md",
        "成果/.草稿/财务报告.md",
    ],
)
async def test_write_warns_when_any_path_part_is_hidden(
    tmp_path: Path,
    file_path: str,
) -> None:
    provider = FileToolProvider(_FakeFileSystem())
    user_workspace = _user_workspace(tmp_path)

    result = await provider.call_tool(
        "Write",
        {"file_path": file_path, "content": "report"},
        context=_context(user_workspace),
    )

    assert result.is_error is False
    assert "以“.”开头" in result.output
    assert "文件树会自动隐藏" in result.output


@pytest.mark.asyncio
async def test_write_keeps_normal_workspace_success_output_concise(
    tmp_path: Path,
) -> None:
    provider = FileToolProvider(_FakeFileSystem())
    user_workspace = _user_workspace(tmp_path)

    result = await provider.call_tool(
        "Write",
        {"file_path": "成果/财务报告.md", "content": "report"},
        context=_context(user_workspace),
    )

    assert result.is_error is False
    assert "我的文件" not in result.output
    assert "文件树会自动隐藏" not in result.output


@pytest.mark.asyncio
async def test_write_combines_my_files_and_hidden_path_guidance(
    tmp_path: Path,
) -> None:
    provider = FileToolProvider(_FakeFileSystem())
    user_workspace = _user_workspace(tmp_path)

    result = await provider.call_tool(
        "Write",
        {"file_path": "/root/.草稿/财务报告.md", "content": "report"},
        context=_context(user_workspace),
    )

    assert result.is_error is False
    assert "切换到“我的文件”" in result.output
    assert "文件树会自动隐藏" in result.output


@pytest.mark.asyncio
async def test_read_corrects_unique_filename_whitespace_difference(tmp_path: Path) -> None:
    file_system = _FakeFileSystem()
    file_system._reads["周报-2026-06-07.md"] = ReadResult("weekly\n", "sum-weekly", 1)
    provider = FileToolProvider(file_system)
    user_workspace = _user_workspace(tmp_path)
    (user_workspace / "周报-2026-06-07.md").write_text("weekly\n", encoding="utf-8")

    result = await provider.call_tool(
        "Read",
        {"file_path": "周报 -2026-06-07.md"},
        context=_context(user_workspace),
    )

    assert result.is_error is False
    assert "weekly" in result.output
    assert file_system.read_calls == [
        (f"{DISPLAY_ROOT}/周报-2026-06-07.md", 0, 2000),
    ]


@pytest.mark.asyncio
async def test_native_read_skips_server_whitespace_correction(
    tmp_path: Path,
) -> None:
    class NativeFileSystem(_FakeFileSystem):
        async def read_file(
            self,
            path: str,
            *,
            offset: int = 0,
            limit: int | None = None,
        ) -> ReadResult:
            self.read_calls.append((path, offset, limit))
            return ReadResult("remote\n", "sum-remote", 1)

    file_system = NativeFileSystem()
    provider = FileToolProvider(file_system)
    workspace = tmp_path / "native-workspace"
    workspace.mkdir()
    (workspace / "周报-2026-06-07.md").write_text("weekly\n", encoding="utf-8")
    context = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(workspace),
        runtime_home=str(tmp_path),
        path_namespace="native",
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": "周报 -2026-06-07.md"},
        context=context,
    )

    assert result.is_error is False
    assert file_system.read_calls == [
        (str(workspace / "周报 -2026-06-07.md"), 0, 2000),
    ]


@pytest.mark.asyncio
async def test_windows_daemon_read_does_not_probe_path_on_server() -> None:
    class WindowsDaemonFileSystem(_FakeFileSystem):
        async def read_file(
            self,
            path: str,
            *,
            offset: int = 0,
            limit: int | None = None,
        ) -> ReadResult:
            self.read_calls.append((path, offset, limit))
            return ReadResult("windows\n", "sum-windows", 1)

    file_system = WindowsDaemonFileSystem()
    provider = FileToolProvider(file_system)
    context = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=r"C:\Users\alice\project",
        runtime_home=r"C:\Users\alice",
        path_namespace="native",
    )

    result = await provider.call_tool(
        "Read",
        {"file_path": r"reports\report.md"},
        context=context,
    )

    assert result.is_error is False
    assert file_system.read_calls == [
        (r"C:\Users\alice\project\reports\report.md", 0, 2000),
    ]


@pytest.mark.asyncio
async def test_file_tool_provider_reads_absolute_paths_outside_user_workspace(
    tmp_path: Path,
) -> None:
    file_system = _FakeFileSystem()
    file_system._reads["outside.txt"] = ReadResult("outside\n", "sum-outside", 1)
    provider = FileToolProvider(file_system)
    user_workspace = _user_workspace(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_text("outside\n", encoding="utf-8")

    result = await provider.call_tool(
        "Read",
        {"file_path": str(outside)},
        context=_context(user_workspace),
    )

    assert result.is_error is False
    assert "outside" in result.output
    assert file_system.read_calls == [(str(outside), 0, 2000)]


@pytest.mark.asyncio
async def test_file_tool_provider_mutates_and_searches_paths_outside_workspace(
    tmp_path: Path,
) -> None:
    file_system = _FakeFileSystem()
    file_system._reads["edited.txt"] = ReadResult("one\ntwo\n", "sum-2", 2)
    provider = FileToolProvider(file_system)
    user_workspace = _user_workspace(tmp_path)
    outside = tmp_path / "external-project"
    outside.mkdir()
    edited = outside / "edited.txt"
    edited.write_text("one\ntwo\n", encoding="utf-8")

    write_result = await provider.call_tool(
        "Write",
        {"file_path": str(outside / "written.txt"), "content": "hello"},
        context=_context(user_workspace),
    )
    edit_result = await provider.call_tool(
        "Edit",
        {
            "file_path": str(edited),
            "edits": [{"old_text": "two", "new_text": "three"}],
            "expected_checksum": "sum-2",
        },
        context=_context(user_workspace),
    )
    list_result = await provider.call_tool(
        "Ls",
        {"path": str(outside)},
        context=_context(user_workspace),
    )
    grep_result = await provider.call_tool(
        "Grep",
        {"pattern": "three", "path": str(outside)},
        context=_context(user_workspace),
    )

    assert not write_result.is_error
    assert "文件面板管理范围之外" in write_result.output
    assert not edit_result.is_error
    assert not list_result.is_error
    assert not grep_result.is_error
    assert file_system.write_calls == [
        (str(outside / "written.txt"), "hello"),
        (str(edited), "one\nthree\n"),
    ]
    assert file_system.list_calls == [str(outside)]
    assert file_system.grep_calls == [("three", str(outside), None)]
