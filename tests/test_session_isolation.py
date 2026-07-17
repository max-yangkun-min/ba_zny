from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.sandbox import LocalSandboxProvider
from blade_agent.host.tool_host import FileToolProvider


class _SandboxRuntimeProvider(LocalSandboxProvider):
    async def install_requirements(self, **kwargs: object) -> None:
        del kwargs

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        env: dict[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None:
        await super().start_background(bg_id, command, cwd=cwd, env=env, sandbox_type=sandbox_type)

    async def stop_background(self, bg_id: str, *, sandbox_type: str = "default") -> None:
        await super().stop_background(bg_id, sandbox_type=sandbox_type)

    async def read_background_status(self, bg_id: str) -> dict[str, object] | None:
        return await super().read_background_status(bg_id)

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        return await super().read_background_log(bg_id, tail=tail)


def _runtime(workspace: Path) -> LocalExecutionRuntime:
    return LocalExecutionRuntime(workspace, provider=_SandboxRuntimeProvider(workspace))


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
