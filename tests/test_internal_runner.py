"""Runner queries reject cross-session reads and never freeze model secrets."""

from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
import json
from types import SimpleNamespace
from unittest.mock import Mock, AsyncMock

from fastapi import Depends, FastAPI
from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
from pydantic import ValidationError

from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.sessions.modes import ToolFilter
from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.prompting.types import AssembledContext, ContextServices, ContextSource, ContextValue, Present
from blade_agent.server import deps, service_auth
from blade_agent.host.orchestrator.runtime_services import RuntimeQueryConfig
from blade_agent.server.routes import internal_runner
from blade_agent.server import headless_validators, runner_validators
from blade_agent.host.sessions import SessionIndex, SessionManager
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.tool_host.workspace import WorkspaceToolProvider
from blade_agent.core.runtime.types import ToolSpec


def test_prefix_fingerprints_are_deterministic_across_workers():
    import os
    import subprocess
    import sys

    program = """
from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.tool_host.registry import ToolRegistry
from blade_agent.server.routes.internal_runner import _PREFIX_CODE_FINGERPRINT

class Provider:
    name = "example"
    def list_tools(self):
        return [ToolSpec("read", "Read", "Read files", {"type": "object"})]

registry = ToolRegistry()
registry.register(Provider())
original = registry.schema_fingerprint()
registry.unregister("example")
assert registry.schema_fingerprint() != original
registry.register(Provider())
assert registry.schema_fingerprint() == original
print(_PREFIX_CODE_FINGERPRINT, original)
"""
    fingerprints = [
        subprocess.check_output(
            [sys.executable, "-c", program],
            env=dict(os.environ, PYTHONHASHSEED=seed), text=True,
        ).strip().splitlines()[-1].split()
        for seed in ("17", "29")
    ]
    assert fingerprints[0] == fingerprints[1]
    assert all(len(value) == 64 for value in fingerprints[0])


@pytest.mark.usefixtures("offline_model_metadata")
def test_get_run_spec_excludes_credentials(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("BLADE_CHECKPOINTS_ENABLED", "true")
    registry = SimpleNamespace(
        list_tools=lambda: [], to_llm_schema=lambda: [], resolve_from_llm=lambda _: None,
        load_dynamic_tools=lambda _: None,
    )
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kw: registry)
    monkeypatch.setattr(deps, "_runtime_env_store", SimpleNamespace(get=lambda _: {"API_KEY": "runtime-secret"}))
    orchestrator = SimpleNamespace(
        _tool_registry=object(), _builtin_skills=[],
        config=RuntimeQueryConfig(default_model="model", max_turns=300, compaction_ratio=0.75),
        _workspace_context=lambda _: SimpleNamespace(
            host_path=Path("/workspace"), tool_cwd="/root/workspace",
            runtime_home="/root",
        ),
        _resolve_max_turns=lambda _: 300,
        _build_prompt=lambda **_kw: SimpleNamespace(system_prompt="prompt"),
    )
    manager = SimpleNamespace(
        read_mcp_sources=lambda *_args, **_kw: [],
        mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=ToolFilter(), model_override=None)),
        get_mode=lambda _, **_kw: "executing",
        get_session_config=lambda _: SimpleNamespace(model="model", enable_thinking=None),
        history_store=lambda _: SimpleNamespace(active_branch="tip", raw_entries=lambda: JsonlHistoryStore(tmp_path, history_dir=tmp_path).raw_entries(), entries=lambda **_kw: engine.get_messages("s1"), _materialize_entry=lambda entry: entry),
        history_dir=lambda _: tmp_path,
        artifacts_dir=lambda _: Path("/workspace/.agent/artifacts"),
        artifacts_display_path=lambda _: Path("/root/.blade/runtime/s1/artifacts"),
        blade_meta_dir=lambda _: Path("/workspace/.blade"),
        bg_logs_dir=lambda _: Path("/workspace/bg_logs"),
        runtime_state_display_path=lambda _: Path("/root/.blade/runtime/s1"),
    )
    session = SimpleNamespace(
        user_id="alice", solution_id="skill_editor", disable_tools=(), biz_role_id=None,
        compaction_ratio=None, compaction_preference="default",
    )
    engine = SimpleNamespace(
        get_session=lambda _: session,
        get_messages=lambda _: [{"kind": "message", "message": {"role": "user", "content": "hello"}}],
        session_manager=manager, runtime_services=orchestrator,
        get_session_solution=lambda _: None,
        resolve_model_profile=lambda _: LLMProfile(model="model", api_base="http://llm", api_key="secret", thinking_request_format="qwen_enable_thinking"),
    )
    spec = internal_runner._run_spec(engine, internal_runner.RunLookup(session_id="s1", user_id="alice"))
    assert spec["file_checkpoints_enabled"] is True
    assert spec["runtime_home"] == "/root"
    orchestrator._workspace_context = lambda _: SimpleNamespace(
        host_path=Path("/workspace"), tool_cwd="/root/workspace",
        runtime_home=None,
    )
    assert internal_runner._run_spec(
        engine, internal_runner.RunLookup(session_id="s1", user_id="alice")
    )["runtime_home"] == "/root"
    monkeypatch.delenv("BLADE_CHECKPOINTS_ENABLED")
    assert internal_runner._run_spec(engine, internal_runner.RunLookup(session_id="s1", user_id="alice"))["file_checkpoints_enabled"] is False
    assert spec["provider"]["model"] == "model"
    assert spec["provider"]["request_timeout_seconds"] == 300.0
    assert spec["provider"]["replay_reasoning_details"] is False
    assert "plan_progress_provider" not in spec
    assert "secret" not in str(spec)
    assert "runtime_env" not in spec
    assert "http://llm" not in str(spec)
    assert spec["message"] == "hello"

    session = engine.get_session("s1")
    engine.get_session = lambda _: session
    allowed_tools = {
        "Agent": "fork:Agent", "AskUserQuestion": "builtin:AskUserQuestion", "Read": "file_ops:Read",
        "BgBash": "bash:BgBash",
    }
    registry.list_tools = lambda: [
        ToolSpec(runtime, name, "test", {}) for name, runtime in allowed_tools.items()
    ]
    registry.to_llm_schema = lambda: [
        {"type": "function", "function": {"name": name, "parameters": {}}} for name in allowed_tools
    ]
    registry.resolve_from_llm = allowed_tools.get
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice")
    parent_spec = internal_runner._run_spec(engine, lookup)
    planning_lookup = lookup.model_copy(update={"input": internal_runner.ChatInput(message="规划", mode_override="planning")})
    planning_spec = internal_runner._run_spec(engine, planning_lookup)
    assert planning_spec["mode"] == "planning"
    assert planning_spec["tools"] == parent_spec["tools"]
    assert planning_spec["tool_names"] == parent_spec["tool_names"]
    orchestrator._tool_registry = Mock()
    orchestrator._tool_registry.schema_fingerprint.return_value = "original-schema"
    first_prefix_lookup = internal_runner.PrepareLookup(
        session_id="s1", user_id="alice",
        input=internal_runner.ChatInput(message="规划", mode_override="planning"),
        prefix_config=internal_runner.PrefixConfiguration(revision=1, publication_generation=1),
    )
    first_prefix, _ = internal_runner._run_spec_and_prompt(engine, first_prefix_lookup)
    next_prefix_lookup = first_prefix_lookup.model_copy(update={
        "cached_prefix_key": first_prefix["_prefix_key"],
        "input": internal_runner.ChatInput(message="执行", mode_override="executing"),
    })
    with monkeypatch.context() as patch:
        patch.setattr(internal_runner, "build_mode_tool_registry", Mock(side_effect=AssertionError("matched prefix rebuilt tools")))
        reused, _ = internal_runner._run_spec_and_prompt(engine, next_prefix_lookup)
        assert reused["_prefix_reused"] and reused["message"] == "执行"
        assert not {"tools", "tool_names", "system_prompt"} & reused.keys()
    orchestrator._tool_registry.schema_fingerprint.return_value = "changed-schema"
    changed, _ = internal_runner._run_spec_and_prompt(engine, next_prefix_lookup)
    assert not changed["_prefix_reused"] and changed["_prefix_key"] != first_prefix["_prefix_key"]
    with monkeypatch.context() as patch:
        patch.setattr(internal_runner, "_PREFIX_CODE_FINGERPRINT", "new-code")
        restarted, _ = internal_runner._run_spec_and_prompt(
            engine, next_prefix_lookup.model_copy(update={"cached_prefix_key": changed["_prefix_key"]})
        )
        assert not restarted["_prefix_reused"] and restarted["_prefix_key"] != changed["_prefix_key"]
    with monkeypatch.context() as patch:
        patch.setattr(internal_runner, "build_mode_tool_registry", Mock(side_effect=AssertionError("context-only rebuilt tools")))
        patch.setattr(orchestrator, "_build_prompt", Mock(return_value=SimpleNamespace()))
        context_lookup = internal_runner.PrepareLookup(
            session_id="s1", user_id="alice", section="context", resume=True, effective_mode="planning",
            input=internal_runner.ChatInput(message="继续规划", branch_tip="selected-tip"),
        )
        context_spec, _ = internal_runner._run_spec_and_prompt(engine, context_lookup)
        assert context_spec["mode"] == "planning"
        assert context_spec["branch_tip"] == "selected-tip"
        assert not {"provider", "tools", "system_prompt", "tool_specs"} & context_spec.keys()
        assert orchestrator._build_prompt.call_args.kwargs["render_system"] is False
        assert orchestrator._build_prompt.call_args.kwargs["defer_context"] is True
    assert set(parent_spec["tool_names"]) == {"AskUserQuestion", "Read", "BgBash", "spawn_agent", "send_message", "interrupt_agent", "wait"}
    wait = next(tool["function"]["parameters"] for tool in parent_spec["tools"] if tool["function"]["name"] == "wait")
    assert set(wait["properties"]) == {"agents", "commands", "timeout_seconds"}
    assert wait["required"] == []
    for name, required in (("send_message", {"name", "message", "request_id"}), ("interrupt_agent", {"name"})):
        parameters = next(tool["function"]["parameters"] for tool in parent_spec["tools"] if tool["function"]["name"] == name)
        assert set(parameters["properties"]) == set(parameters["required"]) == required
    session.parent_session_id = "parent"
    session.subagent_name = "/root/核对"
    child_spec = internal_runner._run_spec(engine, lookup)
    assert child_spec["subagent"]
    assert child_spec["tool_names"] == {"Read": "file_ops:Read", "BgBash": "bash:BgBash", "wait": "builtin:wait"}
    wait = next(tool["function"]["parameters"] for tool in child_spec["tools"] if tool["function"]["name"] == "wait")
    assert set(wait["properties"]) == {"commands", "timeout_seconds"}
    assert wait["required"] == ["commands"]
    assert "摘要超过 200 字会被截断" in child_spec["system_prompt"]
    del session.parent_session_id, session.subagent_name
    with monkeypatch.context() as patch:
        patch.setattr(deps, "get_agent_board_store_optional", lambda: SimpleNamespace(
            board_agent_title=lambda _session_id: "核对看板任务",
        ))
        board_spec = internal_runner._run_spec(engine, lookup)
        ordinary_board_input = internal_runner.ChatInput(message="继续")
        with pytest.raises(HTTPException, match="旧看板启动已中断"):
            internal_runner._run_spec(engine, lookup.model_copy(update={
                "input": ordinary_board_input.model_copy(update={"headless": True}),
            }))
    assert board_spec["subagent"] and not board_spec["headless"]
    assert board_spec["tool_names"] == child_spec["tool_names"]
    assert "核对看板任务" in board_spec["system_prompt"]
    monkeypatch.setattr(runner_validators, "load", lambda *_: {"type": "operations_analytics", "params": {"output_dir": "/workspace", "container_dir": "/sandbox"}})
    overridden = internal_runner._run_spec(engine, internal_runner.RunLookup(
        session_id="s1", user_id="alice",
        input=internal_runner.ChatInput(
            message="本轮输入", display_message="屏幕显示", model_override="other",
            client_request_id="request-1", branch_tip="previous", headless=True,
            thinking_override=False, reasoning_level_override="off",
        ),
    ))
    assert overridden["message"] == "本轮输入"
    assert overridden["display_message"] == "屏幕显示"
    assert overridden["model_override"] == "other"
    assert overridden["client_request_id"] == "request-1"
    assert overridden["branch_tip"] == "previous"
    assert overridden["headless"] is True
    assert overridden["submit_result_validator"]["type"] == "operations_analytics"
    assert overridden["provider"]["enable_thinking"] is False
    assert overridden["provider"]["thinking_params"] == {"enable_thinking": False}

    schema = {"type": "object", "properties": {"ok": {"type": "boolean"}}}
    frozen = {**overridden, "output_schema": schema, "app_runtime_note": "frozen note"}
    (tmp_path / "session.jsonl").write_text(
        json.dumps({"kind": "message", "id": "previous", "parent_id": None}) + "\n"
        + json.dumps({"kind": "run_start", "run_id": "original", "run_spec": frozen}) + "\n"
        + json.dumps({"kind": "message", "id": "tip", "parent_id": "previous"}) + "\n"
        + json.dumps({"kind": "run_end", "run_id": "original", "status": "completed"}) + "\n"
        + json.dumps({"kind": "run_start", "run_id": "compact", "run_spec": {
            "start_reason": "manual-compaction", "headless": False,
        }}) + "\n", encoding="utf-8",
    )
    prompt_calls = []
    submitted_schemas = []
    orchestrator._build_prompt = lambda **kw: (prompt_calls.append(kw) or SimpleNamespace(system_prompt="prompt"))
    monkeypatch.setattr(internal_runner, "inject_submit_result_tool", lambda _registry, value: submitted_schemas.append(value))
    for reason in ("background-completion", "ask-user-resume", "parent-continuation"):
        resumed = internal_runner._run_spec(engine, internal_runner.RunLookup(
            session_id="s1", user_id="alice", input=internal_runner.ChatInput(start_reason=reason),
        ))
        assert resumed["headless"] is True
        assert resumed["output_schema"] == schema
        assert resumed["submit_result_validator"]["type"] == "operations_analytics"
        assert resumed["app_runtime_note"] == "frozen note"
        assert resumed["thinking_override"] is False
        assert resumed["reasoning_level_override"] == "off"
        assert resumed["model_override"] == "other"
        assert submitted_schemas[-1] == schema
        assert prompt_calls[-1]["headless"] is True
        assert prompt_calls[-1]["output_schema"] == schema
    explicit = internal_runner._run_spec(engine, internal_runner.RunLookup(
        session_id="s1", user_id="alice", input=internal_runner.ChatInput(
            start_reason="ask-user-resume", headless=False, output_schema=None, app_runtime_note=None,
        ),
    ))
    assert explicit["headless"] is False
    assert explicit["output_schema"] is None
    assert explicit["submit_result_validator"] is None
    assert explicit["app_runtime_note"] is None

    session.disable_tools = ("__blade_pref:hidden_todo",)
    for mode, expected in (
        ("executing", {"builtin:plan_set", "builtin:plan_mark"}),
        ("planning", set()),
    ):
        selected = internal_runner._run_spec(engine, internal_runner.RunLookup(
            session_id="s1", user_id="alice",
            input=internal_runner.ChatInput(message="test", mode_override=mode),
        ))
        assert set(selected["disable_tools"]) == {"__blade_pref:hidden_todo"} | expected
        assert set(prompt_calls[-1]["disable_tools"]) == set(selected["disable_tools"])


