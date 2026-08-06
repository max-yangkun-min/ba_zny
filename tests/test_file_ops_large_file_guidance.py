from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import ReadResult
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import FileToolProvider


class _FileSystem:
    def __init__(self, content: str) -> None:
        self.content = content

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        return ReadResult(self.content, "checksum", self.content.count("\n") + 1)


class _SlicedFileSystem(_FileSystem):
    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        del path
        lines = self.content.splitlines(keepends=True)
        end = None if limit is None else offset + limit
        return ReadResult("".join(lines[offset:end]), "checksum", len(lines))


def _context(root: Path) -> ToolCallContext:
    return ToolCallContext(session_id="session", loop_name="root", cwd=str(root))


@pytest.mark.asyncio
async def test_large_text_read_returns_sample_and_native_cli_guidance(
    tmp_path: Path,
) -> None:
    marker = "tail-secret-marker"
    content = "header\n" + ("large payload line\n" * 2_000) + marker
    (tmp_path / "large.log").write_text(content, encoding="utf-8")
    provider = FileToolProvider(_FileSystem(content))

    result = await provider.call_tool(
        "Read",
        {"description": "查看日志", "file_path": "large.log"},
        context=_context(tmp_path),
    )

    assert not result.is_error
    assert "有限样例" in result.output
    assert "rg -n -C 2" in result.output
    assert "blade file" not in result.output
    assert "不要通过 offset/limit" in result.output
    assert marker not in result.output
    assert len(result.output) < 2_000


@pytest.mark.asyncio
async def test_small_text_read_keeps_existing_output(tmp_path: Path) -> None:
    content = "alpha\nbeta\n"
    (tmp_path / "small.txt").write_text(content, encoding="utf-8")
    provider = FileToolProvider(_FileSystem(content))

    result = await provider.call_tool(
        "Read",
        {"description": "查看文本", "file_path": "small.txt"},
        context=_context(tmp_path),
    )

    assert "alpha" in result.output
    assert "blade file inspect" not in result.output


@pytest.mark.asyncio
async def test_bounded_range_from_large_text_keeps_requested_content(
    tmp_path: Path,
) -> None:
    content = "".join(f"line-{index:04d} {'x' * 80}\n" for index in range(1, 501))
    (tmp_path / "source.py").write_text(content, encoding="utf-8")
    provider = FileToolProvider(_SlicedFileSystem(content))

    result = await provider.call_tool(
        "Read",
        {
            "description": "查看目标代码片段",
            "file_path": "source.py",
            "offset": 101,
            "limit": 20,
        },
        context=_context(tmp_path),
    )

    assert "line-0101" in result.output
    assert "line-0120" in result.output
    assert "line-0001" not in result.output
    assert "请使用沙盒中的通用 CLI" not in result.output


@pytest.mark.asyncio
async def test_many_short_lines_use_formatted_output_budget(tmp_path: Path) -> None:
    content = "xxxx\n" * 5_000
    (tmp_path / "events.log").write_text(content, encoding="utf-8")
    provider = FileToolProvider(_SlicedFileSystem(content))

    result = await provider.call_tool(
        "Read",
        {"description": "查看事件日志", "file_path": "events.log"},
        context=_context(tmp_path),
    )

    assert "rg -n -C 2" in result.output
    assert result.metadata is not None
    assert result.metadata["large_file"] is True
