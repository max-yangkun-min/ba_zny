"""Child prompt business invariants through Go forks and Python child-spec queries."""
from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.memory import MemoryStore
from blade_agent.host.orchestrator import PromptBuilder, WorkspaceRuntimeContext
from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.types import AssembledContext, ContextSource, ContextValue, Present
from blade_agent.host.sessions import SessionManager
from blade_agent.host.solutions import BizRole, BuiltinSolutionRef, SessionSolutionIdentity, Solution, SolutionRegistry, compile_template
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine, run_go_context_turn,
)

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


class _RecordingPromptBuilder:
    def __init__(self):
        self.calls: list[dict[str, Any]] = []
        self.builder = PromptBuilder()

    def build_prompt(self, **kwargs):
        self.calls.append(kwargs)
        return self.builder.build_prompt(**kwargs)

    async def assemble_contexts(self, load_context, *, system):
        return await self.builder.assemble_contexts(load_context, system=system)


def _manager(tmp_path, session_id="session-1", **kwargs):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session(session_id, "intent", user_id="user-1", **kwargs)
    return manager


def _child_call(builder):
    calls = [call for call in builder.calls if call.get("is_child_agent")]
    assert len(calls) == 1
    return calls[0]


def _child_text(result):
    assert result["child_messages"], "real Go child must reach the model"
    return "\n".join(str(message.get("content") or "") for message in result["child_messages"])


async def test_spawn_fork_agent_resolves_solution_from_session_snapshot(monkeypatch, tmp_path, go_replay_baseline_binary):
    manager = _manager(tmp_path, "remote-session", solution_identity=SessionSolutionIdentity.from_snapshot("remote-demo"), biz_role_id="default")
    remote = replace(SolutionRegistry.scan_builtin().get("general_chat"), manifest_id="remote-demo", ref=None)
    builder = _RecordingPromptBuilder()
    engine = make_context_engine(tmp_path, manager, prompt_builder=builder)
    seen = []

    def resolve(sid):
        seen.append(sid)
        assert sid == "remote-session"
        return remote

    engine.get_session_solution = resolve
    result = await run_go_context_turn(engine, go_replay_baseline_binary, "remote-session", "检查远程方案", "done", monkeypatch, child=True)
    assert result["records"][-1]["status"] == "completed"
    assert _child_call(builder)["solution"] is remote
    assert seen and _child_text(result)


async def test_spawn_fork_agent_injects_workspace_info_and_keeps_child_context_on_user_workspace(monkeypatch, tmp_path, go_replay_baseline_binary):
    manager = _manager(tmp_path)
    kb = "用户当前选择了知识库 #3；检索时使用 `--kb 3`。"
    assets = "Frozen topic asset metadata with blade topic files get report.txt"
    for name, order, content, key, data in (
        ("knowledge-base-notes", 368, kb, "selection:3", {"kb_ids": [3], "replace_contribution": True}),
        ("topic-asset-references", 369, assets, "message-selection", {"refs": [{"topic_id": "topic", "path": "report.txt"}], "replace_contribution": True}),
    ):
        projection = ContextProjector().project(
            session_id="session-1", context_builder=manager.context_builder("session-1"), branch_tip=None,
            expected=(AssembledContext(name=name, order=order, injection_policy="once", result=Present(ContextValue(
                content=content, source=ContextSource(kind=name, form="snapshot", key=key, data=data), display={},
            ))),),
        )
        for entry in projection.history_entries:
            manager.history_store("session-1").append(entry)
    builder = _RecordingPromptBuilder()
    engine = make_context_engine(tmp_path, manager, prompt_builder=builder)
    engine._config.max_turns = 7
    result = await run_go_context_turn(engine, go_replay_baseline_binary, "session-1", "处理日志", "done", monkeypatch,
                                      run_input={"start_reason": "ask-user-resume"}, child=True)
    child = _child_call(builder)
    assert child["cwd"] == "$HOME/智能助手工作空间/session-1"
    text = _child_text(result)
    assert "<workspace-info>" in text
    assert "当前工作目录: $HOME/智能助手工作空间/session-1" in text
    assert "Docker 沙盒" in text
    assert kb in text and assets in text
    assert text.index("<workspace-info>") < text.index("# 你的任务")
    assert child["solution"].id == "general_chat"
    boundary = next(record for record in result["records"] if record["kind"] == "loop_started")
    assert boundary["loop_spec"]["max_turns"] == 7
    root = next(record for record in result["records"] if record["kind"] == "run_start")
    assert root["run_spec"]["cwd"] == str(engine._workspace_context_for_session("session-1").tool_cwd)