def test_plugin_selection_inherits_clears_and_freezes_on_continuation(tmp_path):
    ref = {"provider": "plugin", "plugin": "library", "server": "main", "id": "one", "label": "差旅"}
    skill = {"provider": "skill", "id": "develop-skill", "label": "技能"}
    snapshot = {"refs": [ref], "content": "冻结制度", "version": "v1"}
    entries = [
        {"kind": "message", "id": "tip", "parent_id": None},
        {"kind": "run_start", "run_id": "original", "run_spec": {"branch_tip": "tip", "refs": [ref, skill], "plugin_context": snapshot, "context_attachments": [{"id": "receipt", "label": "报告", "content": "冻结回执"}]}},
    ]
    (tmp_path / "session.jsonl").write_text("\n".join(json.dumps(entry) for entry in entries), encoding="utf-8")
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        session_manager=SimpleNamespace(history_dir=lambda _: tmp_path, history_store=lambda _: SimpleNamespace(active_branch="tip", raw_entries=lambda: JsonlHistoryStore(tmp_path, history_dir=tmp_path).raw_entries())),
    )
    def resolve(**input):
        return internal_runner._resolve_run_input(engine, internal_runner.RunLookup(
            session_id="s1", user_id="alice", input=internal_runner.ChatInput(**input),
        ))
    assert resolve(message="下一问").refs == [ref]
    assert resolve(message="下一问").plugin_context is None
    assert resolve(message="下一问").context_attachments == []
    assert resolve(message="新回执", context_attachments=[{"id": "new", "label": "新资料", "content": "新结果"}]).context_attachments[0]["id"] == "new"
    assert resolve(message="清空", refs=[]).refs == []
    for reason in ("ask-user-resume", "background-completion", "parent-continuation"):
        resumed = resolve(start_reason=reason, refs=[])
        assert resumed.refs == [ref, skill]
        assert resumed.plugin_context == snapshot


def test_continuation_inherits_headless_session_before_first_frozen_run(tmp_path):
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", is_headless=True),
        session_manager=SimpleNamespace(history_dir=lambda _: tmp_path, history_store=lambda _: SimpleNamespace(active_branch=None, raw_entries=lambda: JsonlHistoryStore(tmp_path, history_dir=tmp_path).raw_entries())),
    )
    resolved = internal_runner._resolve_run_input(engine, internal_runner.RunLookup(
        session_id="s1", user_id="alice", input=internal_runner.ChatInput(start_reason="background-completion"),
    ))
    assert resolved.headless is True


