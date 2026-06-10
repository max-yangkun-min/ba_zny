from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import FileToolProvider
from blade_agent.host.tool_host import file_ops as file_ops_module


class FakeFileSystem:
    def __init__(self, workspace_root: Path) -> None:
        self.workspace_root = str(workspace_root)
        self._host_root = workspace_root

    async def read_file_bytes(self, path: str) -> bytes:
        filename = Path(path).name
        return (self._host_root / filename).read_bytes()


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
    )


@pytest.mark.asyncio
async def test_read_document_ignores_line_limit_for_pdf(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.pdf"
    target.write_bytes(b"%PDF-1.4")

    lines = [f"line {index}" for index in range(1, 58)]
    calls: list[str | None] = []

    def _fake_read_document(path: Path, *, pages: str | None = None) -> tuple[str, dict[str, str]]:
        calls.append(pages)
        assert path.suffix == ".pdf"
        return (
            "\n".join(lines),
            {"parser": "light", "document_kind": "pdf"},
        )

    monkeypatch.setattr(file_ops_module, "read_document", _fake_read_document)

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.pdf", "limit": 5},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert calls == [None]
    assert "line 1" in result.output
    assert "line 57" in result.output
    assert "已显示第 1-5 行" not in result.output
    assert result.metadata is not None
    assert result.metadata["total_lines"] == 57
    assert result.metadata["offset"] == 1
    assert result.metadata["parser"] == "light"
    assert result.metadata["document_kind"] == "pdf"
    assert result.metadata["path"].endswith("report.pdf")
    assert result.metadata["readonly"] is True


@pytest.mark.asyncio
async def test_read_document_still_supports_offset_for_pdf(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.pdf"
    target.write_bytes(b"%PDF-1.4")

    lines = [f"line {index}" for index in range(1, 58)]

    def _fake_read_document(path: Path, *, pages: str | None = None) -> tuple[str, dict[str, str]]:
        assert path.suffix == ".pdf"
        assert pages is None
        return (
            "\n".join(lines),
            {"parser": "light", "document_kind": "pdf"},
        )

    monkeypatch.setattr(file_ops_module, "read_document", _fake_read_document)

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.pdf", "offset": 21, "limit": 5},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "   21\tline 21" in result.output
    assert "   57\tline 57" in result.output
    assert "   20\tline 20" not in result.output
    assert "已显示第 21-25 行" not in result.output
    assert result.metadata is not None
    assert result.metadata["total_lines"] == 57
    assert result.metadata["offset"] == 21
    assert result.metadata["path"].endswith("report.pdf")
