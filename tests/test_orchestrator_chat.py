from __future__ import annotations

import asyncio
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.core.runtime.types import AgentLoopResult, ToolResult, ToolSpec
from blade_agent.core.tracing import TracingLLMClient
from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.llm.session_client import SessionScopedLLMClient
from blade_agent.host.orchestrator import (
    ChatOrchestrator,
    ChatRequest,
    ChatResult,
    PromptBuildResult,
    PromptBuilder,
    WorkspaceRuntimeContext,
)
from blade_agent.host.prompting.types import (
    AssembledPrompt,
    AssemblyTrace,
    ContextLoadContext,
)
from blade_agent.host.sessions import ModeId, ModeSpec, SessionConfig, SessionStatus, TemplateId
from blade_agent.host.sessions.modes import ToolFilter
from blade_agent.host.solutions import SolutionRegistry
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION
from blade_agent.host.tool_host import DynamicToolEntry, SubmitResultToolProvider, build_submit_result_spec
from blade_agent.host.tool_host.headless import HEADLESS_RESULT_DESCRIPTION
from blade_agent.host.user_profile import UserProfileProvider


def test_tracker_current_user_profile_uses_session_credentials() -> None:
    orchestrator = object.__new__(ChatOrchestrator)
    orchestrator._tracing_provider = None
    orchestrator._session_llm_factory = lambda _session_id, _model: (
        SessionScopedLLMClient(_StubLLM(), "session-pat", user_id="user-1")
    )
    profile = LLMProfile(
        model="gateway/fast",
        api_key="startup-key",
        model_auth_mode="current_user",
    )

    llm = orchestrator._build_tracker_llm(profile, session_id="session-1")

    assert isinstance(llm, SessionScopedLLMClient)
    assert llm.session_api_key == "session-pat"
    assert llm.session_user_id == "user-1"

@dataclass
class _SessionInfo:
    id: str
    intent: str = ""
    status: SessionStatus = SessionStatus.CREATED
    created_at: datetime = datetime.now(timezone.utc)
    updated_at: datetime = datetime.now(timezone.utc)
    plan_summary: str | None = None
    user_id: str | None = "user-1"
    template_id: str | None = TemplateId.SHIP_ATTACK.value
    solution_id: str | None = None
    initiator: str | None = None


class _RecordingEventHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


class _RecordingHistoryStore:
    def __init__(self) -> None:
        self._entries: list[dict[str, Any]] = [
            {
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "existing-history"},
            }
        ]
        self.append_calls: list[tuple[dict[str, Any], str | None]] = []

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        self.append_calls.append((entry, branch_tip))
        self._entries.append(entry)
        return str(len(self._entries))

    def entries(
        self, *, branch_tip: str | None = None, materialize_external: bool = True
    ) -> list[dict[str, Any]]:
        del branch_tip
        return list(self._entries)

    @property
    def active_branch(self) -> str | None:
        if not self._entries:
            return None
        return str(len(self._entries))