@pytest.mark.asyncio
@pytest.mark.parametrize("base,overrides,expected", [
    ("https://openrouter.ai/api/v1", {}, {"provider": {"order": ["preferred"]}}),
    ("https://OPENROUTER.AI/api/v1", {"provider": {"order": ["override"]}}, {"provider": {"order": ["override"]}}),
    ("http://127.0.0.1:12345/v1", {"other": 7}, {"other": 7}),
])
async def test_runner_credentials_preserve_provider_order(monkeypatch, tmp_path, base, overrides, expected):
    monkeypatch.setattr(deps, "compose_blade_cli_env", lambda *_args, **_kwargs: {})
    manager = SimpleNamespace(
        mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(model_override=None)),
        get_mode=lambda _, **_kw: "executing", get_session_config=lambda _: SimpleNamespace(model="m"),
        history_dir=lambda _: tmp_path, history_store=lambda _: SimpleNamespace(active_branch=None, raw_entries=lambda: JsonlHistoryStore(tmp_path, history_dir=tmp_path).raw_entries()),
    )
    profile = LLMProfile(model="m", api_base=base, provider_order=["preferred"], extra_body=overrides,
                         enable_thinking=False)
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"), session_manager=manager,
        runtime_services=SimpleNamespace(config=RuntimeQueryConfig("m", 300, 0.75)),
        resolve_model_profile=lambda _: profile,
    )
    result = await internal_runner.get_credential(internal_runner.RunLookup(session_id="s1", user_id="alice"), None, engine)
    assert result["llm_extra_body"] == expected
    assert not any(key.startswith("plan_llm_") for key in result)
    assert profile.extra_body == overrides


@pytest.mark.asyncio
async def test_operations_validator_rebuilds_from_session_and_preserves_result(tmp_path) -> None:
    output = tmp_path / "output"
    output.mkdir()
    (output / "分析结果.yaml").write_text("ok: true", encoding="utf-8")
    descriptor = {"type": "operations_analytics", "params": {
        "output_dir": str(output), "container_dir": "/sandbox/workspace",
    }}
    manager = SimpleNamespace(blade_meta_dir=lambda _: tmp_path / ".blade")
    headless_validators.save(manager, "s1", descriptor)
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"), session_manager=manager)
    schema = {"type": "object", "properties": {"result_path": {"type": "string"}}, "required": ["result_path"]}

    async def check(path: str) -> str | None:
        payload = internal_runner.SubmitResultValidation(
            session_id="s1", user_id="alice", output_schema=schema,
            arguments={"result_path": path, "description": "完成", "err_msg": ""},
        )
        return (await internal_runner.validate_submit_result(payload, None, engine))["error"]

    assert headless_validators.load(manager, "s1") == descriptor
    validation_error, submitted_path = headless_validators.validate_with_path(
        {"result_path": "/sandbox/workspace/分析结果.yaml"}, descriptor,
    )
    assert validation_error is None
    assert submitted_path == (output / "分析结果.yaml").resolve()
    assert await check("分析结果.yaml") is None
    assert await check("/sandbox/workspace/分析结果.yaml") is None
    assert await check("../outside.yaml") == "分析结果路径必须位于当前工作区"
    outside = tmp_path / "outside.yaml"
    outside.write_text("ok: false", encoding="utf-8")
    (output / "escape.yaml").symlink_to(outside)
    assert await check("escape.yaml") == "分析结果路径必须位于当前工作区"
    assert await check("missing.yaml") == "分析结果文件不存在: missing.yaml"
    assert await check("") == "请提交分析结果 YAML 文件路径"
    with pytest.raises(ValidationError):
        internal_runner.SubmitResultValidation(
            session_id="s1", user_id="alice", output_schema=schema,
            arguments={"result_path": "分析结果.yaml"},
            submit_result_validator=descriptor,
        )
    assert headless_validators.validate({}, {"type": "unknown", "params": {}}) == "提交结果校验配置无效"


def test_runner_routes_require_service_key_and_owned_session(tmp_path) -> None:
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"))
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    client = TestClient(app)
    body = {"session_id": "s1", "user_id": "bob"}
    assert client.post("/internal/runner/prepare", json=body).status_code == 401
    key = service_auth._load_or_create_key().hex()
    result = client.post("/internal/runner/prepare", json=body, headers={"Authorization": f"Bearer {key}"})
    assert result.status_code == 404
    for route in ("select-model", "model-config"):
        payload = {**body, "model": "new"} if route == "select-model" else body
        assert client.post(f"/internal/runner/{route}", json=payload).status_code == 401
        assert client.post(f"/internal/runner/{route}", json=payload, headers={"Authorization": f"Bearer {key}"}).status_code == 404


@pytest.mark.asyncio
async def test_context_atoms_return_loader_result_without_projecting(monkeypatch, tmp_path) -> None:
    snapshot = SimpleNamespace(
        workspace=SimpleNamespace(host_path=tmp_path), shared={},
        registry_allowed=True, is_tool_disabled=lambda *_: False,
    )
    prompt = SimpleNamespace(assemble_context=snapshot)
    monkeypatch.setattr(internal_runner, "_run_spec_and_prompt", lambda *_args: (
        {"message": "hello", "branch_tip": None, "client_request_id": None, "start_reason": "user", "topic_asset_note": None}, prompt,
    ))
    monkeypatch.setattr(internal_runner, "ContextBuilder", lambda _: object())
    monkeypatch.setattr(internal_runner.ContextProjector, "prior_state", lambda self, **_kw: SimpleNamespace(values={}))
    async def registry_pat(_user_id):
        return None
    monkeypatch.setattr(deps, "get_registry_pat_for_user_async", registry_pat)
    value = ContextValue(
        content="profile text", source=ContextSource(kind="profile", form="snapshot", key="alice"), display={},
    )
    from tests.test_session_mcp import channel_context
    from tests._helpers.history import bind_offline_history
    channel_manager = SessionManager(tmp_path / "channel-workspace")
    bind_offline_history(channel_manager)
    channel_session, _ = channel_manager.create_session("channel-session", "channel retry", user_id="alice")
    channel = channel_context("准备重试仍需要周围群聊")
    channel_manager.write_channel_context(channel_session.id, "channel-request", channel)
    channels = []
    env_keys = []
    skill = {"provider": "skill", "id": "develop-skill", "label": "开发技能"}
    skill_refs = []
    async def assemble(_prompt, _load):
        skill_refs.append(_load.skill_refs)
        channels.append(await _load.services.channel_context(_load))
        if _load.services.environment_keys is not None:
            env_keys.append(await _load.services.environment_keys(_load))
        return SimpleNamespace(contexts=(AssembledContext(name="user-profile", order=10, result=Present(value)),))
    orchestrator = SimpleNamespace(
        _build_context_services=lambda **kw: ContextServices(channel_context=AsyncMock(return_value=kw["channel_context"])),
        _complete_prompt_assembly=assemble,
    )
    manager = SimpleNamespace(
        read_mcp_sources=lambda *_args, **_kw: [],
        history_store=lambda _: SimpleNamespace(active_branch=None, raw_entries=lambda: JsonlHistoryStore(tmp_path, history_dir=tmp_path).raw_entries()),
        history_dir=lambda _: tmp_path,
        read_chat_runtime=lambda _sid, request: channel_manager.read_chat_runtime(channel_session.id, request),
        read_channel_context=lambda *_args: None,
    )
    engine = SimpleNamespace(
        runtime_services=orchestrator, session_manager=manager,
        get_session=lambda _: SimpleNamespace(user_id="alice", memory_enabled=False, biz_role_id=None),
        get_session_solution=lambda _: None,
    )
    result = await internal_runner.load_context_atoms(
        internal_runner.RunLookup(session_id="s1", user_id="alice"), None, engine,
    )
    assert result["skill_recommendation_input"] == {
        "is_root": True, "frozen": False, "registry_allowed": True, "bash_disabled": False,
        "input_kind": None, "start_reason": "user", "search_query": "hello",
        "display_query": "hello", "prior_value": None,
    }
    assert result["atoms"] == [{
        "name": "user-profile", "order": 10, "status": "present",
        "value": {"content": "profile text", "source": {"kind": "profile", "form": "snapshot", "key": "alice", "version": 1, "data": {}}, "display": {}},
        "error_code": None, "update_format": "snapshot", "injection_policy": "refresh", "retained_value": None,
    }]

    manager.read_channel_context = lambda _sid, request: channel_manager.read_channel_context(channel_session.id, request)
    for keys in (["seat_ip", "API_KEY", "API_KEY"], []):
        await internal_runner.load_context_atoms(
            internal_runner.RunLookup(session_id="s1", user_id="alice", environment_keys=keys,
                input=internal_runner.ChatInput(client_request_id="channel-request", refs=[skill])), None, engine,
        )
    assert env_keys == [["__FULL_BASELINE__", "API_KEY", "seat_ip"], ["__FULL_BASELINE__"]]
    assert channels == [None, channel, channel]
    assert skill_refs == [(), (skill,), (skill,)]
    assert channel_manager.read_channel_context(channel_session.id, "channel-request") == channel


