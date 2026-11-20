from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.execution import LocalExecutionRuntime
from tests._helpers.fake_sandbox import fake_runtime_provider
from blade_agent.host.tool_host import FileToolProvider


def _runtime(workspace: Path) -> LocalExecutionRuntime:
    provider = fake_runtime_provider(workspace)
    del provider.CONTAINER_SESSION_DIR
    return LocalExecutionRuntime(workspace, provider=provider)


def _make_session(tmp_path: Path, session_id: str) -> tuple[Path, Path]:
    session_root = tmp_path / session_id
    user_workspace = session_root / "workspace"
    blade_dir = session_root / ".blade"
    (user_workspace / ".agent").mkdir(parents=True)
    (blade_dir / "history").mkdir(parents=True)
    return user_workspace, blade_dir


def _context(session_id: str, cwd: Path) -> ToolCallContext:
    return ToolCallContext(session_id=session_id, loop_name="root", cwd=str(cwd))


@pytest.mark.asyncio
async def test_file_tool_provider_allows_reads_outside_session_workspace(
    tmp_path: Path,
) -> None:
    user_workspace_a, blade_dir_a = _make_session(tmp_path, "session-a")
    user_workspace_b, blade_dir_b = _make_session(tmp_path, "session-b")
    runtime = _runtime(user_workspace_a)
    provider = FileToolProvider(runtime)

    (user_workspace_a / "notes.txt").write_text("a", encoding="utf-8")
    (user_workspace_b / "notes.txt").write_text("b", encoding="utf-8")
    (blade_dir_a / "history" / "secret.jsonl").write_text("a-secret", encoding="utf-8")
    (blade_dir_b / "history" / "secret.jsonl").write_text("b-secret", encoding="utf-8")

    cross_session = await provider.call_tool(
        "Read",
        {"file_path": str(user_workspace_b / "notes.txt")},
        context=_context("session-a", user_workspace_a),
    )
    blade_access = await provider.call_tool(
        "Read",
        {"file_path": str(blade_dir_a / "history" / "secret.jsonl")},
        context=_context("session-a", user_workspace_a),
    )
    assert cross_session.is_error is False
    assert "b" in cross_session.output
    assert blade_access.is_error is False
    assert "a-secret" in blade_access.output


@pytest.mark.asyncio
async def test_file_tool_provider_follows_symlink_outside_session_workspace(
    tmp_path: Path,
) -> None:
    user_workspace_a, blade_dir_a = _make_session(tmp_path, "session-a")
    user_workspace_b, _ = _make_session(tmp_path, "session-b")
    runtime = _runtime(user_workspace_a)
    provider = FileToolProvider(runtime)

    report = user_workspace_b / "report.txt"
    report.write_text("cross-session report", encoding="utf-8")
    (blade_dir_a / "history" / "secret.txt").write_text("secret", encoding="utf-8")

    (user_workspace_a / "linked-report.txt").symlink_to(report)
    (user_workspace_a / "linked-secret.txt").symlink_to(blade_dir_a / "history" / "secret.txt")

    linked_report_result = await provider.call_tool(
        "Read",
        {"file_path": "linked-report.txt"},
        context=_context("session-a", user_workspace_a),
    )
    linked_blade_result = await provider.call_tool(
        "Read",
        {"file_path": "linked-secret.txt"},
        context=_context("session-a", user_workspace_a),
    )

    assert linked_report_result.is_error is False
    assert "cross-session report" in linked_report_result.output
    assert linked_blade_result.is_error is False
    assert "secret" in linked_blade_result.output