class _RecordingContextBuilder:
    def __init__(self, history: list[dict[str, Any]]) -> None:
        self.history = history
        self.calls: list[str | None] = []

    def build_llm_context(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        self.calls.append(branch_tip)
        return list(self.history)


class _RecordingIndex:
    def __init__(self, session_info: _SessionInfo) -> None:
        self._session_info = session_info
        self.status_updates: list[tuple[str, SessionStatus]] = []

    def get(self, session_id: str) -> _SessionInfo | None:
        return self._session_info if session_id == self._session_info.id else None

    def record_initiator(self, session_id: str, source: str) -> None:
        session = self.get(session_id)
        if session is not None and session.initiator is None:
            session.initiator = source

    def update_status(
        self,
        session_id: str,
        status: SessionStatus,
        *,
        plan_summary: str | None = None,
        workspace_snapshot: tuple[str | None, str | None] | None = None,
    ) -> None:
        del plan_summary
        self.status_updates.append((session_id, status))


class _RecordingModeManager:
    def __init__(self, mode: str = "executing") -> None:
        self.mode = ModeId(str(mode))
        self.get_mode_calls: list[str | None] = []
        self.get_spec_calls: list[ModeId] = []
        self.specs = {
            ModeId.EXECUTING: ModeSpec(
                id=ModeId.EXECUTING,
                title="执行模式",
                prompt="",
                tool_filter=ToolFilter(),
                pause_on_tools=frozenset({"builtin:AskUserQuestion"}),
                max_turns=7,
            ),
            ModeId.PLANNING: ModeSpec(
                id=ModeId.PLANNING,
                title="规划模式",
                prompt="planning-constraint",
                tool_filter=ToolFilter(include_names=frozenset({"builtin:AskUserQuestion"})),
                pause_on_tools=frozenset({"builtin:AskUserQuestion"}),
                max_turns=7,
            ),
        }
        self.spec = self.specs[self.mode]

    def get_mode(self, history_store: Any, branch_tip: str | None = None) -> ModeId:
        del history_store
        self.get_mode_calls.append(branch_tip)
        return self.mode

    def get_spec(self, mode: ModeId | str) -> ModeSpec:
        mode_id = ModeId(str(mode))
        self.get_spec_calls.append(mode_id)
        return self.specs[mode_id]


class _RecordingSessionManager:
    def __init__(self, tmp_path: Path, *, mode: str = "executing") -> None:
        self.index = _RecordingIndex(_SessionInfo(id="session-1"))
        self.mode_manager = _RecordingModeManager(mode=mode)
        self._history_store = _RecordingHistoryStore()
        self._context_builder = _RecordingContextBuilder(
            [{"role": "assistant", "content": "existing-history"}]
        )
        self._session_dir = tmp_path / "session-1"
        self._session_dir.mkdir(parents=True, exist_ok=True)

    def history_store(self, session_id: str) -> _RecordingHistoryStore:
        assert session_id == "session-1"
        return self._history_store

    def context_builder(self, session_id: str) -> _RecordingContextBuilder:
        assert session_id == "session-1"
        return self._context_builder

    def session_dir(self, session_id: str) -> Path:
        assert session_id == "session-1"
        return self._session_dir

    def user_workspace(self, session_id: str) -> Path:
        return self.session_dir(session_id)

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        return self.session_dir(session_id)

    def read_session_setup_snapshot(self, session_id: str) -> dict[str, Any] | None:
        assert session_id == "session-1"
        return None

    def get_session_config(self, session_id: str) -> SessionConfig:
        assert session_id == "session-1"
        return SessionConfig(model="session-model", enable_thinking=True)

    def read_mcp_sources(self, session_id: str, *, include_credentials: bool = False) -> list[dict[str, Any]]:
        assert session_id == "session-1"
        return []

    def skip_confirmations(self, session_id: str) -> bool:
        assert session_id == "session-1"
        return False

    def read_chat_runtime(self, session_id: str, request_id: str) -> tuple[list[dict[str, Any]], bool, str | None]:
        assert session_id == "session-1"
        return [], False, None

    def consume_channel_context(self, session_id: str, request_id: str) -> str | None:
        assert session_id == "session-1"
        return None


class _ScopedRegistry:
    def __init__(self) -> None:
        self.call_tool = object()

    def to_llm_schema(
        self,
        *,
        include_providers: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        del include_providers
        return [
            {
                "type": "function",
                "function": {
                    "name": "AskUserQuestion",
                    "description": "ask",
                    "parameters": {},
                },
            }
        ]

    def list_tools(
        self,
        *,
        include_providers: set[str] | None = None,
    ) -> list[ToolSpec]:
        del include_providers
        return [
            ToolSpec(
                name="builtin:AskUserQuestion",
                display_name="提问",
                description="ask",
                parameters={},
            ),
            ToolSpec(
                name="skill:ReadSkill",
                display_name="读取技能",
                description="read skill",
                parameters={},
            ),
        ]

    def get_tool_spec(self, runtime_name: str) -> ToolSpec | None:
        for tool in self.list_tools():
            if tool.name == runtime_name:
                return tool
        return None

    def resolve_from_llm(self, name: str) -> str | None:
        if name == "AskUserQuestion":
            return "builtin:AskUserQuestion"
        return None


class _RecordingToolRegistry:
    def __init__(self) -> None:
        self.subset_calls: list[tuple[set[str] | None, set[str] | None]] = []
        self.scoped = _ScopedRegistry()
        self.call_tool = self.scoped.call_tool

    def to_llm_schema(
        self,
        *,
        include_providers: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        return self.scoped.to_llm_schema(include_providers=include_providers)

    def list_tools(
        self,
        *,
        include_providers: set[str] | None = None,
    ) -> list[ToolSpec]:
        return self.scoped.list_tools(include_providers=include_providers)

    def list_runtime_names(
        self,
        *,
        include_providers: set[str] | None = None,
    ) -> list[str]:
        return [tool.name for tool in self.list_tools(include_providers=include_providers)]

    def resolve_from_llm(self, name: str) -> str | None:
        return self.scoped.resolve_from_llm(name)

    def get_tool_spec(self, runtime_name: str) -> ToolSpec | None:
        for tool in self.list_tools():
            if tool.name == runtime_name:
                return tool
        return None

    def subset(
        self,
        *,
        include_providers: set[str] | None = None,
        exclude_tools: set[str] | None = None,
    ) -> _ScopedRegistry:
        self.subset_calls.append((include_providers, exclude_tools))
        return self.scoped


class _RecordingPromptBuilder:
    """Records snapshot kwargs and the per-run Context load.

    Dynamic contexts (workspace tree, user profile, …) no longer ride on
    ``build_prompt``; they load once per run through ``ContextServices``. The
    snapshot itself still comes from the real builder so the orchestrator gets
    a genuine ``AssembleContext``, while the rendered system prompt stays the
    deterministic stub the tests assert on.
    """

    def __init__(self) -> None:
        self.build_calls: list[dict[str, Any]] = []
        self.load_contexts: list[ContextLoadContext] = []
        self.assemblies: list[AssembledPrompt] = []
        self._delegate = PromptBuilder()
        self._system = AssembledPrompt(
            system_prompt="system-prompt",
            contexts=(),
            trace=AssemblyTrace(system_sections=(), contexts=()),
        )

    def build_prompt(self, **kwargs: Any) -> PromptBuildResult:
        self.build_calls.append(kwargs)
        snapshot = self._delegate.build_prompt(**kwargs)
        return PromptBuildResult(
            system_prompt=self._system.system_prompt,
            assembly=self._system,
            assemble_context=snapshot.assemble_context,
        )

    async def assemble_contexts(
        self,
        load_context: ContextLoadContext,
        *,
        system: AssembledPrompt,
    ) -> AssembledPrompt:
        self.load_contexts.append(load_context)
        # Run the orchestrator-wired loaders (memory recall, skill
        # recommendations, …) so their side effects still happen, but keep the
        # stubbed empty Context projection the assertions rely on.
        self.assemblies.append(
            await self._delegate.assemble_contexts(load_context, system=system)
        )
        return system


async def _loaded_context_value(
    prompt_builder: _RecordingPromptBuilder,
    source: str,
) -> Any:
    """Run the orchestrator-wired fetcher for one dynamic Context source."""

    load_context = prompt_builder.load_contexts[0]
    fetcher = getattr(load_context.services, source)
    assert fetcher is not None, f"orchestrator did not wire {source}"
    return await fetcher(load_context)


def test_submit_result_spec_injects_err_msg_for_schema() -> None:
    spec = build_submit_result_spec(
        {
            "type": "object",
            "properties": {"answer": {"type": "integer"}},
            "required": ["answer"],
        }
    )

    assert spec.name == "submit_result"
    assert spec.parameters["properties"]["answer"] == {"type": "integer"}
    assert spec.parameters["properties"]["err_msg"]["type"] == "string"
    assert spec.parameters["properties"]["description"]["type"] == "string"
    assert spec.parameters["required"] == ["answer", "description", "err_msg"]


def test_submit_result_spec_defaults_to_text_result() -> None:
    spec = build_submit_result_spec()

    assert spec.parameters["properties"]["result"]["type"] == "string"
    assert spec.parameters["properties"]["err_msg"]["type"] == "string"
    assert spec.parameters["properties"]["description"]["type"] == "string"
    assert spec.parameters["required"] == ["result", "description", "err_msg"]


@pytest.mark.asyncio
async def test_submit_result_provider_validates_required_and_types() -> None:
    provider = SubmitResultToolProvider(
        {
            "type": "object",
            "properties": {"answer": {"type": "integer"}},
            "required": ["answer"],
        }
    )

    missing = await provider.call_tool(
        "submit_result",
        {"err_msg": "", "description": "测试"},
        context=SimpleNamespace(),
    )
    failed_submission = await provider.call_tool(
        "submit_result",
        {"err_msg": "原因"},
        context=SimpleNamespace(),
    )
    failed_submission_with_bad_business_field = await provider.call_tool(
        "submit_result",
        {"answer": None, "err_msg": "原因"},
        context=SimpleNamespace(),
    )
    missing_err_msg = await provider.call_tool(
        "submit_result",
        {},
        context=SimpleNamespace(),
    )
    wrong_type = await provider.call_tool(
        "submit_result",
        {"answer": "42", "err_msg": "", "description": "测试"},
        context=SimpleNamespace(),
    )
    ok = await provider.call_tool(
        "submit_result",
        {"answer": 42, "err_msg": "", "description": "测试完成"},
        context=SimpleNamespace(),
    )

    assert missing.is_error is True
    assert failed_submission.is_error is False
    assert failed_submission_with_bad_business_field.is_error is False
    assert missing_err_msg.is_error is True
    assert wrong_type.is_error is True
    assert ok.is_error is False


def test_prompt_builder_adds_headless_constraint_before_date() -> None:
    prompt = PromptBuilder().build_prompt(
        mode=ModeSpec(id=ModeId.EXECUTING, title="执行模式"),
        headless=True,
        output_schema={"type": "object", "properties": {"answer": {"type": "string"}}},
        today=datetime(2026, 5, 29, tzinfo=timezone.utc).date(),
    )

    assert "<headless-mode>" in prompt.system_prompt
    assert "必须调用 submit_result 工具" in prompt.system_prompt
    assert HEADLESS_RESULT_DESCRIPTION in prompt.system_prompt
    assert TOOL_INTENT_DESCRIPTION not in prompt.system_prompt
    assert "5-10 个字的最终结论" not in prompt.system_prompt
    assert "# currentDate" not in prompt.system_prompt


def test_prompt_builder_shows_headless_tool_by_llm_name() -> None:
    prompt = PromptBuilder().build_prompt(
        mode=ModeSpec(id=ModeId.EXECUTING, title="执行模式"),
        tools=[build_submit_result_spec()],
        headless=True,
    )

    assert "`submit_result`" in prompt.system_prompt
    assert "headless__submit_result" not in prompt.system_prompt
    assert "不包括 `submit_result.description` 等结果摘要字段" in prompt.system_prompt
    assert HEADLESS_RESULT_DESCRIPTION in prompt.system_prompt


class _RecordingSkillRegistry:
    def get_session_skills(self, session_dir: Path) -> list[str]:
        assert session_dir.name == "session-1"
        return ["skill-a"]

    def auto_search(
        self,
        message: Any,
        *,
        session_dir: Path | None = None,
        registry_token: str | None = None,
    ) -> list[Any]:
        assert message == "hello"
        assert session_dir is not None
        del registry_token
        return [
            type("Skill", (), {"local": False, "skill_id": "remote-skill", "name": "remote-skill", "description": "remote"})()
        ]


class _RecordingMemoryStore:
    def __init__(self) -> None:
        self.increment_calls: list[list[int]] = []

    def list_for_injection(self, *, user_id: str | None = None, skill_name: str | None = None, limit: int = 20) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        del skill_name, limit
        assert user_id == "user-1"
        return [], [{"id": 9, "type": "feedback", "content": "memory", "record_type": "memory", "scope": "user"}]

    def increment_hit_count(self, ids: list[int]) -> None:
        self.increment_calls.append(ids)


class _StubLLM:
    default_model = "default-model"


class _DynamicProvider:
    name = "skill_dynamic:demo"

    def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
        return []

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: Any,
    ) -> ToolResult:
        del tool_name, arguments, context
        return ToolResult(output="ok")


class _RecordingTracingProvider:
    def __init__(self) -> None:
        self.chat_starts: list[dict[str, Any]] = []
        self.chat_ends: list[dict[str, Any]] = []
        self.flush_calls = 0
        # flush() 现在跑在后台线程里，测试需要等它真正执行完。
        self._flushed = threading.Event()

    def on_chat_start(self, **kwargs: Any) -> None:
        self.chat_starts.append(kwargs)

    def on_chat_end(self, **kwargs: Any) -> None:
        self.chat_ends.append(kwargs)

    def on_llm_request(self, **kwargs: Any) -> None:
        del kwargs

    def on_llm_response(self, **kwargs: Any) -> None:
        del kwargs

    def on_llm_error(self, **kwargs: Any) -> None:
        del kwargs

    def on_tool_start(self, **kwargs: Any) -> None:
        del kwargs

    def on_tool_end(self, **kwargs: Any) -> None:
        del kwargs

    def get_extra_headers(self, **kwargs: Any) -> dict[str, str]:
        del kwargs
        return {}

    def flush(self) -> None:
        self.flush_calls += 1
        self._flushed.set()

    def wait_for_flush(self, timeout: float = 5.0) -> bool:
        return self._flushed.wait(timeout)


class _RecordingChatOrchestrator:
    def __init__(self) -> None:
        self.calls: list[tuple[ChatRequest, Any]] = []
        self.stop_calls: list[str] = []

    async def chat(
        self,
        request: ChatRequest,
        *,
        event_handler: Any = None,
    ) -> ChatResult:
        self.calls.append((request, event_handler))
        return ChatResult(
            output="ok",
            status="completed",
            duration_ms=0,
            mode="executing",
        )

    def stop(self, session_id: str) -> bool:
        self.stop_calls.append(session_id)
        return False

    def cleanup_session(self, session_id: str) -> None:
        pass

    def set_event_handler(self, event_handler: Any) -> None:
        del event_handler


@pytest.mark.asyncio
async def test_chat_orchestrator_runs_full_flow(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    captured: dict[str, Any] = {}
    session_llm_calls: list[tuple[str, str | None]] = []
    builtin_resolver_calls: list[str] = []
    workspace_rebind_calls: list[str] = []
    current_workspace: list[Path] = []
    injected_image_paths: list[Path] = []
    rebound_workspace = tmp_path / "rebound-workspace"
    rebound_workspace.mkdir()

    def fake_inject_image_attachments(
        message: Any,
        session_dir: Path,
        _policy: Any,
    ) -> Any:
        injected_image_paths.append(session_dir)
        return message

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        captured["first_system_prompt"] = await kwargs["system_prompt_resolver"]()
        captured["second_system_prompt"] = await kwargs["system_prompt_resolver"]()
        current_workspace[0] = rebound_workspace
        await kwargs["on_workspace_path_changed"]()
        captured["pending_runtime_message"] = await kwargs[
            "context"
        ].prepare_pending_user_message(
            "[附件: chart.png] 已上传到工作区路径: chart.png"
        )
        assistant_entry = {
            "role": "assistant",
            "content": "assistant-output",
            "tool_calls": [
                {
                    "id": "call-1",
                    "function": {"name": "Bash", "arguments": "{}"},
                }
            ],
        }
        captured["assistant_entry"] = assistant_entry
        kwargs["on_entry"](assistant_entry)
        return AgentLoopResult(output="final-output", turns_used=2)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat._inject_image_attachments",
        fake_inject_image_attachments,
    )

    def session_llm_factory(session_id: str, model: str | None) -> _StubLLM:
        session_llm_calls.append((session_id, model))
        return _StubLLM()

    session_manager = _RecordingSessionManager(tmp_path)
    (session_manager.user_workspace("session-1") / "brief.txt").write_text(
        "customer context",
        encoding="utf-8",
    )
    session_manager.index._session_info.solution_id = "general_chat"
    session_manager.index._session_info.template_id = None
    current_workspace.append(session_manager.user_workspace("session-1"))
    tool_registry = _RecordingToolRegistry()
    prompt_builder = _RecordingPromptBuilder()
    memory_store = _RecordingMemoryStore()
    profile_provider = UserProfileProvider(
        lambda user_id: {"work_identity": "法务" if user_id == "user-1" else None}
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=tool_registry,
        prompt_builder=prompt_builder,
        skill_registry=_RecordingSkillRegistry(),
        memory_store=memory_store,
        session_llm_factory=session_llm_factory,
        solution_registry=SolutionRegistry.scan_builtin(),
        builtin_skills=[SimpleNamespace(skill_id="builtin/demo")],
        builtin_skills_resolver=lambda session_id: (
            builtin_resolver_calls.append(session_id) or []
        ),
        workspace_runtime_rebinder=lambda session_id: (
            workspace_rebind_calls.append(session_id) or True
        ),
        workspace_context_resolver=lambda _session_id: WorkspaceRuntimeContext(
            host_path=current_workspace[0],
            tool_cwd=str(current_workspace[0]),
            lease_binding="sandbox",
            validate_host_path=True,
        ),
        user_profile_provider=profile_provider,
        user_profile_subject_resolver=lambda session_id: (
            "user-1" if session_id == "session-1" else None
        ),
        session_access_host_resolver=lambda _session_id: SimpleNamespace(
            scheme="https",
            host="agent.example.com",
            port=8443,
        ),
        display_name_resolver=lambda name: {"Bash": "执行命令"}.get(name, name),
    )

    result = await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message="hello",
            model_override="override-model",
            thinking_override=False,
            reasoning_level_override="high",
            branch_tip="branch-root",
        )
    )

    assert session_manager.index.get("session-1").initiator == "ui"
    assert result.output == "final-output"
    assert result.workspace_cwd == str(rebound_workspace)
    assert workspace_rebind_calls == ["session-1"]
    assert result.status == "completed"
    assert result.model == "override-model"
    assert tool_registry.subset_calls == []
    assert session_manager.index.status_updates == [
        ("session-1", SessionStatus.RUNNING),
        ("session-1", SessionStatus.COMPLETED),
    ]
    assert captured["system_prompt"].startswith("system-prompt")
    assert captured["first_system_prompt"] == captured["system_prompt"]
    assert captured["second_system_prompt"] == captured["system_prompt"]
    # 用户 entry 就是用户原话：记忆和技能推荐已迁入 Context，不再改写这条消息。
    assert captured["history"] == [
        {"role": "assistant", "content": "existing-history"},
        {"role": "user", "content": "hello"},
    ]
    assert captured["llm_config"].model == "override-model"
    assert captured["llm_config"].enable_thinking is False
    assert captured["llm_config"].reasoning_level == "high"
    assert session_llm_calls == [("session-1", "override-model")]
    assert captured["context"].mode == "executing"
    assert captured["pause_on_tools"] == {"builtin:AskUserQuestion"}
    assert captured["max_turns"] == 7
    assert captured["context"].max_turns == 7
    assert captured["pending_runtime_message"] == (
        "[附件: chart.png] 已上传到工作区路径: chart.png"
    )
    assert injected_image_paths == [
        session_manager.user_workspace("session-1"),
        rebound_workspace,
    ]
    assert session_manager.mode_manager.get_mode_calls == ["branch-root"]
    assert session_manager._context_builder.calls == []
    history_entries = session_manager._history_store.entries()
    assert len(history_entries) == 4
    assert history_entries[1] == {
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "user",
            "content": "hello",
            "_display_content": "hello",
        },
    }
    assert history_entries[2]["kind"] == "memory_inject"
    assert history_entries[2]["loop_name"] == "root"
    persisted_turn_id = history_entries[2]["data"]["turn_id"]
    assert persisted_turn_id
    assert history_entries[2]["data"]["memory_refs"] == [
        {"id": 9, "content_preview": "memory", "skill_name": None},
    ]
    assert history_entries[3] == {
        "kind": "message",
        "loop_name": "root",
        "message": {
            "role": "assistant",
            "content": "assistant-output",
            "tool_calls": [
                {
                    "id": "call-1",
                    "display_name": "执行命令",
                    "function": {"name": "Bash", "arguments": "{}"},
                }
            ],
        },
    }
    assert "display_name" not in captured["assistant_entry"]["tool_calls"][0]
    append_calls = session_manager._history_store.append_calls
    assert len(append_calls) == 3
    assert append_calls[0] == (
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "user",
                "content": "hello",
                "_display_content": "hello",
            },
        },
        "branch-root",
    )
    assert append_calls[1][0]["kind"] == "memory_inject"
    assert append_calls[1][1] == "2"  # branch_tip after user message
    assert append_calls[2] == (
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "assistant-output",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "display_name": "执行命令",
                        "function": {"name": "Bash", "arguments": "{}"},
                    }
                ],
            },
        },
        "3",  # branch_tip after memory_inject
    )
    assert prompt_builder.build_calls[0]["base_prompt"]
    assert prompt_builder.build_calls[0]["template"] is None
    assert prompt_builder.build_calls[0]["solution"].id == "general_chat"
    assert prompt_builder.build_calls[0]["mode"].id == ModeId.EXECUTING
    # 动态 Context 每次 run 只加载一次，并交给同一次快照的 ContextServices。
    assert len(prompt_builder.load_contexts) == 1
    workspace_scan = await _loaded_context_value(prompt_builder, "workspace_tree")
    assert "brief.txt" in workspace_scan.tree
    assert prompt_builder.build_calls[0]["skills"] == ["skill-a"]
    assert prompt_builder.build_calls[0]["request_origin"] == "https://agent.example.com:8443"
    assert "法务" in await _loaded_context_value(prompt_builder, "user_profile")
    assert "法务" not in repr(captured["history"])
    # 记忆召回和 Hub 技能推荐现在作为独立 Context 交给本轮快照，
    # 不再拼进用户消息；用户 entry 保持原话。
    memory_recall = await _loaded_context_value(prompt_builder, "memory_recall")
    assert [item["content"] for item in memory_recall["injected"]] == ["memory"]
    recommendations = await _loaded_context_value(
        prompt_builder, "skill_recommendations"
    )
    assert [skill.skill_id for skill in recommendations] == ["remote-skill"]
    recalled = {
        item.name: str(item.result.value.content)
        for item in prompt_builder.assemblies[0].contexts
        if item.name in {"memory", "skill-recommendations"}
    }
    assert "memory" in recalled["memory"]
    assert "remote-skill" in recalled["skill-recommendations"]
    assert len(prompt_builder.build_calls) == 2
    assert "builtin/demo" not in prompt_builder.build_calls[0]["skills"]
    assert builtin_resolver_calls == ["session-1"]
    assert memory_store.increment_calls == [[9]]


