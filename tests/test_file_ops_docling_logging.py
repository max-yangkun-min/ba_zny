from __future__ import annotations

import logging
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import file_ops as file_ops_module
from blade_agent.host.tool_host.file_ops import FileToolProvider


class _FakeFileSystem:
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
async def test_read_logs_light_reader_without_user_facing_banner(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    provider = FileToolProvider(_FakeFileSystem(tmp_path))
    target = tmp_path / "report.docx"
    target.write_text("stub", encoding="utf-8")

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "Line 1\nLine 2",
            {"parser": "light", "document_kind": "docx"},
        ),
    )

    with caplog.at_level(logging.INFO, logger="blade_agent.host.tool_host.file_ops"):
        result = await provider.call_tool(
            "Read",
            {"file_path": "report.docx"},
            context=_context(tmp_path),
        )

    assert "document reader used" not in result.output
    assert "Line 1" in result.output
    assert "document reader used" in caplog.text
    assert "parser=light" in caplog.text


@pytest.mark.asyncio
async def test_read_logs_docling_reader_without_user_facing_banner(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    provider = FileToolProvider(_FakeFileSystem(tmp_path))
    target = tmp_path / "report.docx"
    target.write_text("stub", encoding="utf-8")

    monkeypatch.setattr(
        file_ops_module,
        "read_document",
        lambda path, *, pages=None: (
            "Heavy line 1\nHeavy line 2",
            {"parser": "docling", "document_kind": "docx"},
        ),
    )

    with caplog.at_level(logging.INFO, logger="blade_agent.host.tool_host.file_ops"):
        result = await provider.call_tool(
            "Read",
            {"file_path": "report.docx"},
            context=_context(tmp_path),
        )

    assert "document reader used" not in result.output
    assert "Heavy line 1" in result.output
    assert "document reader used" in caplog.text
    assert "parser=docling" in caplog.text
