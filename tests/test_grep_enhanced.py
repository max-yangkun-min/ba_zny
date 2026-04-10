from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import GrepMatch
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.sandbox import LocalSandboxProvider, Sandbox
from blade_agent.host.tool_host import FileToolProvider


def _sandbox(root: Path) -> Sandbox:
    return Sandbox(LocalSandboxProvider(root))


def _context(cwd: Path) -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(cwd), mode="executing")


class _GrepOnlyFileSystem:
    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]:
        del pattern, path, include
        return [GrepMatch(path="src/app.py", line_number=7, line="alpha")]


def _sort_matches(matches: list[GrepMatch]) -> list[tuple[str, int, str]]:
    return sorted((match.path, match.line_number, match.line) for match in matches)


@pytest.mark.asyncio
async def test_grep_ignores_hidden_files_by_default(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "visible.txt").write_text("alpha\n", encoding="utf-8")
    (tmp_path / ".hidden.txt").write_text("alpha\n", encoding="utf-8")
    hidden_dir = tmp_path / ".hidden"
    hidden_dir.mkdir()
    (hidden_dir / "nested.txt").write_text("alpha\n", encoding="utf-8")

    result = await sandbox.grep("alpha")

    assert result == [GrepMatch(path="visible.txt", line_number=1, line="alpha")]


@pytest.mark.asyncio
async def test_grep_hidden_path_includes_hidden_descendants(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    secret_dir = tmp_path / ".secret"
    nested_hidden_dir = secret_dir / ".nested"
    nested_hidden_dir.mkdir(parents=True)
    (secret_dir / "visible.txt").write_text("alpha\n", encoding="utf-8")
    (nested_hidden_dir / "deep.txt").write_text("alpha\n", encoding="utf-8")

    result = await sandbox.grep("alpha", ".secret")

    assert _sort_matches(result) == [
        (".secret/.nested/deep.txt", 1, "alpha"),
        (".secret/visible.txt", 1, "alpha"),
    ]


@pytest.mark.asyncio
async def test_file_tool_provider_grep_shows_search_path(tmp_path: Path):
    provider = FileToolProvider(_GrepOnlyFileSystem())

    result = await provider.call_tool("Grep", {"pattern": "alpha"}, context=_context(tmp_path))

    lines = result.output.splitlines()
    assert lines[0] == "搜索路径: 工作区根目录"
    assert json.loads(lines[1]) == [
        {
            "path": "src/app.py",
            "line_number": 7,
            "line": "alpha",
        }
    ]


@pytest.mark.asyncio
@pytest.mark.skipif(shutil.which("rg") is None, reason="rg not installed")
async def test_grep_ripgrep_matches_python_fallback(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    pkg_dir = tmp_path / "pkg"
    pkg_dir.mkdir()
    (pkg_dir / "a.txt").write_text("alpha\nbeta alpha\n", encoding="utf-8")
    (pkg_dir / "b.txt").write_text("gamma\nalpha\n", encoding="utf-8")

    ripgrep_result = await sandbox._grep_ripgrep("alpha", tmp_path)
    python_result = await sandbox._grep_python(
        "alpha",
        resolved=tmp_path,
        fixed_string=True,
        include_hidden=False,
    )

    assert _sort_matches(ripgrep_result) == _sort_matches(python_result)