@pytest.mark.asyncio
async def test_child_spec_loads_skill_and_child_context_without_root_spec(monkeypatch, tmp_path) -> None:
    skill_file = tmp_path / "SKILL.md"
    skill_file.write_text("Use the ledger", encoding="utf-8")
    skill = SimpleNamespace(skill_id="ledger", md_path=skill_file, aliases=lambda: ("ledger", "books"))
    web_names = ("WebSearch", "WebFetch")
    registry = SimpleNamespace(
        to_llm_schema=lambda: [
            {"type": "function", "function": {"name": name}} for name in web_names
        ],
        list_tools=lambda: [ToolSpec(name=f"builtin:{name}", display_name=name,
                                     description=name, parameters={}) for name in web_names],
        resolve_from_llm=lambda name: f"builtin:{name}",
    )
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kw: registry)
    monkeypatch.setattr(internal_runner, "_run_spec", lambda *_args: pytest.fail("built root run spec"))
    parent_identity = SimpleNamespace(value=ContextValue(content="frozen parent identity", source=ContextSource(kind="agent-identity", form="snapshot", key="identity"), display={}))
    monkeypatch.setattr(internal_runner.ContextProjector, "prior_state", lambda self, **_kw: SimpleNamespace(values={"agent-identity": parent_identity}))

    async def registry_pat(_user_id):
        return None

    monkeypatch.setattr(deps, "get_registry_pat_for_user_async", registry_pat)
    seen = {}

    def build_prompt(**kwargs):
        seen.update(kwargs)
        return SimpleNamespace(system_prompt="child system", assemble_context=SimpleNamespace(
            workspace=SimpleNamespace(host_path=tmp_path), shared={}))

    async def assemble(prompt, load):
        assert load.loop_name == "agent:one"
        assert load.prior["agent-identity"] is parent_identity
        assert load.services.memory_recall is None
        assert load.services.user_profile is not None
        assert load.services.sandbox_agents_md is not None
        assert await load.services.agent_customization(load) == {"behavior": {"name": "数智·网信"}}
        return SimpleNamespace(system_prompt=prompt.system_prompt, contexts=(
            AssembledContext("child-memory", 1, Present(ContextValue(
                content="child memory", source=ContextSource(kind="memory", key="child", form="snapshot"),
                display={"title": "child memory"},
            ))),
        ))

    services = ContextServices(
        user_profile=lambda _ctx: None,
        agent_customization=AsyncMock(return_value={"behavior": {"name": "数智·网信"}}),
        sandbox_agents_md=lambda _ctx: None,
    )
    orchestrator = SimpleNamespace(
        _tool_registry=object(), _skill_registry=SimpleNamespace(get_session_skills=lambda _: [skill]),
        _builtin_skills=[], _memory_store=None,
        _workspace_context=lambda _: SimpleNamespace(host_path=tmp_path),
        _build_prompt=build_prompt, _build_context_services=lambda **_kw: services,
        _complete_prompt_assembly=assemble,
    )
    manager = SimpleNamespace(
        read_mcp_sources=lambda *_args, **_kw: [],
        mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=None)),
        get_mode=lambda _, **_kw: "executing", sandbox_skill_root=lambda _: tmp_path,
        history_store=lambda _: SimpleNamespace(active_branch=None, raw_entries=lambda: JsonlHistoryStore(tmp_path, history_dir=tmp_path).raw_entries()),
        history_dir=lambda _: tmp_path,
        read_channel_context=lambda *_args: None,
    )
    engine = SimpleNamespace(
        session_manager=manager, runtime_services=orchestrator,
        get_session=lambda _: SimpleNamespace(user_id="alice", memory_enabled=False),
        get_session_solution=lambda _: None,
    )
    request = internal_runner.ChildSpecLookup(
        session_id="s1", user_id="alice", loop_name="agent:one", prompt="Check totals", skill_id="books",
    )
    result = await internal_runner.get_child_spec(request, None, engine)
    assert seen["child_skill_layer"] == "<skill-context>\nUse the ledger\n</skill-context>"
    assert seen["active_skill_id"] == "ledger"
    assert {item.name for item in seen["tools"]} == {"builtin:WebSearch", "builtin:WebFetch"}
    assert set(result["tool_names"].values()) == {"builtin:WebSearch", "builtin:WebFetch"}
    assert result["context_loop_name"] == "agent:one"
    assert len(result["context_atoms"]) == 1
    assert result["context_atoms"][0]["status"] == "present"
    assert result["context_atoms"][0]["value"]["content"] == "child memory"
    assert "context_messages" not in result and "context_records" not in result
    with pytest.raises(HTTPException, match="not available"):
        await internal_runner.get_child_spec(request.model_copy(update={"skill_id": "missing"}), None, engine)

    bundled = tmp_path / "builtin" / "develop-skill"
    bundled.mkdir(parents=True)
    (bundled / "SKILL.md").write_text("Write skills", encoding="utf-8")
    orchestrator._builtin_skills = [SimpleNamespace(
        skill_id="develop-skill", md_path="/opt/blade/builtin/develop-skill/SKILL.md", source_dir=str(bundled),
        source_kind="container", aliases=lambda: ("develop-skill",),
    )]
    await internal_runner.get_child_spec(request.model_copy(update={"skill_id": "develop-skill"}), None, engine)
    assert seen["child_skill_layer"] == "<skill-context>\nWrite skills\n</skill-context>"
    assert seen["active_skill_id"] == "develop-skill"


@pytest.mark.asyncio
async def test_cd_record_is_returned_then_committed_after_append(monkeypatch) -> None:
    change = {"from": "/workspace", "to": "/workspace/project", "tool_call_id": "call-1"}
    async def deferred(_name, _args, *, context):
        assert context.tool_call_id == "call-1"
        return ToolResult(output="changed", metadata={"workspace_change": change})
    updated = []
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        get_messages=lambda _: [{"id": "record-1", "kind": "workspace_change", "data": change}],
        session_manager=SimpleNamespace(
            read_mcp_sources=lambda *_args, **_kw: [],
            history_dir=lambda _: Path("/workspace/.blade/history"),
            project_workspace_path=lambda _sid: None,
            update_workspace_path=lambda _sid, path: updated.append(path),
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=object())),
            get_mode=lambda _, **_kw: "executing",
        ),
        runtime_services=SimpleNamespace(
            _workspace_context=lambda _: SimpleNamespace(tool_cwd="/workspace", host_path=Path("/workspace"), runtime_home="/root"),
            _tool_registry=SimpleNamespace(call_tool_for_runner=deferred),
        ),
    )
    registry = SimpleNamespace(list_runtime_names=lambda: ["workspace:CD"])
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kwargs: registry)
    result = await internal_runner.call_platform_tool(
        internal_runner.PlatformToolCall(session_id="s1", user_id="alice", name="workspace:CD", tool_call_id="call-1", arguments={}),
        None, engine,
    )
    assert result["append_records"] == [{"kind": "workspace_change", "loop_name": "root", "data": change}]
    assert updated == []
    await internal_runner.commit_workspace_change(
        internal_runner.WorkspaceCommit(session_id="s1", user_id="alice", record_id="record-1"), None, engine,
    )
    assert updated == ["/workspace/project"]


@pytest.mark.asyncio
async def test_project_creation_commit_accepts_the_linked_project_workspace() -> None:
    """Creating a project links the session first, then the runner confirms the
    same workspace. There is no standalone path to update, and it must not fail.
    """
    change = {"from": "/workspace", "to": "/workspace/project"}
    updated = []
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        get_messages=lambda _: [{"id": "record-1", "kind": "workspace_change", "data": change}],
        session_manager=SimpleNamespace(
            project_workspace_path=lambda _sid: "/workspace/project",
            update_workspace_path=lambda _sid, path: updated.append(path),
        ),
    )
    result = await internal_runner.commit_workspace_change(
        internal_runner.WorkspaceCommit(session_id="s1", user_id="alice", record_id="record-1"), None, engine,
    )
    assert result == {"ok": True}
    assert updated == []


@pytest.mark.asyncio
async def test_project_creation_commit_rejects_a_different_project_workspace() -> None:
    change = {"from": "/workspace", "to": "/workspace/other"}
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        get_messages=lambda _: [{"id": "record-1", "kind": "workspace_change", "data": change}],
        session_manager=SimpleNamespace(
            project_workspace_path=lambda _sid: "/workspace/project",
            update_workspace_path=lambda _sid, path: None,
        ),
    )
    with pytest.raises(internal_runner.HTTPException) as raised:
        await internal_runner.commit_workspace_change(
            internal_runner.WorkspaceCommit(session_id="s1", user_id="alice", record_id="record-1"), None, engine,
        )
    assert raised.value.status_code == 409


