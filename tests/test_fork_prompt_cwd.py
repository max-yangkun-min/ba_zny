from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import blade_agent.host._engine_helpers as helpers_module
import blade_agent.host._engine_fork_helper as fork_helper_module
from blade_agent.core.runtime.types import AgentLoopResult, ToolCallContext
from blade_agent.host.memory import MemoryStore
from blade_agent.host.orchestrator import PromptBuildResult, PromptBuilder
from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.types import (
    AssembledContext,
    ContextSource,
    ContextValue,
    Present,
)
from blade_agent.host.sessions import SessionManager
from blade_agent.host.solutions import (
    BizRole,
    BuiltinSolutionRef,
    SessionSolutionIdentity,
    Solution,
    SolutionRegistry,
    compile_template,
)
from blade_agent.host.tool_host.fork import ForkRequest

_ = helpers_module


class _RecordingPromptBuilder:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self._builder = PromptBuilder()

    def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
        self.calls.append(kwargs)
        return self._builder.build_prompt(**kwargs)

    async def assemble_contexts(self, load_context: Any, *, system: Any):
        return await self._builder.assemble_contexts(load_context, system=system)


class _ToolRegistryStub:
    def list_tools(self, *, include_providers=None) -> list[Any]:
        return []

    def list_runtime_names(self) -> list[str]:
        return []

    def to_llm_schema(self, *, include_providers=None) -> list[Any]:
        return []

    async def call_tool(self, *args: Any, **kwargs: Any) -> Any:  # pragma: no cover
        raise NotImplementedError

    def resolve_from_llm(self, name: str) -> str:
        return name


@pytest.mark.asyncio
async def test_spawn_fork_agent_resolves_solution_from_session_snapshot(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(
        tmp_path / "workspace", default_model="session-model"
    )
    session_id = "remote-session"
    session_manager.create_session(
        session_id,
        "intent",
        user_id="user-1",
        solution_identity=SessionSolutionIdentity.from_snapshot("remote-demo"),
        biz_role_id="default",
    )
    builtin = SolutionRegistry.scan_builtin().get("general_chat")
    remote_solution = replace(builtin, manifest_id="remote-demo", ref=None)
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)
    request = ForkRequest(
        description="子任务",
        prompt="检查远程方案",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(session_manager.user_workspace(session_id)),
            mode="executing",
        ),
        tool_registry=_ToolRegistryStub(),
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=SimpleNamespace(get_body=lambda skill_id: ""),
        solution_registry=SimpleNamespace(
            get=lambda solution_id: (_ for _ in ()).throw(
                AssertionError("fork must not read the global registry")
            )
        ),
        session_solution_resolver=lambda resolved_session_id: (
            remote_solution if resolved_session_id == session_id else None
        ),
        prompt_builder=_RecordingPromptBuilder(),
        llm=object(),
        event_handler=None,
    )

    assert result.output == "done"
    assert captured["context"].session_id == session_id


@pytest.mark.asyncio
async def test_spawn_fork_agent_injects_workspace_info_and_keeps_child_context_on_user_workspace(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(
        tmp_path / "workspace", default_model="session-model"
    )
    session_id = "session-1"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    kb_content = "用户当前选择了知识库 #3；检索时使用 `--kb 3`。"
    kb_projection = ContextProjector().project(
        session_id=session_id,
        context_builder=session_manager.context_builder(session_id),
        expected=(
            AssembledContext(
                name="knowledge-base-notes",
                order=368,
                result=Present(
                    ContextValue(
                        content=kb_content,
                        source=ContextSource(
                            kind="knowledge-base-notes",
                            form="snapshot",
                            key="selection:3",
                            data={"kb_ids": [3], "replace_contribution": True},
                        ),
                        display={"title": "知识库选择"},
                    )
                ),
                injection_policy="once",
            ),
        ),
        branch_tip=None,
    )
    for entry in kb_projection.history_entries:
        session_manager.history_store(session_id).append(entry)
    asset_content = "Frozen topic asset metadata with blade topic files get report.txt"
    asset_projection = ContextProjector().project(
        session_id=session_id, context_builder=session_manager.context_builder(session_id),
        expected=(AssembledContext(name="topic-asset-references", order=369,
            result=Present(ContextValue(content=asset_content,
                source=ContextSource(kind="topic-asset-references", form="snapshot", key="message-selection",
                    data={"refs": [{"topic_id": "topic", "path": "report.txt"}], "replace_contribution": True}),
                display={}))),), branch_tip=None,
    )
    for entry in asset_projection.history_entries:
        session_manager.history_store(session_id).append(entry)

    user_workspace = session_manager.user_workspace(session_id)
    prompt_builder = _RecordingPromptBuilder()
    tool_registry = _ToolRegistryStub()
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(user_workspace),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=tool_registry,
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type(
            "SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")}
        )(),
        solution_registry=SolutionRegistry.scan_builtin(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
    )

    assert result.output == "done"
    assert len(prompt_builder.calls) == 1
    prompt_kwargs = prompt_builder.calls[0]
    assert prompt_kwargs["cwd"] == "$HOME/智能助手工作空间/session-1"
    child_user_prompt = "\n".join(
        str(message.get("content") or "") for message in captured["history"]
    )
    assert "<workspace-info>" in child_user_prompt
    assert "当前工作目录: $HOME/智能助手工作空间/session-1" in child_user_prompt
    assert "Docker 沙盒" in child_user_prompt
    assert kb_content in child_user_prompt
    assert asset_content in child_user_prompt
    assert child_user_prompt.index("<workspace-info>") < child_user_prompt.index(
        "# 你的任务"
    )
    assert prompt_kwargs["solution"].id == "general_chat"
    assert prompt_kwargs["is_child_agent"] is True

    child_context = captured["context"]
    assert child_context.cwd == str(
        session_manager.sandbox_workspace_for_session(session_id)
    )
    assert child_context.max_turns == 7