@pytest.mark.asyncio
async def test_chat_orchestrator_headless_wires_tools_and_result(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        assert any(
            item["function"]["name"] == "submit_result"
            for item in kwargs["get_tool_specs"]()
        )
        return AgentLoopResult(
            output="",
            turns_used=1,
            finish_reason="terminal_tool",
            terminal_payload={"answer": 42, "err_msg": "\n"},
        )

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    tool_registry = _RecordingToolRegistry()
    prompt_builder = _RecordingPromptBuilder()
    profile_provider = UserProfileProvider(
        lambda user_id: {"result_preference": "最终实现效果"}
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=tool_registry,
        prompt_builder=prompt_builder,
        skill_registry=_RecordingSkillRegistry(),
        user_profile_provider=profile_provider,
        user_profile_subject_resolver=lambda _session_id: "user-1",
    )
    handler = _RecordingEventHandler()

    result = await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message="hello",
            headless=True,
            output_schema={
                "type": "object",
                "properties": {"answer": {"type": "integer"}},
                "required": ["answer"],
            },
        ),
        event_handler=handler,
    )

    assert session_manager.index.get("session-1").initiator == "sdk"
    assert tool_registry.subset_calls[0][1] == {"builtin:AskUserQuestion", "fork:Agent"}
    assert captured["pause_on_tools"] == set()
    assert captured["terminal_tools"] == {"headless:submit_result"}
    assert captured["on_no_tool_call"] is not None
    assert captured["tool_approval"].__class__.__name__ == "AutoApproveToolApproval"
    assert prompt_builder.build_calls[0]["headless"] is True
    assert "最终实现效果" in await _loaded_context_value(prompt_builder, "user_profile")
    tool_names = [tool.name for tool in prompt_builder.build_calls[0]["tools"]]
    assert "submit_result" in tool_names
    assert "headless:submit_result" not in tool_names
    assert result.status == "completed"
    assert result.structured_result == {"answer": 42, "err_msg": "\n"}
    assert handler.events[-1].type == "chat:end"
    assert handler.events[-1].payload["finish_reason"] == "terminal_tool"
    assert handler.events[-1].payload["result"] == {"answer": 42, "err_msg": "\n"}