async def test_daemon_fork_pause_keeps_native_cwd(monkeypatch, tmp_path, go_replay_baseline_binary):
    manager = _manager(tmp_path)
    builder = _RecordingPromptBuilder()
    engine = make_context_engine(tmp_path, manager, prompt_builder=builder)
    native_cwd = "/opt/blade-workspace/project"
    engine._workspace_context_for_session = lambda _: WorkspaceRuntimeContext(
        host_path=manager.user_workspace("session-1"), tool_cwd=native_cwd,
        lease_binding="daemon:fixture", validate_host_path=False,
        runtime_home="/opt/blade-workspace", path_namespace="native",
    )
    result = await run_go_context_turn(engine, go_replay_baseline_binary, "session-1", "处理日志", "done", monkeypatch,
                                      child=True, pause_child=True)
    assert _child_call(builder)["cwd"] == native_cwd
    assert result["records"][-1]["status"] == "waiting_for_input"
    root = next(record for record in result["records"] if record["kind"] == "run_start")
    assert root["run_spec"]["cwd"] == native_cwd
    assert any(record["kind"] == "child_pause" for record in result["records"])


async def test_spawn_fork_agent_uses_session_setup_snapshot_prompt(monkeypatch, tmp_path, go_replay_baseline_binary):
    manager = _manager(tmp_path, solution_id="app-dev", biz_role_id="frontend")
    manager.write_session_setup_snapshot("session-1", {
        "solution_ref": {"source": "builtin", "name": "app-dev"}, "biz_role_id": "frontend",
        "biz_role_name": "前端开发", "role_setup_dir": str(tmp_path / "roles/frontend"), "prompt_source": "snapshot frontend prompt",
    })
    solution = Solution(manifest_id="app-dev", ref=BuiltinSolutionRef(name="app-dev"), name="产品开发", version="0.1.0",
                        layout_type="default", source_dir=tmp_path, compiled_template=compile_template("solution prompt", name="solution"),
                        roles=(BizRole(id="frontend", name="前端开发", setup_dir=tmp_path / "roles/frontend",
                                       compiled_template=compile_template("live frontend prompt", name="frontend")),))
    builder = _RecordingPromptBuilder()
    engine = make_context_engine(tmp_path, manager, prompt_builder=builder)
    engine.get_session_solution = lambda _: solution
    result = await run_go_context_turn(engine, go_replay_baseline_binary, "session-1", "处理日志", "done", monkeypatch, child=True)
    child = _child_call(builder)
    assert child["biz_role_id"] == "frontend"
    inline = child["instruction_inline_sources"]
    assert len(inline) == 1 and inline[0].scope == "solution-role" and inline[0].content == "snapshot frontend prompt"
    text = _child_text(result)
    assert "snapshot frontend prompt" in text and "live frontend prompt" not in text
    assert text.index("snapshot frontend prompt") < text.index("# 你的任务")


async def test_spawn_fork_agent_renders_sandbox_port_access_urls(monkeypatch, tmp_path, go_replay_baseline_binary):
    import sqlite3
    from blade_agent.host.db import get_host_id

    manager = _manager(tmp_path)
    with sqlite3.connect(manager.workspace / ".sessions.db") as db:
        db.execute("INSERT INTO sandbox_port_pool (host_id,host_port,user_id,allocated_at) VALUES (?,21000,'user-1',0)", (get_host_id(),))
    builder = _RecordingPromptBuilder()
    engine = make_context_engine(tmp_path, manager, prompt_builder=builder)
    engine._resolve_session_access_host = lambda sid: SimpleNamespace(scheme="https", host=f"{sid}.example.com")
    result = await run_go_context_turn(engine, go_replay_baseline_binary, "session-1", "处理日志", "done", monkeypatch, child=True)
    assert _child_text(result)
    child = _child_call(builder)
    port = child["sandbox_ports"][0]
    assert port.container_port == 21000 and port.host_port == 21000
    assert port.access_url == "https://session-1.example.com:21000"
    assert child["request_origin"] == "https://session-1.example.com"


async def test_fork_agent_puts_memory_in_user_message_not_system_prompt(monkeypatch, tmp_path, go_replay_baseline_binary):
    await _check_child_memory(monkeypatch, tmp_path, go_replay_baseline_binary, enabled=True)


async def test_fork_agent_skips_memory_when_session_memory_disabled(monkeypatch, tmp_path, go_replay_baseline_binary):
    await _check_child_memory(monkeypatch, tmp_path, go_replay_baseline_binary, enabled=False)


async def _check_child_memory(monkeypatch, tmp_path, binary, *, enabled):
    manager = _manager(tmp_path)
    manager.index.update_memory_enabled("session-1", enabled)
    memory = MemoryStore(tmp_path / "memory.db")
    memory.add(type="feedback", content="报销单先看发票抬头", source_session="past-session", user_id="user-1")
    engine = make_context_engine(tmp_path, manager)
    engine._memory_store = memory
    result = await run_go_context_turn(engine, binary, "session-1", "处理日志", "done", monkeypatch, child=True)
    messages = result["child_messages"]
    assert "报销单先看发票抬头" not in messages[0]["content"]
    text = "\n".join(str(message.get("content") or "") for message in messages[1:])
    if enabled:
        assert "报销单先看发票抬头" in text
        assert text.index("报销单先看发票抬头") < text.index("# 你的任务")
        assert any(record["kind"] == "context" and record.get("loop_name", "").startswith("agent:")
                   and record.get("data", {}).get("contribution_name") == "memory" for record in result["records"])
    else:
        assert "报销单先看发票抬头" not in text
