from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import ReadResult
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import FileToolProvider


class _FakeFileSystem:
    def __init__(self, contents: dict[Path, str]) -> None:
        self._contents = {path.resolve(): content for path, content in contents.items()}

    async def read_file(self, path: str, *, offset: int = 0, limit: int | None = None) -> ReadResult:
        resolved = Path(path).resolve()
        if resolved not in self._contents:
            raise FileNotFoundError(f"not found: {resolved}")

        content = self._contents[resolved]
        lines = content.splitlines()
        sliced = lines[offset:] if limit is None else lines[offset:offset + limit]
        return ReadResult("\n".join(sliced), "checksum", len(lines))


def _context(cwd: Path) -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(cwd))


@pytest.mark.asyncio
async def test_read_existing_file_does_not_add_fallback_warning(tmp_path: Path) -> None:
    target = tmp_path / "notes.txt"
    target.write_text("alpha\nbeta\n", encoding="utf-8")
    provider = FileToolProvider(_FakeFileSystem({target: "alpha\nbeta\n"}))

    result = await provider.call_tool("Read", {"file_path": "notes.txt"}, context=_context(tmp_path))

    assert result.is_error is False
    assert "alpha" in result.output
    assert "⚠️ 未找到" not in result.output


@pytest.mark.asyncio
async def test_read_falls_back_to_closest_filename_in_same_directory(tmp_path: Path) -> None:
    target = tmp_path / "README.md"
    target.write_text("hello fallback\n", encoding="utf-8")
    provider = FileToolProvider(_FakeFileSystem({target: "hello fallback\n"}))

    result = await provider.call_tool("Read", {"file_path": "Readme.md"}, context=_context(tmp_path))

    assert result.is_error is False
    assert "⚠️ 未找到 Readme.md，已自动改读名字最相似的 README.md。" in result.output
    assert "hello fallback" in result.output


@pytest.mark.asyncio
async def test_read_fallback_rejects_symlink_escaping_workspace(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("secret\n", encoding="utf-8")
    (workspace / "report.pdf").symlink_to(outside)

    provider = FileToolProvider(_FakeFileSystem({}))

    result = await provider.call_tool(
        "Read",
        {"file_path": "report.pfd"},
        context=_context(workspace),
    )

    import json

    assert result.is_error is True
    payload = json.loads(result.output)
    assert "secret" not in payload.get("error", "")


@pytest.mark.asyncio
async def test_read_fallback_for_document_request_routes_to_text_read(tmp_path: Path) -> None:
    target = tmp_path / "report.pdff"
    target.write_text("typo target\n", encoding="utf-8")
    provider = FileToolProvider(_FakeFileSystem({target: "typo target\n"}))

    result = await provider.call_tool("Read", {"file_path": "report.pdf"}, context=_context(tmp_path))

    assert result.is_error is False
    assert "⚠️ 未找到 report.pdf，已自动改读名字最相似的 report.pdff。" in result.output
    assert "typo target" in result.output


@pytest.mark.asyncio
async def test_read_fallback_skips_directories_with_similar_names(tmp_path: Path) -> None:
    (tmp_path / "foo").mkdir()
    provider = FileToolProvider(_FakeFileSystem({}))

    result = await provider.call_tool("Read", {"file_path": "foo.txt"}, context=_context(tmp_path))

    import json

    assert result.is_error is True
    payload = json.loads(result.output)
    assert "未找到 foo.txt" in payload["error"]
    assert "- foo" in payload["error"]


@pytest.mark.asyncio
async def test_read_missing_file_returns_directory_listing_when_no_close_match(
    tmp_path: Path,
) -> None:
    (tmp_path / "alpha.md").write_text("alpha\n", encoding="utf-8")
    (tmp_path / "beta.txt").write_text("beta\n", encoding="utf-8")
    provider = FileToolProvider(_FakeFileSystem({}))

    result = await provider.call_tool("Read", {"file_path": "missing.txt"}, context=_context(tmp_path))

    import json

    assert result.is_error is True
    payload = json.loads(result.output)
    assert f"未找到 missing.txt。所在目录 {tmp_path}" in payload["error"]
    assert "- alpha.md" in payload["error"]
    assert "- beta.txt" in payload["error"]