@pytest.mark.asyncio
async def test_chat_orchestrator_headless_terminal_err_msg_marks_failed(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        return AgentLoopResult(
            output="",
            turns_used=1,
            finish_reason="terminal_tool",
            terminal_payload={"err_msg": "无法完成"},
        )

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )
    handler = _RecordingEventHandler()

    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", headless=True),
        event_handler=handler,
    )

    assert result.status == "failed"
    assert result.structured_result == {"err_msg": "无法完成"}
    assert session_manager.index.status_updates[-1] == ("session-1", SessionStatus.FAILED)
    assert handler.events[-1].payload["status"] == "failed"
    assert handler.events[-1].payload["result"] == {"err_msg": "无法完成"}


@pytest.mark.asyncio
async def test_chat_orchestrator_headless_forces_executing_mode(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(
            output="",
            turns_used=1,
            finish_reason="terminal_tool",
            terminal_payload={"result": "ok", "err_msg": ""},
        )

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path, mode="planning")
    prompt_builder = _RecordingPromptBuilder()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=prompt_builder,
        skill_registry=_RecordingSkillRegistry(),
    )

    await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", headless=True),
        event_handler=_RecordingEventHandler(),
    )

    assert session_manager.mode_manager.get_mode_calls == [None]
    assert session_manager.mode_manager.get_spec_calls == [ModeId.EXECUTING]
    assert prompt_builder.build_calls[0]["mode"].id == ModeId.EXECUTING
    assert prompt_builder.build_calls[0]["mode"].prompt == ""
    assert captured["context"].mode == "executing"
    assert prompt_builder.build_calls[0]["tools"]
    assert all(tool.name != "fork:Agent" for tool in prompt_builder.build_calls[0]["tools"])


