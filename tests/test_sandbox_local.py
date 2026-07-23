"""Local sandbox behavior tests.

This file verifies the non-Docker fallback implementation:
- command execution and timeout behavior
- file read/write/edit helpers
- directory listing and grep/glob wrappers
- path normalization and result shaping in ``Sandbox``
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
import signal
import subprocess
import sys
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import GrepMatch, LsEntry
from blade_agent.host.sandbox import LocalSandboxProvider, Sandbox
from blade_agent.host.sandbox import local as sandbox_local
from tests._helpers.fake_sandbox import fake_runtime_provider

pytestmark = pytest.mark.process


def _md5(content: str) -> str:
    return hashlib.md5(content.encode("utf-8")).hexdigest()


def _posix_path(p: str) -> str:
    return p.replace(os.sep, "/")


def _norm_grep_matches(matches: list[GrepMatch]) -> list[GrepMatch]:
    return [GrepMatch(path=_posix_path(m.path), line_number=m.line_number, line=m.line) for m in matches]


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
@pytest.mark.skipif(sys.platform == "win32", reason="Unix 进程组回归测试")
async def test_execute_timeout_terminates_process_group_only_once(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_terminate = sandbox_local._terminate_async_process_tree
    terminated_processes: list[int] = []

    async def record_termination(
        process: asyncio.subprocess.Process,
        windows_job: object | None = None,
    ) -> None:
        terminated_processes.append(process.pid)
        await original_terminate(process, windows_job)

    monkeypatch.setattr(
        sandbox_local,
        "_terminate_async_process_tree",
        record_termination,
    )
    sandbox = _sandbox(tmp_path)

    result = await sandbox.execute("sleep 10", timeout=0.05)

    assert result.timed_out is True
    assert len(terminated_processes) == 1


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="Unix 进程组回归测试")
async def test_execute_stream_cancellation_kills_process_group(tmp_path: Path):
    provider = LocalSandboxProvider(tmp_path)
    marker = tmp_path / "still-running.txt"
    command = (
        f"(trap '' TERM; while true; do printf x >> '{marker}'; "
        "sleep 0.02; done) >/dev/null 2>&1 & wait"
    )

    async def consume() -> None:
        async for _chunk in provider.execute_stream(
            command,
            cwd=".",
            timeout=300,
        ):
            pass

    task = asyncio.create_task(consume())
    for _ in range(100):
        if marker.exists() and marker.stat().st_size > 0:
            break
        await asyncio.sleep(0.01)
    assert marker.exists()

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    size_after_cancel = marker.stat().st_size
    await asyncio.sleep(0.15)
    assert marker.stat().st_size == size_after_cancel


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="Unix 进程组回归测试")
async def test_execute_stream_cancellation_kills_group_after_leader_exits(
    tmp_path: Path,
):
    provider = LocalSandboxProvider(tmp_path)
    marker = tmp_path / "descendant-still-running.txt"
    command = (
        f"(trap '' TERM; while true; do printf x >> '{marker}'; "
        "sleep 0.02; done) &"
    )

    async def consume() -> None:
        async for _chunk in provider.execute_stream(
            command,
            cwd=".",
            timeout=300,
        ):
            pass

    task = asyncio.create_task(consume())
    for _ in range(100):
        if marker.exists() and marker.stat().st_size > 0:
            break
        await asyncio.sleep(0.01)
    assert marker.exists()
    await asyncio.sleep(0.05)
    assert not task.done()

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    size_after_cancel = marker.stat().st_size
    await asyncio.sleep(0.15)
    assert marker.stat().st_size == size_after_cancel


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="Unix 进程组回归测试")
async def test_execute_normal_completion_preserves_detached_child(
    tmp_path: Path,
) -> None:
    provider = LocalSandboxProvider(tmp_path)
    marker = tmp_path / "detached-still-running.txt"
    pgid_file = tmp_path / "detached.pgid"
    command = (
        f"printf %s $$ > '{pgid_file}'; "
        f"(while true; do printf x >> '{marker}'; sleep 0.02; done) "
        ">/dev/null 2>&1 &"
    )

    try:
        chunks = [
            chunk
            async for chunk in provider.execute_stream(
                command,
                cwd=".",
                timeout=5,
            )
        ]
        assert chunks[-1].kind == "end"
        assert chunks[-1].exit_code == 0
        for _ in range(100):
            if marker.exists() and marker.stat().st_size > 0:
                break
            await asyncio.sleep(0.01)
        assert marker.exists()
        size_after_completion = marker.stat().st_size
        await asyncio.sleep(0.1)
        assert marker.stat().st_size > size_after_completion
    finally:
        if pgid_file.exists():
            pgid = int(pgid_file.read_text())
            with contextlib.suppress(ProcessLookupError):
                os.killpg(pgid, signal.SIGKILL)


@pytest.mark.asyncio
async def test_execute_uses_default_timeout_when_timeout_is_none(tmp_path: Path):
    sandbox = _sandbox(tmp_path, default_timeout=0.2)

    result = await sandbox.execute("sleep 10")

    assert result.exit_code == -1
    assert result.timed_out is True
    assert "Command timed out after 0.2s" in result.output


@pytest.mark.asyncio
async def test_execute_truncates_large_output(tmp_path: Path, monkeypatch):
    if sys.platform == "win32":
        monkeypatch.setattr(sandbox_local.shutil, "which", lambda _name: None)

    sandbox = _sandbox(tmp_path, max_output_bytes=32)
    emit = tmp_path / "_emit_wide.py"
    emit.write_text('print("x" * 200)\n', encoding="utf-8")

    if sys.platform == "win32":
        cmd_line = subprocess.list2cmdline([sys.executable, "_emit_wide.py"])
    else:
        cmd_line = f"'{sys.executable}' _emit_wide.py"

    result = await sandbox.execute(cmd_line)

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
    out = result.output.strip().replace("\\", "/")
    assert tmp_path.name in out
    assert "nested" in out


@pytest.mark.asyncio
async def test_execute_custom_env(tmp_path: Path, monkeypatch):
    if sys.platform == "win32":
        monkeypatch.setattr(sandbox_local.shutil, "which", lambda _name: None)

    sandbox = _sandbox(tmp_path)
    script = tmp_path / "_env_echo.py"
    script.write_text(
        'import os\nprint(os.environ.get("MY_VAR", ""), end="")\n',
        encoding="utf-8",
    )

    if sys.platform == "win32":
        cmd_line = subprocess.list2cmdline([sys.executable, "_env_echo.py"])
    else:
        cmd_line = f"'{sys.executable}' _env_echo.py"

    result = await sandbox.execute(
        cmd_line,
        env={"MY_VAR": "sandbox-value"},
    )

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
    root = tmp_path / "sandbox"
    root.mkdir()
    sandbox = _sandbox(root)
    (root / "dir_b").mkdir()
    (root / "dir_a").mkdir()
    (root / "b.txt").write_text("bb", encoding="utf-8")
    (root / "a.txt").write_text("a", encoding="utf-8")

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

    assert _norm_grep_matches(result) == [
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


def test_resolve_absolute_missing_path_outside_root_raises(tmp_path: Path):
    sandbox = _sandbox(tmp_path)
    outside_missing = (tmp_path.parent / "outside-missing" / "ghost.txt").resolve()

    with pytest.raises(ValueError, match="不在沙盒根目录"):
        sandbox.resolve_path(str(outside_missing))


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

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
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

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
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
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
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


@pytest.mark.asyncio
async def test_blocking_fallback_cancel_propagates(tmp_path: Path, monkeypatch):
    """强制走 ``to_thread`` 阻塞兜底；取消 awaiting 任务时应抛出 CancelledError（且子进程会被兜底路径 kill）。

    说明：正常 Windows 服务若已启用 Proactor，UI 里点停止走的是 asyncio 子进程路径，
    本用例通过 monkeypatch 在任何平台上复现兜底分支便于 CI。

    Windows 上若走 bash，``list2cmdline`` 生成的命令串常被误判导致瞬间退出，因此与同类测试一致强制 ``cmd``。
    """
    monkeypatch.setattr(sandbox_local, "_windows_asyncio_subprocess_supported", lambda: False)
    if sys.platform == "win32":
        monkeypatch.setattr(sandbox_local.shutil, "which", lambda _name: None)
    slow = tmp_path / "_slow.py"
    # 需长于 cancel 前的 asyncio.sleep；过短会误判。约 3s 量级便于 CI（asyncio.to_thread 往往在子进程结束后才投递 CancelledError）。
    slow.write_text("import time\ntime.sleep(3)\n", encoding="utf-8")
    sandbox = _sandbox(tmp_path, default_timeout=120)
    cmd = subprocess.list2cmdline([sys.executable, "_slow.py"])
    task = asyncio.create_task(sandbox.execute(cmd))
    await asyncio.sleep(0.4)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


def test_shell_command_windows_uses_which_bash(monkeypatch):
    monkeypatch.setattr(sandbox_local.sys, "platform", "win32")
    monkeypatch.setattr(
        sandbox_local.shutil,
        "which",
        lambda name: r"C:\Sys\bash.exe" if name == "bash" else None,
    )
    assert sandbox_local._shell_command("x") == [r"C:\Sys\bash.exe", "-lc", "x"]


def test_shell_command_windows_falls_back_to_cmd(monkeypatch):
    monkeypatch.setattr(sandbox_local.sys, "platform", "win32")
    monkeypatch.setattr(sandbox_local.shutil, "which", lambda _name: None)
    assert sandbox_local._shell_command("echo") == ["cmd.exe", "/d", "/s", "/c", "echo"]