@pytest.mark.asyncio
@pytest.mark.parametrize("loop_name", ["agent:one", "workflow:one"])
async def test_child_cd_returns_python_rejection_without_changing_workspace(monkeypatch, tmp_path, loop_name) -> None:
    workspace = tmp_path / "workspace"
    manager = SessionManager(workspace, index=SessionIndex(workspace))
    manager.index.create(session_id="s1", intent="普通对话", workspace_path=str(workspace))
    provider = WorkspaceToolProvider(Mock(), manager)
    registry = SimpleNamespace(list_runtime_names=lambda: ["workspace:CD"])
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kw: registry)
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        session_manager=SimpleNamespace(
            read_mcp_sources=lambda *_args, **_kw: [],
            history_dir=manager.history_dir,
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=object())),
            get_mode=lambda _, **_kw: "executing",
        ),
        runtime_services=SimpleNamespace(
            _workspace_context=lambda _: SimpleNamespace(
                tool_cwd=str(workspace), host_path=workspace, runtime_home=str(tmp_path),
            ),
            _tool_registry=SimpleNamespace(call_tool_for_runner=provider.call_for_runner),
        ),
    )
    result = await internal_runner.call_platform_tool(
        internal_runner.PlatformToolCall(
            session_id="s1", user_id="alice", loop_name=loop_name, name="workspace:CD",
            tool_call_id="call-1", arguments={"path": str(tmp_path), "copy_current_files": False},
        ),
        None, engine,
    )
    assert result["result"]["is_error"] is True
    assert json.loads(result["result"]["output"]) == {
        "error": "只有主智能体可以永久切换整个会话的工作目录",
    }
    assert result["append_records"] == []
    assert manager.index.get("s1").workspace_path == str(workspace)


@pytest.mark.asyncio
async def test_group_workspace_commit_is_rejected() -> None:
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice", chat_group_id="group-1"))
    with pytest.raises(internal_runner.HTTPException) as raised:
        await internal_runner.commit_workspace_change(
            internal_runner.WorkspaceCommit(session_id="s1", user_id="alice", record_id="record-1"), None, engine,
        )
    assert raised.value.status_code == 409


@pytest.mark.asyncio
async def test_platform_tool_rejects_session_filtered_name(monkeypatch) -> None:
    async def must_not_execute(*_args, **_kwargs):
        raise AssertionError("filtered tool executed")
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kw: SimpleNamespace(list_runtime_names=lambda: []))
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", disable_tools=("builtin:WebSearch",)),
        session_manager=SimpleNamespace(
            read_mcp_sources=lambda *_args, **_kw: [],
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=object())),
            get_mode=lambda _, **_kw: "executing",
        ),
        runtime_services=SimpleNamespace(_tool_registry=SimpleNamespace(call_tool=must_not_execute)),
    )
    value = await internal_runner.call_platform_tool(
        internal_runner.PlatformToolCall(session_id="s1", user_id="alice", name="builtin:WebSearch"), None, engine,
    )
    assert value["result"]["is_error"] is True
    assert json.loads(value["result"]["output"])["error"] == "Tool 'builtin:WebSearch' is not registered."


def test_convert_rich_file_accepts_binary_body(monkeypatch, tmp_path) -> None:
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"))
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    seen = []
    from blade_agent.host.tool_host import _document_readers
    def read_document(path, *, pages):
        seen.append((path.read_bytes(), pages))
        return "pdf text", {"pages": 1}
    monkeypatch.setattr(_document_readers, "read_document", read_document)
    key = service_auth._load_or_create_key().hex()
    response = TestClient(app).post("/internal/runner/convert-rich-file", content=b"%PDF-sample", headers={
        "Authorization": f"Bearer {key}", "Content-Type": "application/pdf",
        "X-Runner-Session-ID": "s1", "X-Runner-User-ID": "alice",
        "X-Runner-Pages": "1",
        "X-Runner-Content-SHA256": hashlib.sha256(b"%PDF-sample").hexdigest(),
    })
    assert response.status_code == 200
    assert response.json()["content"] == "pdf text"
    assert seen == [(b"%PDF-sample", "1")]


@pytest.mark.parametrize("explicit_branch", [False, True], ids=["active", "supplied"])
@pytest.mark.parametrize("keep_old_answer", [False, True], ids=["rewind", "switch"])
def test_continuation_ignores_frozen_runs_on_abandoned_answer_branch(tmp_path, explicit_branch, keep_old_answer):
    schema = {"type": "object", "properties": {"ok": {"type": "boolean"}}}
    frozen = {"branch_tip": None, "model": "original-model", "headless": True,
              "output_schema": schema, "thinking_override": False,
              "app_runtime_note": "original note", "start_reason": "user"}
    entries = [
        {"kind": "run_start", "run_id": "original", "run_spec": frozen},
        {"kind": "message", "id": "question", "parent_id": None},
        {"kind": "run_end", "run_id": "original", "status": "waiting_for_input"},
        {"kind": "run_start", "run_id": "discarded", "run_spec": {"branch_tip": "discarded-answer", "model": "wrong-model",
                                             "headless": False, "output_schema": None,
                                             "app_runtime_note": "discarded note"}},
        {"kind": "run_end", "run_id": "discarded", "status": "completed"},
        {"kind": "rewind_marker", "target_id": "question"},
        {"kind": "ask_user_answer", "id": "new-answer", "parent_id": "question"},
        {"kind": "run_start", "run_id": "compact", "run_spec": {"branch_tip": "new-answer", "start_reason": "manual-compaction"}},
    ]
    if keep_old_answer:
        entries.insert(3, {"kind": "ask_user_answer", "id": "discarded-answer", "parent_id": "question"})
    (tmp_path / "session.jsonl").write_text("".join(json.dumps(entry) + "\n" for entry in entries))
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", is_headless=False),
        session_manager=SimpleNamespace(history_dir=lambda _: tmp_path,
            history_store=lambda _: SimpleNamespace(active_branch="discarded-answer" if explicit_branch else "new-answer", raw_entries=lambda: entries)),
    )
    supplied = {"start_reason": "ask-user-resume"}
    if explicit_branch:
        supplied["branch_tip"] = "new-answer"
    resolved = internal_runner._resolve_run_input(engine, internal_runner.RunLookup(
        session_id="s1", user_id="alice", input=internal_runner.ChatInput(**supplied),
    ))
    assert resolved.model_override == "original-model"
    assert resolved.headless is True
    assert resolved.output_schema == schema
    assert resolved.thinking_override is False
    assert resolved.app_runtime_note == "original note"


@pytest.mark.usefixtures("offline_model_metadata")
def test_real_engine_query_service_survives_loop_removal(tmp_path, monkeypatch):
    from blade_agent.host.engine import Engine
    from blade_agent.host.llm import EngineConfig

    engine = Engine( tmp_path / "workspace", EngineConfig(model="test", api_key="unused"),
                    llm_client=SimpleNamespace(default_model="default-model"))
    sequence = 0
    def write(sid, operation, payload):
        nonlocal sequence
        assert operation == "write"
        sequence += 1
        record = {**payload["write"]["record"], "log_seq": sequence}
        path = engine.session_manager.history_dir(sid) / "session.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a") as stream:
            stream.write(json.dumps(record) + "\n")
        return {"record": record}
    engine.session_manager.set_history_writer(write)
    session_id = engine.create_session("hello", user_id="alice")
    from tests._helpers.sandbox import use_bss_sandbox_for_test
    use_bss_sandbox_for_test(engine, session_id)
    lookup = internal_runner.RunLookup(session_id=session_id, user_id="alice", input=internal_runner.ChatInput(message="hello"))
    assert not hasattr(engine, "_chat_orchestrator")
    assert callable(engine.runtime_services._build_prompt)
    assert callable(engine.runtime_services._build_context_services)
    from blade_agent.host.user_profile import UserProfileProvider
    provider = UserProfileProvider(lambda _user_id: {})
    import threading
    caller = threading.get_ident()
    def read_customization():
        assert threading.get_ident() != caller
        return {"behavior": {"name": "数智·网信", "instructions": "协助网信工作"}}
    provider.set_customization_reader(read_customization)
    engine._user_profile_provider = provider
    services = engine.runtime_services._build_context_services(session_id=session_id, user_workspace=tmp_path)
    assert asyncio.run(services.agent_customization(None))["behavior"]["name"] == "数智·网信"
    engine._user_profile_provider = None
    services = engine.runtime_services._build_context_services(session_id=session_id, user_workspace=tmp_path)
    assert asyncio.run(services.agent_customization(None)) == {}
    from sqlalchemy import event
    from blade_agent.host import db
    from blade_agent.host.runner_reads import runner_read_scope

    queries = []
    database = db.get_engine(engine.session_manager.workspace / ".sessions.db")
    def count_sql(_conn, _cursor, statement, _params, _ctx, _many):
        queries.append(statement)
    event.listen(database, "before_cursor_execute", count_sql)
    try:
        baseline = internal_runner._run_spec(engine, lookup)
        baseline_reads = len(queries)
        queries.clear()
        with runner_read_scope():
            spec = internal_runner._run_spec(engine, lookup)
        snapshot_reads = len(queries)
        assert spec == baseline
        assert snapshot_reads < baseline_reads / 2
        print(f"run-spec SQL baseline={baseline_reads}, snapshot={snapshot_reads}")
        engine.session_manager.index.update_memory_enabled(session_id, False)
        with runner_read_scope():
            assert engine.get_session(session_id).memory_enabled is False
            with pytest.raises(HTTPException) as error:
                internal_runner._owned_session(engine, lookup.model_copy(update={"user_id": "bob"}))
            assert error.value.status_code == 404
    finally:
        event.remove(database, "before_cursor_execute", count_sql)
    assert spec["session_id"] == session_id
    assert spec["model"] == "test"
    assert spec["message"] == "hello"
    engine.set_env_resolver(lambda _sid, _skill, **kw: kw.get("runtime_env", {}))
    env = asyncio.run(internal_runner.resolve_tool_env(
        internal_runner.ToolEnvLookup(session_id=session_id, user_id="alice", runtime_env={"KEY": "value"}), engine=engine,
    ))
    assert env == {"env": {"KEY": "value"}}




