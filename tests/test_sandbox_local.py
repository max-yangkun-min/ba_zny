"""Local sandbox behavior tests.

This file verifies the non-Docker fallback implementation:
- command execution and timeout behavior
- file read/write/edit helpers
- directory listing and grep/glob wrappers
- path normalization and result shaping in ``Sandbox``
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import GrepMatch, LsEntry
from blade_agent.host.sandbox import LocalSandboxProvider, Sandbox


def _md5(content: str) -> str:
    return hashlib.md5(content.encode("utf-8")).hexdigest()


def _sandbox(
    root: Path,
    *,
    default_timeout: float = 120.0,
    max_output_bytes: int = 100 * 1024,
) -> Sandbox:
    return Sandbox(
        LocalSandboxProvider(root, max_output_bytes=max_output_bytes),
        default_timeout=default_timeout,
    )


@pytest.mark.asyncio
async def test_execute_success(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    result = await sandbox.execute("echo hello")

    assert result.exit_code == 0
    assert "hello" in result.output
    assert result.truncated is False
    assert result.timed_out is False


@pytest.mark.asyncio
async def test_execute_failure_exit_code(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    result = await sandbox.execute("exit 1")

    assert result.exit_code == 1
    assert result.timed_out is False


@pytest.mark.asyncio
async def test_execute_timeout_marks_timed_out(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    result = await sandbox.execute("sleep 10", timeout=0.5)

    assert result.exit_code == -1
    assert result.timed_out is True
    assert "Command timed out after 0.5s" in result.output


@pytest.mark.asyncio
async def test_execute_uses_default_timeout_when_timeout_is_none(tmp_path: Path):
    sandbox = _sandbox(tmp_path, default_timeout=0.2)

    result = await sandbox.execute("sleep 10")

    assert result.exit_code == -1
    assert result.timed_out is True
    assert "Command timed out after 0.2s" in result.output


@pytest.mark.asyncio
async def test_execute_truncates_large_output(tmp_path: Path):
    sandbox = _sandbox(tmp_path, max_output_bytes=32)

    result = await sandbox.execute("python -c 'print(\"x\" * 200)'")

    assert result.exit_code == 0
    assert result.truncated is True
    assert result.output.endswith("\n... (truncated)")


@pytest.mark.asyncio
async def test_execute_custom_cwd(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    subdir = tmp_path / "nested"
    subdir.mkdir()

    result = await sandbox.execute("pwd", cwd="nested")

    assert result.exit_code == 0
    assert str(subdir.resolve()) in result.output.strip()


@pytest.mark.asyncio
async def test_execute_custom_env(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    result = await sandbox.execute('printf "%s" "$MY_VAR"', env={"MY_VAR": "sandbox-value"})

    assert result.exit_code == 0
    assert result.output == "sandbox-value"


@pytest.mark.asyncio
async def test_read_returns_content_checksum_and_total_lines(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    file_path = tmp_path / "hello.txt"
    content = "alpha\nbeta\ngamma\n"
    file_path.write_text(content, encoding="utf-8")

    result = await sandbox.read("hello.txt")

    assert result.content == content
    assert result.checksum == _md5(content)
    assert result.total_lines == 3


@pytest.mark.asyncio
async def test_read_with_offset_and_limit_returns_middle_slice(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    content = "".join(f"line-{index}\n" for index in range(5))
    (tmp_path / "slice.txt").write_text(content, encoding="utf-8")

    result = await sandbox.read("slice.txt", offset=1, limit=2)

    assert result.content == "line-1\nline-2\n"
    assert result.total_lines == 5
    assert result.checksum == _md5(content)


@pytest.mark.asyncio
async def test_read_missing_file_raises(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    with pytest.raises(FileNotFoundError):
        await sandbox.read("missing.txt")


@pytest.mark.asyncio
async def test_read_empty_file(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "empty.txt").write_text("", encoding="utf-8")

    result = await sandbox.read("empty.txt")

    assert result.content == ""
    assert result.total_lines == 0
    assert result.checksum == _md5("")


@pytest.mark.asyncio
async def test_read_normalizes_crlf_files(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "crlf.txt").write_bytes(b"line1\r\nline2\r\n")

    result = await sandbox.read("crlf.txt")

    assert result.content == "line1\nline2\n"
    assert result.total_lines == 2


@pytest.mark.asyncio
async def test_write_writes_content_and_returns_chars_written(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    result = await sandbox.write("notes.txt", "hello")

    assert result.chars_written == 5
    assert Path(result.path).read_text(encoding="utf-8") == "hello"


@pytest.mark.asyncio
async def test_write_creates_nested_parent_directories(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    result = await sandbox.write("a/b/c.txt", "nested")

    assert Path(result.path).is_file()
    assert (tmp_path / "a" / "b").is_dir()
    assert Path(result.path).read_text(encoding="utf-8") == "nested"


@pytest.mark.asyncio
async def test_write_overwrites_existing_file(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    file_path = tmp_path / "overwrite.txt"
    file_path.write_text("before", encoding="utf-8")

    result = await sandbox.write("overwrite.txt", "after")

    assert result.chars_written == 5
    assert file_path.read_text(encoding="utf-8") == "after"


@pytest.mark.asyncio
async def test_write_relative_path_resolves_inside_root(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    result = await sandbox.write("relative.txt", "inside")

    assert Path(result.path) == (tmp_path / "relative.txt").resolve()


@pytest.mark.asyncio
async def test_edit_replaces_text(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    file_path = tmp_path / "edit.txt"
    file_path.write_text("before old after\n", encoding="utf-8")

    result = await sandbox.edit("edit.txt", "old", "new")

    updated = file_path.read_text(encoding="utf-8")
    assert updated == "before new after\n"
    assert result.path == str(file_path.resolve())


@pytest.mark.asyncio
async def test_edit_old_string_missing_raises(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "edit.txt").write_text("alpha beta", encoding="utf-8")

    with pytest.raises(ValueError, match="found 0"):
        await sandbox.edit("edit.txt", "gamma", "delta")


@pytest.mark.asyncio
async def test_edit_old_string_multiple_matches_replaces_first(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    file_path = tmp_path / "edit.txt"
    file_path.write_text("dup dup", encoding="utf-8")

    result = await sandbox.edit("edit.txt", "dup", "once")

    assert file_path.read_text(encoding="utf-8") == "once dup"
    assert result.path == str(file_path.resolve())


@pytest.mark.asyncio
async def test_edit_normalizes_crlf_before_matching(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    file_path = tmp_path / "crlf-edit.txt"
    file_path.write_bytes(b"alpha\r\nbeta\r\n")

    result = await sandbox.edit("crlf-edit.txt", "alpha\r\nbeta", "changed")

    updated = file_path.read_text(encoding="utf-8")
    assert updated == "changed\n"
    assert result.path == str(file_path.resolve())


@pytest.mark.asyncio
async def test_ls_lists_directories_before_files(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "dir_b").mkdir()
    (tmp_path / "dir_a").mkdir()
    (tmp_path / "b.txt").write_text("bb", encoding="utf-8")
    (tmp_path / "a.txt").write_text("a", encoding="utf-8")

    result = await sandbox.ls(".")

    assert result == [
        LsEntry(name="dir_a", is_dir=True, size=0),
        LsEntry(name="dir_b", is_dir=True, size=0),
        LsEntry(name="a.txt", is_dir=False, size=1),
        LsEntry(name="b.txt", is_dir=False, size=2),
    ]


@pytest.mark.asyncio
async def test_ls_empty_directory_returns_empty_list(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "empty").mkdir()

    result = await sandbox.ls("empty")

    assert result == []


@pytest.mark.asyncio
async def test_ls_missing_path_raises(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    with pytest.raises(FileNotFoundError):
        await sandbox.ls("missing")


@pytest.mark.asyncio
async def test_grep_fixed_string_matches_single_file(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "notes.txt").write_text("alpha\nbeta alpha\n", encoding="utf-8")

    result = await sandbox.grep("alpha", "notes.txt", fixed_string=True)

    assert result == [
        GrepMatch(path="notes.txt", line_number=1, line="alpha"),
        GrepMatch(path="notes.txt", line_number=2, line="beta alpha"),
    ]


@pytest.mark.asyncio
async def test_grep_regex_matches_recursively(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    nested = tmp_path / "pkg"
    nested.mkdir()
    (nested / "code.py").write_text("value_1\nvalue_2\n", encoding="utf-8")

    result = await sandbox.grep(r"value_\d", ".", fixed_string=False)

    assert result == [
        GrepMatch(path="pkg/code.py", line_number=1, line="value_1"),
        GrepMatch(path="pkg/code.py", line_number=2, line="value_2"),
    ]


@pytest.mark.asyncio
async def test_grep_returns_empty_list_when_no_match(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "notes.txt").write_text("alpha\nbeta\n", encoding="utf-8")

    result = await sandbox.grep("gamma")

    assert result == []


@pytest.mark.asyncio
async def test_grep_skips_binary_files(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "binary.dat").write_bytes(b"alpha\x00beta")
    (tmp_path / "text.txt").write_text("alpha\n", encoding="utf-8")

    result = await sandbox.grep("alpha")

    assert result == [GrepMatch(path="text.txt", line_number=1, line="alpha")]


@pytest.mark.asyncio
async def test_grep_missing_path_raises(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    with pytest.raises(FileNotFoundError):
        await sandbox.grep("alpha", "missing")


@pytest.mark.asyncio
async def test_glob_matches_simple_pattern(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "a.txt").write_text("a", encoding="utf-8")
    (tmp_path / "b.txt").write_text("b", encoding="utf-8")
    (tmp_path / "c.py").write_text("c", encoding="utf-8")

    result = await sandbox.glob("*.txt")

    assert result == ["a.txt", "b.txt"]


@pytest.mark.asyncio
async def test_glob_returns_empty_list_when_no_match(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    (tmp_path / "a.py").write_text("a", encoding="utf-8")

    result = await sandbox.glob("*.txt")

    assert result == []


@pytest.mark.asyncio
async def test_glob_matches_nested_recursive_pattern(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    nested = tmp_path / "pkg" / "sub"
    nested.mkdir(parents=True)
    (tmp_path / "root.py").write_text("root", encoding="utf-8")
    (nested / "nested.py").write_text("nested", encoding="utf-8")

    result = await sandbox.glob("**/*.py")

    assert result == ["pkg/sub/nested.py", "root.py"]


@pytest.mark.asyncio
async def test_glob_missing_base_path_raises(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    with pytest.raises(FileNotFoundError):
        await sandbox.glob("*.txt", "missing")


def test_resolve_relative_path(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    resolved = sandbox.resolve_path("foo.txt")

    assert resolved == (tmp_path / "foo.txt").resolve()


def test_resolve_absolute_path_inside_root(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    target = (tmp_path / "sub" / "file.txt").resolve()

    resolved = sandbox.resolve_path(str(target))

    assert resolved == target


def test_resolve_absolute_existing_path_outside_root_raises_value_error(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    outside_dir = tmp_path.parent / f"{tmp_path.name}-outside"
    outside_dir.mkdir(exist_ok=True)
    outside = (outside_dir / "external.txt").resolve()
    outside.write_text("external", encoding="utf-8")

    try:
        with pytest.raises(ValueError):
            sandbox.resolve_path(str(outside))
    finally:
        outside.unlink(missing_ok=True)
        outside_dir.rmdir()


def test_resolve_absolute_missing_path_outside_root_rebounds_into_root(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    outside_missing = (tmp_path.parent / "outside-missing" / "ghost.txt").resolve()

    resolved = sandbox.resolve_path(str(outside_missing))

    expected = (tmp_path / Path(*outside_missing.parts[1:])).resolve()
    assert resolved == expected


def test_resolve_parent_escape_raises_value_error(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    with pytest.raises(ValueError):
        sandbox.resolve_path("../escape.txt")


# ---------------------------------------------------------------------------
# LocalExecutionRuntime: session_dir injection and skill tool
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_local_runtime_run_skill_tool_uses_host_interpreter(tmp_path: Path):
    """Local mode: RunSkillTool uses the host Python interpreter, not Docker."""
    from blade_agent.host.execution import LocalExecutionRuntime

    runtime = LocalExecutionRuntime(tmp_path)
    skill_dir = tmp_path / "demo_skill"
    skill_dir.mkdir()
    (skill_dir / "tools.py").write_text(
        "import sys\n"
        "from langchain_core.tools import tool\n\n"
        "@tool\n"
        "def get_python_path() -> str:\n"
        "    \"\"\"Return Python executable path.\"\"\"\n"
        "    return sys.executable\n",
        encoding="utf-8",
    )

    result = await runtime.run_skill_tool(skill_dir, "get_python_path", {})

    assert result.is_error is False
    # Should be the host Python (same as test runner)
    import sys
    assert sys.executable in result.output or "python" in result.output.lower()


@pytest.mark.asyncio
async def test_local_runtime_session_dir_injection_is_workspace_root(tmp_path: Path):
    """Local mode: session_dir injected to skill is workspace_root, not cwd."""
    from blade_agent.host.execution import LocalExecutionRuntime

    runtime = LocalExecutionRuntime(tmp_path)
    skill_dir = tmp_path / "inject_skill"
    skill_dir.mkdir()
    (skill_dir / "tools.py").write_text(
        "from typing import Annotated\n"
        "from langchain_core.tools import tool, InjectedToolArg\n\n"
        "@tool\n"
        "def get_session_dir(\n"
        "    session_dir: Annotated[str, InjectedToolArg],\n"
        ") -> str:\n"
        "    \"\"\"Return injected session_dir.\"\"\"\n"
        "    return session_dir\n",
        encoding="utf-8",
    )

    result = await runtime.run_skill_tool(
        skill_dir, "get_session_dir", {},
        injections={"session_dir": "/should/be/overridden"},
    )

    assert result.is_error is False
    # session_dir should be overridden to workspace_root by LocalExecutionRuntime
    assert result.output == str(tmp_path.resolve())


# ---------------------------------------------------------------------------
# SessionExecutionRuntime: per-session lock and concurrency
# ---------------------------------------------------------------------------


def test_runtime_for_session_per_session_lock_no_cross_blocking(tmp_path: Path):
    """Different sessions use different locks — creating session B doesn't block on A."""
    import threading
    from blade_agent.host.execution import SessionExecutionRuntime

    workspace = tmp_path / "workspace"
    workspace.mkdir()

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
    )

    # Create sessions A and B concurrently
    results: dict[str, object] = {}
    barrier = threading.Barrier(2)

    def create_session(sid: str) -> None:
        barrier.wait()
        rt = runtime.runtime_for_session(sid)
        results[sid] = rt

    threads = [
        threading.Thread(target=create_session, args=("a",)),
        threading.Thread(target=create_session, args=("b",)),
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5)

    assert "a" in results
    assert "b" in results
    assert results["a"] is not results["b"]
    # Different sessions have different locks
    assert runtime._session_locks["a"] is not runtime._session_locks["b"]


def test_lifecycle_properties(tmp_path: Path):
    sandbox_a = _sandbox(tmp_path / "a")
    sandbox_b = _sandbox(tmp_path / "b")

    assert sandbox_a.id
    assert sandbox_b.id
    assert sandbox_a.id != sandbox_b.id
    assert sandbox_a.root == (tmp_path / "a").resolve()
    assert sandbox_b.root == (tmp_path / "b").resolve()


@pytest.mark.asyncio
async def test_start_stop_are_noop(tmp_path: Path):
    sandbox = _sandbox(tmp_path)

    await sandbox.start()
    await sandbox.stop()
