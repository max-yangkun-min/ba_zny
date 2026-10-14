"""The legacy Python Read path and both Go layers consume these same cases."""
from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.sandbox.sandbox import Sandbox
from blade_agent.host.tool_host.file_ops import _format_read_output
from blade_agent.host.tool_host._file_read_guidance import _large_text_guidance

FIXTURES = Path(__file__).parents[2] / "ba/internal/runner/tools/testdata/text_read_contract.json"






@pytest.mark.asyncio
async def test_legacy_large_file_returns_small_page(tmp_path: Path) -> None:
    import asyncio
    import hashlib

    path = tmp_path / "large.csv"
    line = b"x" * 511 + b"\n"
    digest = hashlib.md5()
    with path.open("wb") as file:
        for _ in range(45_000):
            file.write(line)
            digest.update(line)

    class Provider:
        passthrough_paths = True

        async def read_file(self, filename: str) -> str:
            data = await asyncio.to_thread(Path(filename).read_bytes)
            return data.decode("utf-8", errors="replace")

    result = await Sandbox(Provider()).read(str(path), offset=40_000, limit=2)
    formatted = _format_read_output(
        result.content, start_line=40_001, total_lines=result.total_lines,
        limit=2, checksum=result.checksum,
    )
    assert path.stat().st_size == 23_040_000
    assert result.total_lines == 45_000
    assert result.checksum == digest.hexdigest() == "de0f302a3db8057791a2ae5d699486fe"
    assert result.content == line.decode() * 2
    assert len(formatted.output) < 2048
    assert _large_text_guidance(
        str(path), sampled_content=formatted.output, total_lines=result.total_lines,
    ) is None