@pytest.mark.asyncio
async def test_daemon_fork_pause_keeps_native_cwd(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(
        tmp_path / "workspace", default_model="session-model"
    )
    session_id = "session-1"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    prompt_builder = _RecordingPromptBuilder()
    tool_registry = _ToolRegistryStub()
    captured_pause: list[Any] = []

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(
            output="",
            turns_used=1,
            finish_reason="paused",
            pause_tool={"tool_call_id": "ask-child-1"},
        )

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)
    native_cwd = "/opt/blade-workspace/project"
    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=native_cwd,
            runtime_home="/opt/blade-workspace",
            path_namespace="native",
            mode="executing",
            max_turns=7,
        ),
        tool_registry=tool_registry,
        max_turns=7,
    )

    await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type(
            "SkillRegistryStub",
            (),
            {"get_body": staticmethod(lambda skill_id: "")},
        )(),
        solution_registry=SolutionRegistry.scan_builtin(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
        on_child_pause=captured_pause.append,
    )

    assert prompt_builder.calls[0]["cwd"] == native_cwd
    assert captured_pause[0].cwd == native_cwd


@pytest.mark.asyncio
async def test_spawn_fork_agent_uses_session_setup_snapshot_prompt(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(
        tmp_path / "workspace", default_model="session-model"
    )
    session_id = "session-1"
    session_manager.create_session(
        session_id,
        "intent",
        solution_id="app-dev",
        biz_role_id="frontend",
    )
    session_manager.write_session_setup_snapshot(
        session_id,
        {
            "solution_ref": {"source": "builtin", "name": "app-dev"},
            "biz_role_id": "frontend",
            "biz_role_name": "前端开发",
            "role_setup_dir": str(tmp_path / "roles" / "frontend"),
            "prompt_source": "snapshot frontend prompt",
        },
    )
    solution = Solution(
        manifest_id="app-dev",
        ref=BuiltinSolutionRef(name="app-dev"),
        name="产品开发",
        version="0.1.0",
        layout_type="default",
        source_dir=tmp_path,
        compiled_template=compile_template("solution prompt", name="solution"),
        roles=(
            BizRole(
                id="frontend",
                name="前端开发",
                setup_dir=tmp_path / "roles" / "frontend",
                compiled_template=compile_template(
                    "live frontend prompt", name="frontend"
                ),
            ),
        ),
    )
    prompt_builder = _RecordingPromptBuilder()
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(session_manager.user_workspace(session_id)),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=_ToolRegistryStub(),
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type(
            "SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")}
        )(),
        solution_registry=type(
            "SolutionRegistryStub",
            (),
            {"get": staticmethod(lambda solution_id: solution)},
        )(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
    )

    assert result.output == "done"
    assert prompt_builder.calls[0]["biz_role_id"] == "frontend"
    inline = prompt_builder.calls[0]["instruction_inline_sources"]
    assert len(inline) == 1
    assert inline[0].scope == "solution-role"
    assert inline[0].content == "snapshot frontend prompt"
    child_user_prompt = "\n".join(
        str(message.get("content") or "") for message in captured["history"]
    )
    assert "snapshot frontend prompt" in child_user_prompt
    assert "live frontend prompt" not in child_user_prompt
    assert child_user_prompt.index("snapshot frontend prompt") < child_user_prompt.index(
        "# 你的任务"
    )