@pytest.mark.asyncio
async def test_chat_orchestrator_headless_fallback_result_on_missing_submit(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        return AgentLoopResult(
            output="普通文本",
            turns_used=1,
            finish_reason="completed",
        )

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )
    handler = _RecordingEventHandler()

    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message="hello", headless=True),
        event_handler=handler,
    )

    assert result.status == "failed"
    assert result.structured_result == {
        "description": "提交缺失",
        "err_msg": "未通过 submit_result 交付最终结果",
        "result": "普通文本",
    }
    assert session_manager.index.status_updates[-1] == ("session-1", SessionStatus.FAILED)
    assert handler.events[-1].payload["status"] == "failed"
    assert handler.events[-1].payload["result"] == result.structured_result


@pytest.mark.asyncio
async def test_chat_orchestrator_headless_exception_end_includes_result(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        raise RuntimeError("boom")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )
    handler = _RecordingEventHandler()

    with pytest.raises(RuntimeError, match="boom"):
        await orchestrator.chat(
            ChatRequest(session_id="session-1", message="hello", headless=True),
            event_handler=handler,
        )

    assert handler.events[-1].type == "chat:end"
    assert handler.events[-1].payload["status"] == "failed"
    assert handler.events[-1].payload["result"] == {"description": "执行失败", "err_msg": "boom", "result": ""}


@pytest.mark.asyncio
async def test_chat_orchestrator_injects_tracing_headers_and_callbacks(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    tracing_provider = _RecordingTracingProvider()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        tracing_provider=tracing_provider,
    )

    result = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert result.status == "completed"
    assert captured["llm_config"].extra_headers is not None
    assert captured["llm_config"].extra_headers["X-Trace-Session-Id"] == "session-1"
    assert captured["llm_config"].extra_headers["X-Trace-Chat-Run-Id"]
    assert captured["llm_config"].extra_headers["X-Trace-Loop-Name"] == "root"
    # trace_context contains trace and stable session headers; extra_headers also includes eval headers
    for key in captured["context"].trace_context:
        assert captured["context"].trace_context[key] == captured["llm_config"].extra_headers[key]
    assert len(tracing_provider.chat_starts) == 1
    chat_start = tracing_provider.chat_starts[0]
    assert chat_start["session_id"] == "session-1"
    assert chat_start["chat_run_id"] == captured["llm_config"].extra_headers["X-Trace-Chat-Run-Id"]
    assert chat_start["loop_name"] == "root"
    assert chat_start["metadata"]["mode"] == "executing"
    assert chat_start["metadata"]["model"] == "session-model"
    assert chat_start["metadata"]["build_context_ms"] >= 0
    assert chat_start["metadata"]["build_prompt_ms"] >= 0
    assert tracing_provider.chat_ends == [
        {
            "session_id": "session-1",
            "chat_run_id": captured["llm_config"].extra_headers["X-Trace-Chat-Run-Id"],
            "loop_name": "root",
            "metadata": {
                "status": "completed",
                "duration_ms": tracing_provider.chat_ends[0]["metadata"]["duration_ms"],
            },
        }
    ]
    assert tracing_provider.wait_for_flush()
    assert tracing_provider.flush_calls == 1


