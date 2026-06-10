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
        # path is a sandbox path like /root/智能助手工作空间/.../file.pdf
        # Map back to host by extracting the filename and reading from workspace
        filename = Path(path).name
        return (self._host_root / filename).read_bytes()


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
    )


@pytest.mark.asyncio
async def test_read_document_applies_internal_line_cap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = FileToolProvider(FakeFileSystem(tmp_path))
    target = tmp_path / "report.pdf"
    target.write_bytes(b"%PDF-1.4")

    lines = [f"line {index}" for index in range(1, 2501)]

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
        {"file_path": "report.pdf"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "line 1" in result.output
    assert "line 2000" in result.output
    assert "line 2001" not in result.output
    assert "文件共 2500 行" in result.output
    assert "第 1-2000 行" in result.output
    assert "offset 参数" in result.output
    assert result.metadata is not None
    assert result.metadata["total_lines"] == 2500
