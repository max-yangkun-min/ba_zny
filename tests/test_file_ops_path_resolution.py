"""Tests for file tool path resolution — ensures relative paths resolve against context.cwd."""

from __future__ import annotations

import json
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


def _user_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "session-1" / "workspace"
    workspace.mkdir(parents=True)
    return workspace


@pytest.mark.asyncio
async def test_file_tool_provider_resolves_relative_paths_from_context_cwd(tmp_path: Path) -> None:
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system)
    user_workspace = _user_workspace(tmp_path)
    nested = user_workspace / "nested"
    nested.mkdir(parents=True)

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
            "old_string": "two",
            "new_string": "three",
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

    notes_path = str((nested / "notes.txt").resolve())
    written_path = str((nested / "written.txt").resolve())
    edited_path = str((nested / "edited.txt").resolve())
    nested_path = str(nested.resolve())

    assert file_system.read_calls == [
        (notes_path, 0, 2000),
        (edited_path, 0, None),
        (edited_path, 0, None),
    ]
    assert file_system.write_calls == [(written_path, "hello")]
    assert file_system.edit_calls == [(edited_path, "two", "three")]
    assert file_system.list_calls == [nested_path]
    assert file_system.grep_calls == [("print", nested_path, None)]


@pytest.mark.asyncio
async def test_file_tool_provider_rewrites_sandbox_workspace_absolute_paths(
    tmp_path: Path,
) -> None:
    """沙盒启用时 LLM 用 /workspace/xxx 绝对路径，应映射到宿主 session_dir。"""
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system, sandbox_enabled=True)
    user_workspace = _user_workspace(tmp_path)

    await provider.call_tool(
        "Read",
        {"file_path": "/workspace/notes.txt"},
        context=_context(user_workspace),
    )
    await provider.call_tool(
        "Write",
        {"file_path": "/workspace/sub/out.txt", "content": "hi"},
        context=_context(user_workspace),
    )
    await provider.call_tool(
        "Ls",
        {"path": "/workspace"},
        context=_context(user_workspace),
    )

    expected_read = str((user_workspace / "notes.txt").resolve())
    expected_write = str((user_workspace / "sub" / "out.txt").resolve())
    expected_ls = str(user_workspace.resolve())

    assert file_system.read_calls == [(expected_read, 0, 2000)]
    assert file_system.write_calls == [(expected_write, "hi")]
    assert file_system.list_calls == [expected_ls]


@pytest.mark.asyncio
async def test_file_tool_provider_rejects_absolute_paths_outside_user_workspace(
    tmp_path: Path,
) -> None:
    file_system = _FakeFileSystem()
    provider = FileToolProvider(file_system)  # sandbox_enabled 默认 False
    user_workspace = _user_workspace(tmp_path)

    result = await provider.call_tool(
        "Ls",
        {"path": "/workspace/sub"},
        context=_context(user_workspace),
    )

    payload = json.loads(result.output)
    assert result.is_error is True
    assert "must stay within user_workspace" in payload["error"]
    assert file_system.list_calls == []