@pytest.mark.asyncio
async def test_spawn_fork_agent_renders_sandbox_port_access_urls(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(
        tmp_path / "workspace", default_model="session-model"
    )
    session_id = "session-1"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    # 直接写 SQLite 模拟用户端口块。表已由 create_session 触发的共享
    # engine 建好（含 host_id 分区列），这里只需按当前 host_id 写一行。
    import sqlite3 as _sqlite3

    from blade_agent.host.db import get_host_id

    _db = _sqlite3.connect(str(tmp_path / "workspace" / ".sessions.db"))
    _db.execute(
        "INSERT INTO sandbox_port_pool "
        "(host_id, host_port, user_id, allocated_at) VALUES (?, 21000, 'user-1', 0)",
        (get_host_id(),),
    )
    _db.commit()
    _db.close()
    prompt_builder = _RecordingPromptBuilder()
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(session_manager.user_workspace(session_id)),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=_ToolRegistryStub(),
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type(
            "SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")}
        )(),
        solution_registry=SolutionRegistry.scan_builtin(),
        prompt_builder=prompt_builder,
        llm=object(),
        event_handler=None,
        session_access_host_resolver=lambda sid: SimpleNamespace(
            scheme="https",
            host=f"{sid}.example.com",
        ),
    )

    assert result.output == "done"
    ports = prompt_builder.calls[0]["sandbox_ports"]
    assert ports[0].container_port == 21000
    assert ports[0].host_port == 21000
    assert ports[0].access_url == "https://session-1.example.com:21000"
    assert prompt_builder.calls[0]["request_origin"] == "https://session-1.example.com"


@pytest.mark.asyncio
async def test_fork_agent_puts_memory_in_user_message_not_system_prompt(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """记忆走 user message 的 system-reminder，system prompt 保持稳定以便命中前缀缓存。

    子 agent 自己拼 user prompt，不经过主对话那条注入路径，所以单独回归一次——
    漏掉这里的表现是子 agent 静默拿不到任何记忆。
    """
    session_manager = SessionManager(tmp_path / "workspace", default_model="m")
    session_id = "session-1"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    memory_store = MemoryStore(tmp_path / "memory.db")
    memory_store.add(
        type="feedback",
        content="报销单先看发票抬头",
        source_session="past-session",
        user_id="user-1",
    )
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(session_manager.user_workspace(session_id)),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=_ToolRegistryStub(),
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type(
            "SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")}
        )(),
        solution_registry=SolutionRegistry.scan_builtin(),
        prompt_builder=PromptBuilder(),
        llm=object(),
        event_handler=None,
        memory_store=memory_store,
    )

    assert result.output == "done"
    assert "报销单先看发票抬头" not in captured["system_prompt"]
    user_message = "\n".join(
        str(message.get("content") or "") for message in captured["history"]
    )
    assert "<system-reminder>" in user_message
    assert "报销单先看发票抬头" in user_message
    assert user_message.index("报销单先看发票抬头") < user_message.index("# 你的任务")


@pytest.mark.asyncio
async def test_fork_agent_skips_memory_when_session_memory_disabled(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """会话关掉记忆后，子 agent 也不该拿到记忆——主对话和 use_skill 都按这个开关判断。"""
    session_manager = SessionManager(tmp_path / "workspace", default_model="m")
    session_id = "session-1"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    session_manager.index.update_memory_enabled(session_id, False)
    memory_store = MemoryStore(tmp_path / "memory.db")
    memory_store.add(
        type="feedback",
        content="报销单先看发票抬头",
        source_session="past-session",
        user_id="user-1",
    )
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(fork_helper_module, "agent_loop", fake_agent_loop)

    request = ForkRequest(
        description="子任务",
        prompt="处理日志",
        skill_id=None,
        context=ToolCallContext(
            session_id=session_id,
            loop_name="root",
            cwd=str(session_manager.user_workspace(session_id)),
            mode="executing",
            max_turns=7,
        ),
        tool_registry=_ToolRegistryStub(),
        max_turns=7,
    )

    result = await fork_helper_module.spawn_fork_agent(
        request=request,
        session_manager=session_manager,
        skill_registry=type(
            "SkillRegistryStub", (), {"get_body": staticmethod(lambda skill_id: "")}
        )(),
        solution_registry=SolutionRegistry.scan_builtin(),
        prompt_builder=PromptBuilder(),
        llm=object(),
        event_handler=None,
        memory_store=memory_store,
    )

    assert result.output == "done"
    assert "报销单先看发票抬头" not in captured["system_prompt"]
    assert "报销单先看发票抬头" not in captured["history"][0]["content"]
