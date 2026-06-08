from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.sandbox import LocalSandboxProvider
from blade_agent.host.tool_host import FileToolProvider
from blade_agent.host.tool_host import file_ops as file_ops_module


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
async def test_file_tool_provider_rejects_cross_session_and_blade_access(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_workspace_a, blade_dir_a = _make_session(tmp_path, "session-a")
    user_workspace_b, blade_dir_b = _make_session(tmp_path, "session-b")
    runtime = _runtime(user_workspace_a)
    provider = FileToolProvider(runtime)

    (user_workspace_a / "notes.txt").write_text("a", encoding="utf-8")
    (user_workspace_b / "notes.txt").write_text("b", encoding="utf-8")
    (blade_dir_a / "history" / "secret.jsonl").write_text("a-secret", encoding="utf-8")
    (blade_dir_b / "history" / "secret.jsonl").write_text("b-secret", encoding="utf-8")

    calls: list[Path] = []

    def _unexpected_read_document(path: Path, *, pages: str | None = None):
        del pages
        calls.append(path)
        raise AssertionError("read_document should not be called for rejected paths")

    monkeypatch.setattr(file_ops_module, "read_document", _unexpected_read_document)

    cross_session = await provider.call_tool(
        "Read",
        {"file_path": str(user_workspace_b / "notes.txt")},
        context=_context("session-a", user_workspace_a),
    )
    blade_access = await provider.call_tool(
        "Read",
        {"file_path": "../.blade/history/secret.jsonl"},
        context=_context("session-a", user_workspace_a),
    )
    sandbox_alias_escape = await provider.call_tool(
        "Read",
        {"file_path": "/root/智能助手工作空间/session-a/../../session-b/workspace/notes.txt"},
        context=_context("session-a", user_workspace_a),
    )

    for result in (cross_session, blade_access):
        payload = json.loads(result.output)
        assert result.is_error is True
        assert "must stay within" in payload["error"]
    sandbox_payload = json.loads(sandbox_alias_escape.output)
    assert sandbox_alias_escape.is_error is True
    assert str(tmp_path) not in sandbox_payload["error"]

    assert calls == []


@pytest.mark.asyncio
async def test_file_tool_provider_rejects_cross_session_document_reads_and_symlink_escape(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_workspace_a, blade_dir_a = _make_session(tmp_path, "session-a")
    user_workspace_b, _ = _make_session(tmp_path, "session-b")
    runtime = _runtime(user_workspace_a)
    provider = FileToolProvider(runtime)

    report_pdf = user_workspace_b / "report.pdf"
    report_docx = user_workspace_b / "report.docx"
    report_pdf.write_bytes(b"%PDF-1.4")
    report_docx.write_bytes(b"docx")
    (blade_dir_a / "history" / "secret.txt").write_text("secret", encoding="utf-8")

    (user_workspace_a / "linked-report.pdf").symlink_to(report_pdf)
    (user_workspace_a / "linked-secret.txt").symlink_to(blade_dir_a / "history" / "secret.txt")

    calls: list[Path] = []

    def _unexpected_read_document(path: Path, *, pages: str | None = None):
        del pages
        calls.append(path)
        raise AssertionError("read_document should not be called for rejected paths")

    monkeypatch.setattr(file_ops_module, "read_document", _unexpected_read_document)

    pdf_result = await provider.call_tool(
        "Read",
        {"file_path": str(report_pdf)},
        context=_context("session-a", user_workspace_a),
    )
    docx_result = await provider.call_tool(
        "Read",
        {"file_path": str(report_docx)},
        context=_context("session-a", user_workspace_a),
    )
    linked_pdf_result = await provider.call_tool(
        "Read",
        {"file_path": "linked-report.pdf"},
        context=_context("session-a", user_workspace_a),
    )
    linked_blade_result = await provider.call_tool(
        "Read",
        {"file_path": "linked-secret.txt"},
        context=_context("session-a", user_workspace_a),
    )

    for result in (pdf_result, docx_result, linked_pdf_result, linked_blade_result):
        payload = json.loads(result.output)
        assert result.is_error is True
        assert "must stay within" in payload["error"]

    assert calls == []
