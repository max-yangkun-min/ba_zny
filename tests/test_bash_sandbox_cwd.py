"""沙盒启用时 Bash 工具的 cwd 映射测试。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import BashToolProvider


DISPLAY_ROOT = "/root/智能助手工作空间/session-1"


class _FakeCommandRunner:
    def __init__(self) -> None:
        self.fg_calls: list[tuple[str, str, float, dict[str, str] | None]] = []
        self.bg_calls: list[tuple[str, str, str | None, str, dict[str, str] | None]] = []
        self.bg_status_by_id: dict[str, dict[str, Any]] = {}

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: dict[str, str] | None = None,
    ) -> ExecuteResult:
        self.fg_calls.append((command, cwd, timeout, env))
        return ExecuteResult(output="ok", exit_code=0)

    def run_command_stream(self, *args: Any, **kwargs: Any):  # pragma: no cover
        raise NotImplementedError

    async def run_background(
        self,
        command: str,
        *,
        cwd: str = ".",
        task_id: str | None = None,
        description: str = "",
        env: dict[str, str] | None = None,
        on_complete=None,
    ) -> str:
        self.bg_calls.append((command, cwd, task_id, description, env))
        bg_id = task_id or "bg-1"
        log_path = f"{DISPLAY_ROOT}/.agent/bg_tasks/{bg_id}/combined.log"
        self.bg_status_by_id[bg_id] = {
            "task_id": bg_id,
            "status": "running",
            "log_path": log_path,
        }
        if on_complete is not None:
            asyncio.get_running_loop().call_soon(
                on_complete,
                {
                    "id": bg_id,
                    "task_id": bg_id,
                    "command": command,
                    "description": description,
                    "status": "succeeded",
                    "legacy_status": "done",
                    "exit_code": 0,
                    "elapsed_seconds": 0.1,
                    "output_preview": ["done"],
                    "log_path": log_path,
                },
            )
        return bg_id

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None:
        return self.bg_status_by_id.get(task_id)

    @property
    def workspace_root(self) -> Path:
        return Path.cwd()


def _context(cwd: Path) -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(cwd))


def _daemon_context() -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd="/opt/blade-workspace/llm2-proxy",
        runtime_home="/opt/blade-workspace",
        path_namespace="native",
    )


def _user_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "session-1" / "workspace"
    workspace.mkdir(parents=True)
    return workspace


@pytest.mark.asyncio
async def test_bash_tool_provider_rewrites_cwd_for_sandbox_display(tmp_path: Path) -> None:
    runner = _FakeCommandRunner()
    provider = BashToolProvider(runner)
    user_workspace = _user_workspace(tmp_path)

    (user_workspace / "sub").mkdir()

    foreground = await provider.call_tool(
        "Bash",
        {"command": "pwd", "cwd": "sub", "description": "看 sub"},
        context=_context(user_workspace),
    )
    background = await provider.call_tool(
        "BgBash",
        {"command": "sleep 1", "cwd": "sub", "description": "bg sub"},
        context=_context(user_workspace),
    )

    fg_payload = json.loads(foreground.output)
    bg_payload = json.loads(background.output)
    assert runner.fg_calls == [
        (
            "pwd",
            f"{DISPLAY_ROOT}/sub",
            120.0,
            {"BLADE_TOOL_DESCRIPTION": "看 sub"},
        )
    ]
    assert runner.bg_calls == [
        (
            "sleep 1",
            f"{DISPLAY_ROOT}/sub",
            None,
            "bg sub",
            {"BLADE_TOOL_DESCRIPTION": "bg sub"},
        )
    ]
    assert fg_payload["cwd"] == f"{DISPLAY_ROOT}/sub"
    assert fg_payload["cwd_reset"] == DISPLAY_ROOT
    assert fg_payload["cwd_reset_note"] == f"工作目录已恢复为 {DISPLAY_ROOT}"
    assert bg_payload["cwd"] == f"{DISPLAY_ROOT}/sub"
    assert bg_payload["task_id"] == "bg-1"
    assert bg_payload["cwd_reset"] == DISPLAY_ROOT


@pytest.mark.asyncio
async def test_bash_tool_provider_preserves_daemon_native_cwd() -> None:
    runner = _FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {
            "command": "blade --help",
            "cwd": "/opt/blade-workspace/llm2-proxy",
            "description": "检查 Blade CLI",
        },
        context=_daemon_context(),
    )

    assert not result.is_error
    assert runner.fg_calls == [
        (
            "blade --help",
            "/opt/blade-workspace/llm2-proxy",
            120.0,
            {"BLADE_TOOL_DESCRIPTION": "检查 Blade CLI"},
        )
    ]


@pytest.mark.asyncio
async def test_bash_tool_provider_accepts_root_workspace_absolute_cwd_input(
    tmp_path: Path,
) -> None:
    """LLM 把上一轮结果里的 /root/智能助手工作空间/xxx 当作入参回传，应能正常解析到宿主路径。"""
    runner = _FakeCommandRunner()
    provider = BashToolProvider(runner)
    user_workspace = _user_workspace(tmp_path)

    (user_workspace / "sub").mkdir()

    result = await provider.call_tool(
        "Bash",
        {"command": "pwd", "cwd": f"{DISPLAY_ROOT}/sub", "description": "看 sub"},
        context=_context(user_workspace),
    )

    payload = json.loads(result.output)
    assert runner.fg_calls == [
        (
            "pwd",
            f"{DISPLAY_ROOT}/sub",
            120.0,
            {"BLADE_TOOL_DESCRIPTION": "看 sub"},
        )
    ]
    assert payload["cwd"] == f"{DISPLAY_ROOT}/sub"
    # 未报越界错误即说明入参被正确映射到宿主 session_dir
    assert payload["exit_code"] == 0


@pytest.mark.asyncio
async def test_bash_tool_provider_accepts_cwd_outside_user_workspace(tmp_path: Path) -> None:
    runner = _FakeCommandRunner()
    provider = BashToolProvider(runner)
    user_workspace = _user_workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()

    result = await provider.call_tool(
        "Bash",
        {"command": "pwd", "cwd": str(outside), "description": "检查外部目录"},
        context=_context(user_workspace),
    )

    payload = json.loads(result.output)
    assert result.is_error is False
    assert runner.fg_calls[0][1] == str(outside)
    assert payload["cwd"] == str(outside)


@pytest.mark.asyncio
async def test_bash_tool_provider_accepts_native_cwd_outside_daemon_home() -> None:
    runner = _FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {
            "command": "pwd",
            "cwd": "/tmp/external-project",
            "description": "检查 daemon 外部目录",
        },
        context=_daemon_context(),
    )

    assert result.is_error is False
    assert runner.fg_calls[0][1] == "/tmp/external-project"


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
@pytest.mark.parametrize("external_home", [False, True], ids=["local", "registered"])
@pytest.mark.parametrize("group_id", ["group-1", None], ids=["group", "standalone"])
async def test_session_home_maps_tools_and_context_to_mounted_workspace(
    tmp_path: Path, external_home: bool, group_id: str | None, monkeypatch
) -> None:
    from test_host_sessions import _make_engine
    from blade_agent.host.paths import resolve_tool_path, to_display_cwd
    from blade_agent.host.paths import register_user_home_path
    from blade_agent.host.prompting.builtin.workspace import build_cwd_info

    from tests._helpers.history import bind_offline_history
    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    engine = _make_engine(tmp_path)
    manager = engine.session_manager
    bind_offline_history(manager)
    if external_home:
        manager.register_user_home("user-1", tmp_path / "external-home")
    else:
        register_user_home_path(manager.local_user_home("user-1"))
    if group_id:
        from blade_agent.host.sessions.chat_groups import ChatGroupStore

        group_id = ChatGroupStore(tmp_path / "workspace").create("user-1", "分析").id
    # Restoring a session must prepare the same mapping as creating one.
    manager.create_session("session-1", "分析", user_id="user-1", chat_group_id=group_id)
    provider = SandboxServiceProvider(
        object(), user_id="user-1", session_id="session-1",
        workspace_root=manager.sandbox_workspace_for_session("session-1"),
        workspace_path=manager.workspace_display_path("session-1"),
        session_skill_root=manager.sandbox_skill_root("session-1"),
    )
    monkeypatch.setattr(
        engine, "_build_sandbox_service_provider", lambda *_args, **_kwargs: provider
    )
    sandbox = engine._create_sandbox_provider(session_id="session-1")
    workspace = manager.sandbox_workspace_for_session("session-1")
    expected = f"/root/Groups/{group_id}" if group_id else DISPLAY_ROOT
    assert sandbox.CONTAINER_SESSION_DIR == expected

    runner = _FakeCommandRunner()
    provider = BashToolProvider(runner)
    workspace_context = engine._workspace_context_for_session("session-1")
    assert workspace_context.tool_cwd == expected
    context = ToolCallContext(
        session_id="session-1", loop_name="root", cwd=workspace_context.tool_cwd,
        workspace_root=str(workspace),
    )
    for tool in ("Bash", "BgBash"):
        result = await provider.call_tool(
            tool, {"command": "pwd", "description": "查看目录"}, context=context
        )
        assert not result.is_error
        assert json.loads(result.output)["cwd"] == expected
    assert runner.fg_calls[0][1] == expected
    assert runner.bg_calls[0][1] == expected

    for raw in ("report.txt", f"{expected}/report.txt"):
        path = resolve_tool_path(raw, user_workspace=workspace)
        assert path.as_host_path() == workspace / "report.txt"
        assert path.as_sandbox_path() == f"{expected}/report.txt"
    cwd = to_display_cwd(workspace, home_alias=True)
    assert cwd == expected.replace("/root", "$HOME", 1)
    assert f"当前工作目录: {cwd}" in build_cwd_info(cwd, path_namespace="sandbox")
    if group_id:
        assert f"当前工作目录: {expected}" in manager.group_workspace_context("session-1")
    if not external_home:
        assert manager.user_home_for_user("user-1") is None