@pytest.mark.asyncio
async def test_chat_orchestrator_skips_auto_search_when_registry_disabled(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    # SDK temporary uploads are snapshot-only and intentionally have no
    # persisted formal SolutionRef / solution_id.
    session_manager.index._session_info.solution_id = None
    session_manager.index._session_info.template_id = None
    solution = SimpleNamespace(
        id="custom_solution",
        name="custom_solution",
        version="",
        layout_type="standard",
        source_dir=tmp_path,
        imported_skills=(),
        ref=None,
        skill_tools_enabled=False,
        compiled_template=None,
        role=lambda _role_id: SimpleNamespace(compiled_template=None),
    )
    prompt_builder = _RecordingPromptBuilder()
    tool_registry = _RecordingToolRegistry()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=tool_registry,
        prompt_builder=prompt_builder,
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        solution_registry=SimpleNamespace(
            get=lambda _solution_id: (_ for _ in ()).throw(
                AssertionError("temporary upload must use its session snapshot")
            ),
        ),
        session_solution_resolver=lambda _session_id: solution,
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    # registry 关闭时不再向本轮快照注入技能推荐 Context。
    assert prompt_builder.load_contexts[0].services.skill_recommendations is None


@pytest.mark.asyncio
async def test_chat_orchestrator_returns_interaction_messages(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        kwargs["on_entry"]({"role": "tool", "tool_call_id": "call-1", "content": "tool-output"})
        return AgentLoopResult(output="final-output", turns_used=2)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    result = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert result.interaction_messages == (
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "assistant-output"},
        {"role": "tool", "tool_call_id": "call-1", "content": "tool-output"},
    )


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_background_completion_callback_into_tool_context(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    def on_bg_complete(session_id: str, status: dict[str, Any]) -> None:
        del session_id, status

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        on_bg_complete=on_bg_complete,
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["context"].on_background_task_completed is on_bg_complete


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_plan_progress_tracker_in_executing_mode(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    class _FakeTracker:
        def __init__(
            self,
            plan_yaml_path: Path,
            profile: Any,
            event_handler: Any,
            session_id: str,
            llm: Any | None = None,
            llm_factory: Any | None = None,
            history_store: Any | None = None,
            trace_context: dict[str, str] | None = None,
        ) -> None:
            self.plan_yaml_path = plan_yaml_path
            self.profile = profile
            self.event_handler = event_handler
            self.session_id = session_id
            self.llm_factory = llm_factory
            self.history_store = history_store
            self.trace_context = trace_context

        async def finalize(self) -> None:
            return None

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr("blade_agent.host.orchestrator.chat.PlanProgressTracker", _FakeTracker)

    session_manager = _RecordingSessionManager(tmp_path)
    (session_manager.session_dir("session-1") / "PLAN.yaml").write_text(
        "title: x\nobjective: y\nsteps: []\n",
        encoding="utf-8",
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        plan_progress_profile=SimpleNamespace(model="fast-model"),
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    tracker = captured["plan_progress_tracker"]
    assert isinstance(tracker, _FakeTracker)
    assert tracker.plan_yaml_path.name == "PLAN.yaml"
    assert tracker.profile.model == "fast-model"
    assert tracker.session_id == "session-1"
    assert callable(tracker.llm_factory)
    # trace_context is always populated with trace headers now
    assert tracker.trace_context is not None
    assert "X-Trace-Session-Id" in tracker.trace_context


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_tracing_context_into_plan_progress_tracker(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    class _FakeTracker:
        def __init__(
            self,
            plan_yaml_path: Path,
            profile: Any,
            event_handler: Any,
            session_id: str,
            llm: Any | None = None,
            llm_factory: Any | None = None,
            history_store: Any | None = None,
            trace_context: dict[str, str] | None = None,
        ) -> None:
            del plan_yaml_path, event_handler, history_store
            captured["profile"] = profile
            captured["session_id"] = session_id
            captured["llm_factory"] = llm_factory
            captured["trace_context"] = trace_context

        async def finalize(self) -> None:
            return None

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    monkeypatch.setattr("blade_agent.host.orchestrator.chat.PlanProgressTracker", _FakeTracker)

    session_manager = _RecordingSessionManager(tmp_path)
    (session_manager.session_dir("session-1") / "PLAN.yaml").write_text(
        "title: x\nobjective: y\nsteps: []\n",
        encoding="utf-8",
    )
    tracing_provider = _RecordingTracingProvider()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        plan_progress_profile=SimpleNamespace(model="fast-model"),
        tracing_provider=tracing_provider,
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["profile"].model == "fast-model"
    assert captured["session_id"] == "session-1"
    assert captured["trace_context"]["X-Trace-Session-Id"] == "session-1"
    assert captured["trace_context"]["X-Trace-Chat-Run-Id"]
    assert captured["trace_context"]["X-Trace-Loop-Name"] == "root"
    assert isinstance(captured["llm_factory"](captured["profile"]), TracingLLMClient)


@pytest.mark.asyncio
async def test_chat_orchestrator_clears_plan_tracker_on_pre_loop_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    callbacks: list[tuple[str, Any | None]] = []

    class _FakeTracker:
        def __init__(
            self,
            plan_yaml_path: Path,
            profile: Any,
            event_handler: Any,
            session_id: str,
            llm: Any | None = None,
            llm_factory: Any | None = None,
            history_store: Any | None = None,
            trace_context: dict[str, str] | None = None,
        ) -> None:
            del plan_yaml_path, profile, event_handler, llm, history_store, llm_factory, trace_context
            self.session_id = session_id

    class _FailingIndex(_RecordingIndex):
        def update_status(
            self,
            session_id: str,
            status: SessionStatus,
            *,
            plan_summary: str | None = None,
            workspace_snapshot: tuple[str | None, str | None] | None = None,
        ) -> None:
            del session_id, status, plan_summary
            raise RuntimeError("status failed")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.PlanProgressTracker", _FakeTracker)

    session_manager = _RecordingSessionManager(tmp_path)
    session_manager.index = _FailingIndex(_SessionInfo(id="session-1"))
    (session_manager.session_dir("session-1") / "PLAN.yaml").write_text(
        "title: x\nobjective: y\nsteps: []\n",
        encoding="utf-8",
    )
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
        plan_progress_profile=SimpleNamespace(model="fast-model"),
        set_plan_tracker=lambda session_id, tracker: callbacks.append((session_id, tracker)),
    )

    with pytest.raises(RuntimeError, match="status failed"):
        await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert callbacks[0][0] == "session-1"
    assert isinstance(callbacks[0][1], _FakeTracker)
    assert callbacks[1] == ("session-1", None)


@pytest.mark.asyncio
async def test_chat_orchestrator_passes_planning_mode_into_tool_context(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path, mode="planning")
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert captured["context"].mode == "planning"
    assert captured["plan_progress_tracker"] is None


@pytest.mark.asyncio
async def test_chat_orchestrator_emits_pause_tool_name_on_chat_end(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "assistant-output"})
        return AgentLoopResult(
            output="waiting",
            turns_used=1,
            pause_tool={
                "name": "AskUserQuestion",
                "arguments": {"questions": [{"question": "继续吗？"}]},
                "tool_call_id": "call-1",
            },
            finish_reason="paused",
        )

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )
    handler = _RecordingEventHandler()

    result = await orchestrator.chat(
        ChatRequest(
            session_id="session-1",
            message="hello",
        ),
        event_handler=handler,
    )

    assert result.status == "paused"
    assert result.pause_tool == {
        "name": "AskUserQuestion",
        "arguments": {"questions": [{"question": "继续吗？"}]},
        "tool_call_id": "call-1",
    }
    assert session_manager.index.status_updates == [
        ("session-1", SessionStatus.RUNNING),
        ("session-1", SessionStatus.WAITING_FOR_INPUT),
    ]
    assert [event.type for event in handler.events] == ["memory:inject:done", "user:message", "chat:start", "chat:end"]
    inject_event = handler.events[0]
    assert "turn_id" in inject_event.payload
    assert "chat_run_id" in inject_event.payload
    memory_entry = next(
        entry for entry in session_manager._history_store.entries() if entry.get("kind") == "memory_inject"
    )
    assert inject_event.payload["turn_id"] == memory_entry["data"]["turn_id"]
    assert inject_event.payload["memory_refs"] == [
        {"id": 9, "content_preview": "memory", "skill_name": None},
    ]
    payload = handler.events[-1].payload
    assert payload["status"] == "paused"
    assert payload["pause_tool"] == "AskUserQuestion"
    assert payload["pause_tool_data"] == {
        "name": "AskUserQuestion",
        "arguments": {"questions": [{"question": "继续吗？"}]},
        "tool_call_id": "call-1",
    }
    assert payload["finish_reason"] == "paused"


@pytest.mark.asyncio
async def test_chat_orchestrator_emits_chat_run_id_on_failed_chat_end(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        raise RuntimeError("provider failed")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )
    handler = _RecordingEventHandler()

    with pytest.raises(RuntimeError, match="provider failed"):
        await orchestrator.chat(
            ChatRequest(
                session_id="session-1",
                message="hello",
                headless=True,
            ),
            event_handler=handler,
        )

    chat_end = next(event for event in handler.events if event.type == "chat:end")
    assert chat_end.payload["status"] == "failed"
    assert chat_end.payload["chat_run_id"]
    error = next(event for event in handler.events if event.type == "system:error")
    failed = session_manager.history_store("session-1").entries()[-1]["message"]
    assert failed["_error_message"] == error.payload["message"] == "provider failed"
    assert any(event.type == "loop:turn" for event in handler.events)
    assert any(event.type == "llm:response:done" for event in handler.events)


@pytest.mark.asyncio
async def test_chat_orchestrator_persists_error_for_partial_failed_turn(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    async def fail_after_partial(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "半截回复", "_error": True})
        raise RuntimeError("模型连接已断开 /tmp/private-key sk-test-secret")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fail_after_partial)
    manager = _RecordingSessionManager(tmp_path)
    annotations: list[dict[str, Any]] = []
    def append_with_id(entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        entry_id = str(len(manager._history_store._entries) + 1)
        manager._history_store.append_calls.append((entry, branch_tip))
        manager._history_store._entries.append({**entry, "id": entry_id})
        return entry_id

    manager._history_store.append = append_with_id  # type: ignore[method-assign]
    manager._history_store.append_annotation = lambda entry: annotations.append(entry) or "annotation-1"  # type: ignore[attr-defined, method-assign]
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(), session_manager=manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )
    handler = _RecordingEventHandler()

    with pytest.raises(RuntimeError, match="模型连接已断开"):
        await orchestrator.chat(
            ChatRequest(session_id="session-1", message="hello"),
            event_handler=handler,
        )

    error = next(event for event in handler.events if event.type == "system:error")
    turn_error = next(entry for entry in annotations if entry["kind"] == "turn_error")
    assert turn_error["data"]["error_message"] == error.payload["message"]
    assert "sk-test-secret" not in error.payload["message"]


@pytest.mark.asyncio
async def test_chat_orchestrator_empty_output_persists_failed_turn_before_system_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """模型空响应：先落盘本轮失败回合（发出 loop:turn），再发 system:error，错误气泡才锚在本轮。"""
    async def empty_output(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(output="", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", empty_output)
    manager = _RecordingSessionManager(tmp_path)
    store = manager._history_store

    def append_with_id(entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        entry_id = str(len(store._entries) + 1)
        store.append_calls.append((entry, branch_tip))
        store._entries.append({**entry, "id": entry_id})
        return entry_id

    store.append = append_with_id  # type: ignore[method-assign]
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(), session_manager=manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )
    handler = _RecordingEventHandler()

    await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"), event_handler=handler)

    types = [event.type for event in handler.events]
    error_index = types.index("system:error")
    failed_turn_index = max(i for i, t in enumerate(types[:error_index]) if t == "loop:turn")
    assert types[failed_turn_index + 1:error_index].count("llm:response:done") == 1
    error = handler.events[error_index]
    failed = [
        entry for entry in store._entries
        if entry.get("kind") == "message" and entry["message"].get("_error") is True
    ]
    assert [entry["message"]["_error_message"] for entry in failed] == [error.payload["message"]]


@pytest.mark.asyncio
async def test_chat_orchestrator_continuation_failure_does_not_annotate_earlier_failed_turn(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    """续跑（message=None）在写入任何条目前就失败：错误说明写成本轮新的失败回合，
    不能挂到分支里更早的失败回合上。"""
    async def fail_immediately(**kwargs: Any) -> AgentLoopResult:
        raise RuntimeError("续跑时模型连接失败")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fail_immediately)
    manager = _RecordingSessionManager(tmp_path)
    store = manager._history_store
    store._entries = [
        {"id": "1", "kind": "message", "loop_name": "root", "message": {"role": "user", "content": "上一轮"}},
        {"id": "2", "kind": "message", "loop_name": "root",
         "message": {"role": "assistant", "content": "", "_error": True, "_error_message": "旧的失败"}},
    ]
    annotations: list[dict[str, Any]] = []

    def append_with_id(entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        entry_id = str(len(store._entries) + 1)
        store.append_calls.append((entry, branch_tip))
        store._entries.append({**entry, "id": entry_id})
        return entry_id

    store.append = append_with_id  # type: ignore[method-assign]
    store.append_annotation = lambda entry: annotations.append(entry) or "annotation-1"  # type: ignore[attr-defined, method-assign]
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(), session_manager=manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )

    with pytest.raises(RuntimeError, match="续跑时模型连接失败"):
        await orchestrator.chat(
            ChatRequest(session_id="session-1", message=None),
            event_handler=_RecordingEventHandler(),
        )

    assert not any(entry["kind"] == "turn_error" for entry in annotations)
    new_failed = [
        entry for entry in store._entries[2:]
        if entry.get("kind") == "message" and entry["message"].get("_error") is True
    ]
    assert [entry["message"]["_error_message"] for entry in new_failed] == ["续跑时模型连接失败"]


@pytest.mark.asyncio
async def test_chat_orchestrator_restores_dynamic_tools_after_root_pause(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    calls = 0
    captured_second_tools: list[str] = []

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        nonlocal calls
        calls += 1
        if calls == 1:
            kwargs["context"].tool_registry.load_dynamic_tools([
                DynamicToolEntry(
                    runtime_name="skill_dynamic:demo:DemoTool",
                    llm_name="DemoTool",
                    spec=ToolSpec(
                        name="DemoTool",
                        display_name="demo tool",
                        description="demo",
                        parameters={},
                    ),
                    provider=_DynamicProvider(),
                    local_name="DemoTool",
                )
            ])
            kwargs["on_entry"]({"role": "assistant", "content": ""})
            return AgentLoopResult(
                output="",
                turns_used=1,
                finish_reason="paused",
                pause_tool={
                    "name": "builtin:AskUserQuestion",
                    "tool_call_id": "ask-1",
                    "arguments": {"questions": [{"question": "继续？"}]},
                },
            )

        captured_second_tools.extend(
            item["function"]["name"] for item in kwargs["get_tool_specs"]()
        )
        kwargs["on_entry"]({"role": "assistant", "content": "done"})
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )

    paused = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))
    completed = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert paused.status == "paused"
    assert completed.status == "completed"
    assert "DemoTool" in captured_second_tools


@pytest.mark.asyncio
async def test_chat_orchestrator_keeps_root_dynamic_tools_when_resume_fails(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    calls = 0
    captured_retry_tools: list[str] = []

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        nonlocal calls
        calls += 1
        if calls == 1:
            kwargs["context"].tool_registry.load_dynamic_tools([
                DynamicToolEntry(
                    runtime_name="skill_dynamic:demo:DemoTool",
                    llm_name="DemoTool",
                    spec=ToolSpec(
                        name="DemoTool",
                        display_name="demo tool",
                        description="demo",
                        parameters={},
                    ),
                    provider=_DynamicProvider(),
                    local_name="DemoTool",
                )
            ])
            kwargs["on_entry"]({"role": "assistant", "content": ""})
            return AgentLoopResult(
                output="",
                turns_used=1,
                finish_reason="paused",
                pause_tool={"name": "builtin:AskUserQuestion", "tool_call_id": "ask-1"},
            )
        if calls == 2:
            raise RuntimeError("transient llm error")

        captured_retry_tools.extend(
            item["function"]["name"] for item in kwargs["get_tool_specs"]()
        )
        kwargs["on_entry"]({"role": "assistant", "content": "done"})
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )

    paused = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))
    with pytest.raises(RuntimeError, match="transient llm error"):
        await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))
    completed = await orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))

    assert paused.status == "paused"
    assert completed.status == "completed"
    assert "DemoTool" in captured_retry_tools