@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.parametrize("ssl_value,verify", [
    (None, False), ("", False), ("invalid", False),
    ("false", False), ("0", False), ("no", False), ("off", False), (" FALSE ", False),
    ("true", True), ("1", True), ("yes", True), ("on", True), (" TRUE ", True),
])
def test_runner_provider_freezes_transport_and_reasoning_policy(monkeypatch, ssl_value, verify):
    from blade_agent.host.llm.config import EngineConfig

    if ssl_value is None:
        monkeypatch.delenv("SSL_VERIFY", raising=False)
    else:
        monkeypatch.setenv("SSL_VERIFY", ssl_value)
    monkeypatch.setenv("LLM_REQUEST_TIMEOUT_SECONDS", "42")
    profile = EngineConfig(model="anthropic/claude", base_url="https://openrouter.ai/api/v1").create_profile()
    policy = internal_runner._runner_provider(profile)
    assert policy["request_timeout_seconds"] == 42
    assert policy["verify_tls"] is verify
    assert policy["replay_reasoning_details"] is True
    assert policy["requires_reasoning_replay"] is True
    assert "api_key" not in policy
    assert "api_base" not in policy


@pytest.mark.parametrize("dialect,level,mapping,advertised,chosen", [
    ("openai_reasoning_effort", "max", {}, "low, medium, high", "high"),
    ("openrouter_reasoning", "max", {"high": "advanced", "max": "maximum"}, "advanced, maximum", "advanced"),
    ("deepseek_thinking", "minimal", {}, "high", "high"),
    ("zai_thinking", "MAX", {"HIGH": "advanced", "max": "maximum"}, "advanced. received: maximum", "advanced"),
    ("openai_reasoning_effort", None, {}, "low or high", "high"),
    ("qwen_enable_thinking", "max", {}, "high", "high"),
    ("sglang_chat_template", "max", {}, "high", "high"),
])
def test_runner_reasoning_candidates_match_python_request_builder(dialect, level, mapping, advertised, chosen):
    from blade_agent.host.llm.client import _build_request_kwargs, _reasoning_fallback, _resolve_dialect_for

    profile = LLMProfile(model="fixture", api_base="http://127.0.0.1", thinking_request_format=dialect,
                         enable_thinking=True, reasoning_level=level, reasoning_effort_map=mapping)
    compat = _resolve_dialect_for(profile, supports_vision=False).compat
    decision = _reasoning_fallback(profile, Exception("Valid levels: " + advertised))
    assert decision is not None and decision.wire_value == chosen
    kwargs, options = _build_request_kwargs(profile, [], None, compat, decision)
    expected = {key: value for key, value in kwargs.items()
                if key not in {"model", "messages", "stream", "stream_options"}}
    expected.update(options.get("extra_body", {}))
    policy = internal_runner._runner_provider(profile)
    output_field = policy["max_tokens_field"]
    assert output_field in {"max_tokens", "max_completion_tokens"}
    assert expected.pop(output_field) == policy["max_tokens"] == profile.max_tokens
    candidate = next(item for item in policy["reasoning_fallbacks"] if item["value"] == chosen)
    assert candidate["thinking_params"] == expected
    if mapping:
        assert mapping.get("max") not in {item["value"] for item in policy["reasoning_fallbacks"]}


@pytest.mark.parametrize("enabled,level", [(False, "high"), (True, "off")])
def test_runner_does_not_fallback_when_thinking_disabled(enabled, level):
    profile = LLMProfile(model="fixture", api_base="http://127.0.0.1", enable_thinking=enabled,
                         reasoning_level=level, thinking_request_format="openai_reasoning_effort")
    assert internal_runner._runner_provider(profile)["reasoning_fallbacks"] == []


@pytest.mark.asyncio
async def test_runner_snapshot_threads_requests_and_workspace_updates(tmp_path):
    from sqlalchemy import event
    from blade_agent.host import db
    from blade_agent.host.runner_reads import runner_read_scope

    manager = SessionManager(tmp_path, index=SessionIndex(tmp_path))
    manager.index.create(session_id="alice", intent="a", user_id="alice", workspace_path="/root/old")
    manager.index.create(session_id="bob", intent="b", user_id="bob", workspace_path="/root/bob")
    database = db.get_engine(tmp_path / ".sessions.db")
    reads = []
    def count_sql(_conn, _cursor, statement, _params, _ctx, _many):
        reads.append(statement)
    event.listen(database, "before_cursor_execute", count_sql)
    entered, changed = asyncio.Event(), asyncio.Event()
    try:
        async def old_request():
            with runner_read_scope():
                first = await asyncio.to_thread(manager.index.get, "alice")
                entered.set()
                await changed.wait()
                copies = await asyncio.gather(*[
                    asyncio.to_thread(manager.index.get, "alice") for _ in range(8)
                ])
                assert all(info is first for info in copies)
                assert await asyncio.to_thread(manager.workspace_display_path, "alice") == "/root/old"

        async def next_request():
            await entered.wait()
            await asyncio.to_thread(manager.index.update_workspace_path, "alice", "/root/new")
            with runner_read_scope():
                assert (await asyncio.to_thread(manager.index.get, "alice")).workspace_path == "/root/new"
                assert (await asyncio.to_thread(manager.index.get, "bob")).user_id == "bob"
            changed.set()

        await asyncio.gather(old_request(), next_request())
        selects = [sql for sql in reads if sql.startswith("SELECT")]
        assert len(selects) == 4
        assert manager.workspace_display_path("alice") == "/root/new"
    finally:
        event.remove(database, "before_cursor_execute", count_sql)


@pytest.mark.asyncio
async def test_runner_completed_read_does_not_wait_for_other_cold_metadata(tmp_path):
    import threading
    from blade_agent.host.runner_reads import runner_read, runner_read_scope

    index = SessionIndex(tmp_path)
    index.create(session_id="alice", intent="task", user_id="alice")
    entered, release = threading.Event(), threading.Event()

    class SlowMetadata:
        @runner_read
        def get(self, _sid):
            entered.set()
            assert release.wait(2)
            return None

    with runner_read_scope():
        session = await asyncio.to_thread(index.get, "alice")
        cold = asyncio.create_task(asyncio.to_thread(SlowMetadata().get, "alice"))
        try:
            assert await asyncio.to_thread(entered.wait, 1)
            cached = await asyncio.wait_for(asyncio.to_thread(index.get, "alice"), 0.5)
            assert cached is session
        finally:
            release.set()
            await cold


@pytest.mark.asyncio
@pytest.mark.parametrize("credential", [True, False], ids=["credential", "tool-env"])
async def test_runner_lookup_reuses_session_but_refreshes_next_request(tmp_path, monkeypatch, credential):
    from sqlalchemy import event
    from blade_agent.host import db

    manager = SessionManager(tmp_path, index=SessionIndex(tmp_path))
    manager.index.create(session_id="s1", intent="a", user_id="alice", model="old")
    profile = LLMProfile(model="old", api_key="old-key")
    monkeypatch.setattr(deps, "compose_blade_cli_env", lambda *_a, **_kw: {})
    engine = SimpleNamespace(
        get_session=manager.index.get, session_manager=manager,
        _resolve_session_user_id=lambda sid: manager.index.get(sid).user_id,
        resolve_model_profile=lambda _: profile,
        runtime_services=SimpleNamespace(config=RuntimeQueryConfig("old", 300, 0.75)),
    )
    engine.runtime_services._env_resolver = deps._make_env_resolver(
        SimpleNamespace(get_env_bucket=lambda *_a: {}), SimpleNamespace(get=lambda _: {}), engine,
    )
    lookup = internal_runner.ToolEnvLookup(
        session_id="s1", user_id="alice", input=internal_runner.ChatInput(message="hello", refs=[]),
    )
    call = internal_runner.get_credential if credential else internal_runner.resolve_tool_env
    database = db.get_engine(tmp_path / ".sessions.db")
    reads = []
    def count_sql(_conn, _cursor, statement, _params, _ctx, _many):
        if statement.startswith("SELECT"):
            reads.append(statement)
    event.listen(database, "before_cursor_execute", count_sql)
    try:
        await call(lookup, engine=engine)
        assert len(reads) == 1
        manager.index.update_session_env("s1", {"CURRENT": "new"})
        profile = LLMProfile(model="old", api_key="new-key")
        reads.clear()
        result = await call(lookup, engine=engine)
        assert len(reads) == 1
        assert (result["llm_api_key"] if credential else result["env"]["CURRENT"]) == ("new-key" if credential else "new")
        with pytest.raises(HTTPException) as error:
            await call(lookup.model_copy(update={"user_id": "bob"}), engine=engine)
        assert error.value.status_code == 404
    finally:
        event.remove(database, "before_cursor_execute", count_sql)
