"""Slow placement refreshes must leave the shared event loop available."""

from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider
from blade_agent.host.skills import SkillMeta, SkillRegistry
from blade_agent.host.skills.use_service import SkillUseService
from blade_agent.server.routes import sessions_files


@pytest_asyncio.fixture
async def blocked_binding():
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    started = asyncio.Event()
    release = threading.Event()
    calls = []

    def wrap(runtime):
        def resolve(session_id):
            calls.append(session_id)
            loop.call_soon_threadsafe(started.set)
            assert threading.get_ident() != loop_thread, (
                "placement refresh blocks event loop"
            )
            assert release.wait(2), "event loop did not release placement refresh"
            return runtime

        return resolve

    async def run(operation):
        task = asyncio.create_task(operation)
        try:
            await asyncio.wait_for(started.wait(), 1)
            # Another request can make progress while the placement lookup waits.
            progressed = asyncio.Event()
            loop.call_soon(progressed.set)
            await asyncio.wait_for(progressed.wait(), 1)
            assert not task.done()
        except BaseException:
            release.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
        finally:
            release.set()
        return await task

    yield SimpleNamespace(wrap=wrap, run=run, calls=calls)
    release.set()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation", ["sync", "read", "payload", "mcp", "spill", "invoke", "metadata"]
)
async def test_skill_operations_leave_loop_available_during_binding_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, blocked_binding, operation: str
):
    provider = MagicMock(spec=SandboxServiceProvider)
    provider.sync_session_skills = AsyncMock()
    run_command = AsyncMock(return_value=ExecuteResult(output="# Demo", exit_code=0))
    runtime = SimpleNamespace(
        sandbox=SimpleNamespace(provider=provider, supports_deps_install=lambda: False),
        workspace_root=tmp_path,
        run_command=run_command,
    )
    service = SkillUseService(
        SkillRegistry(registry_url=""),
        SimpleNamespace(),
        runtime_resolver=blocked_binding.wrap(runtime),
        session_workspace_resolver=lambda _sid: tmp_path,
        session_skill_root_resolver=lambda _sid: tmp_path / "skills",
    )
    meta = SkillMeta(
        skill_id="demo", md_path="/root/skills/demo/SKILL.md", source_kind="container"
    )
    if operation == "sync":
        await blocked_binding.run(service.sync_session_skills("session"))
        provider.sync_session_skills.assert_awaited_once()
    elif operation == "read":
        assert (
            await blocked_binding.run(service._kernel._read_skill_md("session", meta))
            == "# Demo"
        )
        run_command.assert_awaited_once()
    elif operation == "payload":
        payload = await blocked_binding.run(
            service._use_payload(
                session_id="session",
                requested="demo",
                meta=meta,
                content="# Demo",
                workspace=tmp_path,
                include_mcp=False,
            )
        )
        assert payload["content"] == "# Demo"
        assert payload["path"] == meta.md_path
    elif operation == "mcp":
        assert (
            await blocked_binding.run(service._plugin_mcp_supported("session")) is True
        )
    elif operation == "spill":
        value = "x" * 11000
        payload = await blocked_binding.run(
            service._format_run_result(
                ToolResult(output=json.dumps({"result": value})),
                session_id="session",
                skill_id="demo",
                tool_name="tool",
                session_workspace=tmp_path,
                schema={},
            )
        )
        assert json.loads(Path(payload["result_file"]).read_text()) == value
    elif operation == "invoke":
        monkeypatch.setattr(
            "blade_agent.host.tool_host.skill.install_skill_deps", AsyncMock()
        )
        adapter = SimpleNamespace(
            call_tool=AsyncMock(return_value=ToolResult(output='{"ok":true}'))
        )
        monkeypatch.setattr(service._kernel, "_adapter_for", lambda _path: adapter)
        result = await blocked_binding.run(
            service._kernel._invoke_skill_tool(
                meta=meta,
                skill_dir=tmp_path,
                requested_skill_id="demo",
                tool_local_name="tool",
                tool_args={},
                context=service._context("session"),
            )
        )
        assert json.loads(result.output) == {
            "skill_id": "demo",
            "tool_name": "tool",
            "result": {"ok": True},
        }
        adapter.call_tool.assert_awaited_once()
    else:
        assert (
            await blocked_binding.run(
                service._static_tool_summaries("session", meta, tmp_path)
            )
            == []
        )
        run_command.assert_awaited_once()
    assert blocked_binding.calls and set(blocked_binding.calls) == {"session"}


@pytest.mark.asyncio
async def test_pdf_preview_leaves_loop_available_during_binding_refresh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, blocked_binding
):
    source, converted = tmp_path / "input.docx", tmp_path / "output.pdf"
    sandbox = object()
    runtime = SimpleNamespace(sandbox=sandbox)
    monkeypatch.setattr(
        sessions_files,
        "_require_session_sandbox_async",
        AsyncMock(return_value=SimpleNamespace(sandbox=tmp_path, user_home=tmp_path)),
    )
    monkeypatch.setattr(
        sessions_files, "_resolve_sandbox_path", lambda *_a, **_kw: source
    )
    monkeypatch.setattr(
        sessions_files, "_resolve_pdf_cache_hit", lambda *_a: (tmp_path, None)
    )
    monkeypatch.setattr(
        sessions_files,
        "get_engine",
        lambda: SimpleNamespace(
            _execution_runtime=SimpleNamespace(
                runtime_for_session=blocked_binding.wrap(runtime)
            )
        ),
    )
    convert = AsyncMock(return_value=converted)
    monkeypatch.setattr(sessions_files, "convert_to_pdf_in_sandbox", convert)
    response = await blocked_binding.run(
        sessions_files.preview_as_pdf("session", "input.docx", "user")
    )
    assert response.path == converted
    assert response.media_type == "application/pdf"
    convert.assert_awaited_once_with(source, tmp_path, sandbox)