@pytest.mark.asyncio
async def test_chat_orchestrator_stop_cancels_only_target_session(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    started = asyncio.Event()

    async def blocking_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        started.set()
        await asyncio.Future()
        raise AssertionError("unreachable")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", blocking_agent_loop)

    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )

    task = asyncio.create_task(
        orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))
    )
    await started.wait()

    assert orchestrator.stop("session-1") is True

    with pytest.raises(asyncio.CancelledError):
        await task

    assert session_manager.index.status_updates[-1] == (
        "session-1",
        SessionStatus.INTERRUPTED,
    )


@pytest.mark.asyncio
async def test_chat_orchestrator_stop_all_waits_for_interrupted_state(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    started = asyncio.Event()

    async def blocking_agent_loop(**kwargs: Any) -> AgentLoopResult:
        del kwargs
        started.set()
        await asyncio.Future()
        raise AssertionError("unreachable")

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", blocking_agent_loop)
    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=_RecordingMemoryStore(),
    )
    chat_task = asyncio.create_task(
        orchestrator.chat(ChatRequest(session_id="session-1", message="hello"))
    )
    await started.wait()

    await orchestrator.stop_all_and_wait()

    with pytest.raises(asyncio.CancelledError):
        await chat_task
    assert session_manager.index.status_updates[-1] == (
        "session-1",
        SessionStatus.INTERRUPTED,
    )
    assert orchestrator.running_tasks == {}