@pytest.mark.asyncio
async def test_flow_prepare_hands_go_a_validated_expanded_plan(monkeypatch) -> None:
    from blade_agent.host.resources.flow import parse_flow
    from blade_agent.host.resources.runtime import FlowPlan

    flow = parse_flow({"steps": [
        {"id": "git", "type": "command", "command": "git log '{{topic}}'"},
        {"id": "gate", "type": "choice", "prompt": "有 {{git}} 吗", "then": [{"id": "t", "type": "agent", "prompt": "写", "skill": "org/w"}], "else_stop": True, "else_output": "无"},
    ], "inputs": [{"name": "topic", "default": "x"}], "result": "{{gate}}"}, name="main")
    calls: list = []

    from blade_agent.host.run_credentials import run_registry_token

    async def prepare_flow(session_id, skill_id, flow_name, inputs):
        calls.append((session_id, skill_id, flow_name, inputs))
        assert run_registry_token(session_id) == (True, "tok"), "绑定技能要用用户凭据从 Hub 拉"
        if skill_id == "org/none":
            return "技能「org/none」未安装或无权访问,无法运行它的固定流程"
        return FlowPlan(flow=flow, label="技能「org/x」", ctx={"topic": "x"}, note="", env={"BLADE_SKILL_DIR": "/s"})

    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        resources=SimpleNamespace(prepare_flow=prepare_flow),
    )
    import threading

    loop_thread = threading.get_ident()
    real_wire = internal_runner._flow_step_wire

    def wire(step):
        assert threading.get_ident() != loop_thread, "wire expansion ran on the event loop"
        return real_wire(step)

    monkeypatch.setattr(internal_runner, "_flow_step_wire", wire)
    plan = await internal_runner.prepare_workflow(
        internal_runner.FlowPrepare(session_id="s1", user_id="alice", skill_id="org/x", inputs={"topic": "x"}, registry_token="tok"),
        engine=engine,
    )
    assert calls == [("s1", "org/x", "main", {"topic": "x"})]
    git, gate = plan["steps"]
    assert git["shell"] == "git log ''\"${BLADE_STEP_topic}\"''" and git["refs"] == ["topic"]
    assert gate["prompt"] == "有 {{git}} 吗" and "shell" not in gate
    assert gate["then"][0] == {"id": "t", "type": "agent", "description": "写", "prompt": "写", "skill": "org/w"}
    assert gate["else"] == [] and gate["else_stop"] is True and gate["else_output"] == "无"
    assert plan["result"] == "{{gate}}" and plan["env"] == {"BLADE_SKILL_DIR": "/s"}
    with pytest.raises(internal_runner.HTTPException) as refused:
        await internal_runner.prepare_workflow(
            internal_runner.FlowPrepare(session_id="s1", user_id="alice", skill_id="org/none", registry_token="tok"), engine=engine,
        )
    assert refused.value.status_code == 422 and "未安装" in refused.value.detail

@pytest.mark.asyncio
async def test_run_spec_stays_cold_until_explicit_sandbox_preparation(tmp_path, monkeypatch) -> None:
    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    provider = SandboxServiceProvider(
        SimpleNamespace(runner_route={"grpcEndpoint": "node-a:19090", "serviceToken": "node-token"}), user_id="alice", session_id="s1",
        session_skill_root=tmp_path / "skills", workspace_root=tmp_path,
    )
    calls = []

    async def ensure():
        calls.append("ensure")
        return "sandbox-1"

    async def stage():
        calls.append("wrapper")

    monkeypatch.setattr(provider, "_ensure_container", ensure)
    monkeypatch.setattr(provider._background, "stage_wrapper_for_sandbox", stage)
    monkeypatch.setattr(internal_runner, "_owned_session", lambda *args: None)
    monkeypatch.setattr(internal_runner, "_run_spec", lambda *args: {})
    engine = SimpleNamespace(_execution_runtime=SimpleNamespace(
        runtime_for_session=lambda sid: SimpleNamespace(sandbox=SimpleNamespace(provider=provider)),
    ))
    lookup = internal_runner.PrepareLookup(session_id="s1", user_id="alice", section="spec", resume=True)
    value = await internal_runner.prepare_run(lookup, None, engine)
    assert value["spec"]["sandbox_service_spec"]["user_id"] == "alice"
    assert calls == []
    result = await internal_runner.prepare_sandbox(lookup, None, engine)
    assert result == {"container_id": "sandbox-1", "route": {"grpcEndpoint": "node-a:19090", "serviceToken": "node-token"}, "sandbox_service_spec": {"user_id": "alice", "image_tag": "", "sandbox_type": ""}}
    assert calls == ["ensure", "wrapper"]


@pytest.mark.usefixtures("offline_model_metadata")
def test_model_selection_resolves_only_new_credentials_off_event_loop(monkeypatch) -> None:
    import threading

    caller = threading.get_ident()
    visited: list[tuple[str, int]] = []

    def profile(model: str) -> LLMProfile:
        visited.append((model, threading.get_ident()))
        assert model == "new-model", "switching must never require the unavailable old provider"
        return LLMProfile(model=model, api_base="http://new-model", api_key="test-key", context_window=4096)

    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", model="old-unavailable"),
        session_manager=SimpleNamespace(get_session_config=lambda _: SimpleNamespace(enable_thinking=False)),
        resolve_model_profile=profile,
        runtime_services=SimpleNamespace(config=SimpleNamespace(default_model="old-unavailable")),
    )
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice", input=internal_runner.ChatInput(model_override="new-model"))
    monkeypatch.setattr(internal_runner, "_read_get_credential", lambda lookup, engine, profile: {"llm_api_base": "http://new-model", "llm_api_key": "test-key"})
    result = asyncio.run(internal_runner.model_config(lookup, engine=engine))
    assert result["selection"] == result["provider"]["model"] == "new-model"
    assert result["provider"]["context_window"] == 4096
    assert visited and all(thread != caller for _, thread in visited)


def test_model_selection_validates_ownership_and_does_not_request_old_provider(monkeypatch) -> None:
    saved: list[tuple[str, str]] = []
    monkeypatch.setattr(deps, "get_runner_redis", lambda: SimpleNamespace(publish=AsyncMock()))
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", model="old-unavailable"),
        update_session_model=lambda sid, model: saved.append((sid, model)),
    )
    monkeypatch.setattr(deps, "validate_model_selection", lambda model, user: model)
    lookup = internal_runner.ModelSelection(session_id="s1", user_id="alice", model="new-model")
    assert asyncio.run(internal_runner.select_model(lookup, engine=engine)) == {"model": "new-model"}
    assert saved == [("s1", "new-model")]
    with pytest.raises(HTTPException) as error:
        asyncio.run(internal_runner.select_model(lookup.model_copy(update={"user_id": "other"}), engine=engine))
    assert error.value.status_code == 404
    assert len(saved) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(("node", "generation"), [("a", 1), ("b", 1), ("a", 2)])
async def test_asset_publication_matches_pinned_file_delegate_before_writing(monkeypatch, node, generation):
    from unittest.mock import AsyncMock

    provider = SimpleNamespace(
        runner_route={"nodeId": node, "generation": generation, "grpcEndpoint": f"{node}:19090"},
        publish_assets=AsyncMock(), disconnect=AsyncMock(),
    )

    async def resolve(*args):
        return provider, True

    monkeypatch.setattr(internal_runner, "_sandbox_execution_provider", resolve)
    lookup = internal_runner.SandboxAssetsLookup(
        session_id="session", user_id="user", expected_grpc_endpoint="a:19090",
        expected_node_id="a", expected_generation=1,
    )
    if node == "a" and generation == 1:
        assert await internal_runner.publish_sandbox_assets(lookup, None, object()) == {"ok": True}
        provider.publish_assets.assert_awaited_once()
    else:
        with pytest.raises(HTTPException) as failure:
            await internal_runner.publish_sandbox_assets(lookup, None, object())
        assert failure.value.status_code == 409
        provider.publish_assets.assert_not_awaited()
    provider.disconnect.assert_awaited_once()


