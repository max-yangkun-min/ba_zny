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
async def test_read_document_supports_offset_for_followup_reads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.docx"
    target.write_text("stub", encoding="utf-8")

    lines = [f"line {index}" for index in range(1, 2501)]

    def _fake_read_document(path: Path, *, pages: str | None = None) -> tuple[str, dict[str, str]]:
        assert path.suffix == ".docx"
        assert pages is None
        return (
            "\n".join(lines),
            {"parser": "light", "document_kind": "docx"},
        )

    monkeypatch.setattr(file_ops_module, "read_document", _fake_read_document)

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.docx", "offset": 2001},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "  2001\tline 2001" in result.output
    assert "line 2000" not in result.output
    assert "line 2500" in result.output
    assert "offset 参数" not in result.output
    assert result.metadata is not None
    assert result.metadata["total_lines"] == 2500