@pytest.mark.asyncio
async def test_stop_during_final_snapshot_emits_interrupted_end_after_snapshot(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    snapshot_started = asyncio.Event()
    release_snapshot = asyncio.Event()
    snapshot_calls = 0

    async def completed_agent_loop(**kwargs: Any) -> AgentLoopResult:
        kwargs["on_entry"]({"role": "assistant", "content": "done"})
        return AgentLoopResult(output="done", turns_used=1)

    async def held_final_snapshot(*args: Any, **kwargs: Any) -> None:
        nonlocal snapshot_calls
        del args, kwargs
        snapshot_calls += 1
        if snapshot_calls == 1:
            return
        snapshot_started.set()
        waiter = asyncio.create_task(release_snapshot.wait())
        cancelled = False
        while not waiter.done():
            try:
                await asyncio.shield(waiter)
            except asyncio.CancelledError:
                cancelled = True
        if cancelled:
            raise asyncio.CancelledError

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop", completed_agent_loop
    )
    session_manager = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=session_manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
    )
    monkeypatch.setattr(
        orchestrator, "_maybe_snapshot_skill_files", held_final_snapshot
    )
    handler = _RecordingEventHandler()
    task = asyncio.create_task(
        orchestrator.chat(
            ChatRequest(session_id="session-1", message="hello"),
            event_handler=handler,
        )
    )
    await snapshot_started.wait()
    assert session_manager.index.status_updates[-1] == (
        "session-1",
        SessionStatus.COMPLETED,
    )

    assert orchestrator.stop("session-1") is True
    await asyncio.sleep(0.02)
    assert not task.done()
    assert "session-1" in orchestrator.running_tasks
    assert not [event for event in handler.events if event.type == "chat:end"]

    release_snapshot.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert session_manager.index.status_updates[-1] == (
        "session-1",
        SessionStatus.INTERRUPTED,
    )
    chat_end = [event for event in handler.events if event.type == "chat:end"]
    assert len(chat_end) == 1
    assert chat_end[0].payload["status"] == "interrupted"
    assert "session-1" not in orchestrator.running_tasks


@pytest.mark.asyncio
async def test_chat_without_user_message_skips_memory_recall(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """message=None（fork 暂停恢复、后台唤醒）不该召回记忆。

    记忆挂在 user message 上，没有 user message 就没有承载它的地方；此时仍去召回
    只会白记一次 hit_count，并发出一个模型根本没收到的 memory:inject:done。
    """

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(output="resumed", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)

    memory_store = _RecordingMemoryStore()
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        session_manager=_RecordingSessionManager(tmp_path),
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(),
        memory_store=memory_store,
    )
    handler = _RecordingEventHandler()

    result = await orchestrator.chat(
        ChatRequest(session_id="session-1", message=None),
        event_handler=handler,
    )

    assert result.status == "completed"
    assert memory_store.increment_calls == []
    assert "memory:inject:done" not in [event.type for event in handler.events]


@pytest.mark.asyncio
@pytest.mark.parametrize("start_reason", ["user", "background", "background-completion"])
async def test_background_wake_source_survives_live_event_and_history(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, start_reason: str,
) -> None:
    from blade_agent.host.projections import ProjectionBuilder

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", fake_agent_loop)
    sessions = _RecordingSessionManager(tmp_path)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(), session_manager=sessions,
        tool_registry=_RecordingToolRegistry(), prompt_builder=_RecordingPromptBuilder(),
        skill_registry=_RecordingSkillRegistry(), memory_store=_RecordingMemoryStore(),
    )
    handler = _RecordingEventHandler()
    prompt = "<system-notification>后台任务已结束</system-notification>"
    await orchestrator.chat(
        ChatRequest(session_id="session-1", message=prompt, start_reason=start_reason),
        event_handler=handler,
    )
    live = next(event.payload for event in handler.events if event.type == "user:message")
    assert live["start_reason"] == start_reason
    entries = sessions._history_store.entries()
    entry = next(item for item in entries if item.get("message", {}).get("content") == prompt)
    assert entry["message"].get("_start_reason") == ("background-completion" if start_reason == "background-completion" else None)
    from tests.projection_fixtures import FakeHistoryStore

    # This recorder returns IDs without attaching them like the real store.
    turns = ProjectionBuilder().from_history(FakeHistoryStore([{**entry, "id": live["entry_id"]}]))
    turn = turns[0]
    notices = [block.content for block in turn.blocks if block.type == "system_notification"]
    assert notices == ([{"notification_type": "bg:wakeup"}] if start_reason == "background-completion" else [])