def _models_client(monkeypatch, *, models_config) -> TestClient:
    """Build an app exposing only the models-config internal route."""
    app = FastAPI()
    app.include_router(internal_runner.router)
    runtime_config = __import__(
        "blade_agent.server.routes.config", fromlist=["config"]
    )
    monkeypatch.setattr(runtime_config, "get_models_config", lambda *_a, **_kw: models_config)
    monkeypatch.setattr(internal_runner.deps, "get_user_model_pat", lambda _user_id: None)
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None
    return TestClient(app)


def _models_config(base_url="http://gateway.internal:31000/v1", service_id="svc"):
    runtime_config = __import__(
        "blade_agent.server.routes.config", fromlist=["config"]
    )
    return runtime_config.ModelsConfig(
        default="m",
        thinkingAvailable=False,
        models=[runtime_config.ModelOption(id="m", label="M", serviceModelId=service_id)],
        baseUrl=base_url,
        defaultServiceModel="svc",
    )


def test_models_config_route_trims_direct_service_for_anonymous(monkeypatch) -> None:
    """Go caches this payload, so the trimming must happen here for anonymous callers."""
    client = _models_client(monkeypatch, models_config=_models_config())
    response = client.post("/internal/runner/models-config", json={})
    assert response.status_code == 200
    payload = response.json()["payload"]
    assert payload["baseUrl"] == ""
    assert payload["defaultServiceModel"] == ""
    assert payload["models"][0]["serviceModelId"] == ""
    assert payload["models"][0]["id"] == "m"


def test_models_config_route_keeps_direct_service_for_identified_user(monkeypatch) -> None:
    """Recognising the user is enough; a missing PAT must not hide the address."""
    client = _models_client(monkeypatch, models_config=_models_config())
    response = client.post(
        "/internal/runner/models-config",
        json={"user_id": "u1", "header": {"X-User-ID": "u1"}},
    )
    assert response.status_code == 200
    payload = response.json()["payload"]
    assert payload["baseUrl"] == "http://gateway.internal:31000/v1"
    assert payload["models"][0]["serviceModelId"] == "svc"


def test_models_config_route_uses_model_pat_instead_of_login_credential(monkeypatch) -> None:
    client = _models_client(monkeypatch, models_config=_models_config())
    runtime_config = __import__(
        "blade_agent.server.routes.config", fromlist=["config"]
    )
    seen = {}

    def get_models_config(*, user_auth):
        seen["user_auth"] = user_auth
        return _models_config()

    monkeypatch.setattr(runtime_config, "get_models_config", get_models_config)
    monkeypatch.setattr(
        internal_runner.deps, "get_user_model_pat", lambda user_id: f"model-pat:{user_id}"
    )

    response = client.post(
        "/internal/runner/models-config",
        json={
            "user_id": "u1",
            "token": "browser-login-credential",
            "header": {"X-User-ID": "u1"},
        },
    )

    assert response.status_code == 200
    assert seen["user_auth"] == ("model-pat:u1", {"X-User-ID": "u1"})


def test_models_config_route_rejects_unknown_fields(monkeypatch) -> None:
    client = _models_client(monkeypatch, models_config=_models_config())
    response = client.post(
        "/internal/runner/models-config", json={"user_id": "u1", "extra": 1}
    )
    assert response.status_code == 422


def test_admin_model_config_is_reachable_under_the_internal_prefix(monkeypatch) -> None:
    """Go owns the public admin route; Python keeps the handlers for Go behind
    a service-authenticated internal prefix."""
    from blade_agent.server.routes import admin_model_config

    app = FastAPI()
    app.include_router(
        admin_model_config.router,
        prefix="/internal/runner/admin-model-config",
        dependencies=[Depends(lambda: None)],
    )
    paths = {route.path for route in app.routes if hasattr(route, "path")}
    base = "/internal/runner/admin-model-config/api/admin/model-config"
    assert base in paths
    assert base + "/providers" in paths


@pytest.mark.asyncio
async def test_prepare_capacity_failure_keeps_explicit_retryable_code(monkeypatch):
    import httpx
    from blade_agent.host.sandbox.cluster_route import SandboxCapacityUnavailable

    monkeypatch.setattr(internal_runner, "_owned_session", lambda *_: None)
    import threading
    event_loop_thread = threading.get_ident()
    response = httpx.Response(503, request=httpx.Request("POST", "http://private/resolve"))

    def unavailable(*_, **_kwargs):
        assert threading.get_ident() != event_loop_thread
        raise SandboxCapacityUnavailable("private capacity detail", request=response.request, response=response)

    monkeypatch.setattr(internal_runner, "_run_spec_and_prompt", unavailable)
    monkeypatch.setattr(internal_runner, "_resolve_run_input", lambda *_: None)
    lookup = internal_runner.PrepareLookup(session_id="s1", user_id="alice", section="context", resume=True)
    with pytest.raises(HTTPException) as caught:
        await internal_runner.prepare_run(lookup, None, SimpleNamespace())
    assert caught.value.status_code == 503
    assert caught.value.detail == {"code": "sandbox_capacity_unavailable"}


@pytest.mark.asyncio
async def test_imported_history_context_comes_from_the_persisted_receipt(tmp_path) -> None:
    from blade_agent.host.prompting.bootstrap import build_prompt_registry
    from blade_agent.host.prompting.types import Absent, ContextLoadContext
    from blade_agent.host.sessions.prepare_history import PrepareHistoryStore

    history_path = tmp_path / "session.jsonl"
    ordinary_truncate = '{"kind":"truncate","log_seq":2}\n'
    imported_receipt = '{"kind":"truncate","log_seq":3,"import_boundary":true}\n'
    contribution = next(
        item for item in build_prompt_registry().contexts() if item.name == "imported-history"
    )
    assert contribution.load is not None
    for records, imported in [(ordinary_truncate, False), (ordinary_truncate + imported_receipt, True)]:
        history_path.write_text(records)
        history = PrepareHistoryStore(tmp_path, history_dir=tmp_path)
        assert history.load()
        context = ContextLoadContext(
            snapshot=None, session_id="copy", user_id="u", loop_name="root",
            start_reason="new-turn", imported_history=history.has_import_boundary(),
        )
        result = await contribution.load(context)
        if imported:
            assert isinstance(result, Present)
            assert result.value.source.form == "diff"
            assert "blade app deploy status" in result.value.content
        else:
            assert isinstance(result, Absent)


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["read", "context", "validate"])
async def test_prepare_history_conflict_returns_explicit_code(monkeypatch, stage):
    from blade_agent.host.sessions.prepare_history import HistoryChangedDuringPreparationError

    def changed(*_args, **_kwargs):
        raise HistoryChangedDuringPreparationError("history changed during preparation")

    async def load_context(*_args, **_kwargs):
        if stage == "context":
            changed()
        return {}

    store = SimpleNamespace(validate=changed if stage == "validate" else lambda: None)
    manager = SimpleNamespace(prepare_history_store=changed if stage == "read" else lambda _: store)
    monkeypatch.setattr(internal_runner, "_owned_session", lambda *_: None)
    monkeypatch.setattr(internal_runner, "_resolve_run_input", lambda *_: None)
    monkeypatch.setattr(internal_runner, "_run_spec_and_prompt", lambda *_args, **_kwargs: ({}, None))
    monkeypatch.setattr(internal_runner, "load_context_atoms", load_context)
    lookup = internal_runner.PrepareLookup(session_id="s1", user_id="alice", section="context", resume=True)

    with pytest.raises(HTTPException) as caught:
        await internal_runner.prepare_run(lookup, None, SimpleNamespace(session_manager=manager))
    assert caught.value.status_code == 409
    assert caught.value.detail == {
        "code": "history_changed_during_preparation",
        "message": "history changed during preparation",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(("retryable", "status"), [(False, 422), (True, 503)])
async def test_prepare_required_context_failure_has_stable_detail(monkeypatch, retryable, status):
    from blade_agent.host.prompting.assembler import RequiredContextLoadError

    async def load_context(*_args, **_kwargs):
        raise RequiredContextLoadError(
            "skill-references", retryable, "context-load-failed", "无法读取引用的技能。"
        )

    monkeypatch.setattr(internal_runner, "_owned_session", lambda *_: None)
    monkeypatch.setattr(internal_runner, "_resolve_run_input", lambda *_: None)
    monkeypatch.setattr(internal_runner, "_run_spec_and_prompt", lambda *_args, **_kwargs: ({}, None))
    monkeypatch.setattr(internal_runner, "load_context_atoms", load_context)
    lookup = internal_runner.PrepareLookup(
        session_id="s1", user_id="alice", section="context", resume=True,
    )
    with pytest.raises(HTTPException) as caught:
        await internal_runner.prepare_run(lookup, None, SimpleNamespace())
    assert caught.value.status_code == status
    assert caught.value.detail == {
        "source": "skill-references", "code": "context-load-failed",
        "user_message": "无法读取引用的技能。",
    }
