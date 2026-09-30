"""Runner queries reject cross-session reads and never freeze model secrets."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import json
import time
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi import FastAPI
from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.sessions import SessionIndex, SessionManager
from blade_agent.host.tool_host.workspace import WorkspaceToolProvider
from blade_agent.host.resources.workflow import WorkflowInfo, WorkflowRuns
from blade_agent.host.resources.runtime import ResourceRuntime
from blade_agent.host.resources import runtime as runtime_module
from blade_agent.core.runtime.types import ToolResult, ToolSpec
from blade_agent.host.prompting.builtin.runtime import available_web_tools, build_web_capabilities
from blade_agent.host.prompting.types import AssembledContext, ContextServices, ContextSource, ContextValue, Present
from blade_agent.server import deps, service_auth
from blade_agent.server.routes import internal_runner
from blade_agent.server.routes import resources as resources_route


def test_get_run_spec_excludes_credentials(monkeypatch) -> None:
    registry = SimpleNamespace(
        list_tools=lambda: [], to_llm_schema=lambda: [], resolve_from_llm=lambda _: None,
    )
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kw: registry)
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    monkeypatch.setattr(deps, "_runtime_env_store", SimpleNamespace(get=lambda _: {"API_KEY": "runtime-secret"}))
    orchestrator = SimpleNamespace(
        _tool_registry=object(), _builtin_skills_resolver=None, _builtin_skills=[],
        _llm=SimpleNamespace(default_model="model"),
        _workspace_context=lambda _: SimpleNamespace(
            host_path=Path("/workspace"), tool_cwd="/root/workspace",
            runtime_home="/root", path_namespace="sandbox",
        ),
        _resolve_max_turns=lambda _: 300,
        _build_prompt=lambda **_kw: SimpleNamespace(system_prompt="prompt"),
    )
    manager = SimpleNamespace(
        mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=object(), model_override=None)),
        get_mode=lambda _: "executing",
        get_session_config=lambda _: SimpleNamespace(model="model", enable_thinking=None),
        history_store=lambda _: SimpleNamespace(active_branch="tip"),
        bg_logs_dir=lambda _: Path("/workspace/bg_logs"),
        runtime_state_display_path=lambda _: Path("/root/.blade/runtime/s1"),
    )
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", disable_tools=(), biz_role_id=None, compaction_ratio=None),
        get_messages=lambda _: [{"kind": "message", "message": {"role": "user", "content": "hello"}}],
        session_manager=manager, chat_orchestrator=orchestrator,
        get_session_solution=lambda _: None,
        resolve_model_profile=lambda _: LLMProfile(model="model", api_base="http://llm", api_key="secret", thinking_request_format="qwen_enable_thinking"),
    )
    spec = internal_runner._run_spec(engine, internal_runner.RunLookup(session_id="s1", user_id="alice"))
    assert spec["provider"]["model"] == "model"
    assert "secret" not in str(spec)
    assert "runtime_env" not in spec
    assert "http://llm" not in str(spec)
    assert spec["message"] == "hello"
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
    assert overridden["provider"]["enable_thinking"] is False
    assert overridden["provider"]["thinking_params"] == {"enable_thinking": False}


@pytest.mark.asyncio
async def test_workflow_snapshot_ignores_symlinks_and_keeps_inputs(monkeypatch, tmp_path) -> None:
    workflow = tmp_path / "workflows" / "demo"
    workflow.mkdir(parents=True)
    (workflow / "main.py").write_text("print('ok')", encoding="utf-8")
    secret = tmp_path / "secret"
    secret.write_text("do not copy", encoding="utf-8")
    (workflow / "linked-secret").symlink_to(secret)
    old = time.time() - 25 * 60 * 60
    os.utime(workflow, (old, old))
    info = WorkflowInfo("demo", "demo", "", "workflow", workflow)
    monkeypatch.setattr(internal_runner, "discover_workflows", lambda _store: [info])
    monkeypatch.setattr(internal_runner, "read_flow_inputs", lambda _path: [
        {"name": "topic", "required": True}, {"name": "optional", "description": "extra"},
    ])
    resources = SimpleNamespace(
        _is_daemon_session=lambda _: False,
        store_for=lambda _: SimpleNamespace(root=tmp_path),
        sync=SimpleNamespace(state=lambda _: SimpleNamespace(store_lock=asyncio.Lock())),
        _display_path=lambda _: Path("/var/blade/runtime/s1"),
        _env_for=lambda _: {"PYTHONPATH": "/existing"},
        runs=WorkflowRuns(),
    )
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"), resources=resources)
    prepared = await internal_runner.prepare_workflow(
        internal_runner.WorkflowPrepare(session_id="s1", user_id="alice", name="demo", inputs={"topic": 42}),
        engine=engine,
    )
    snapshot = tmp_path / "workflows" / f".run-{prepared['run_id']}"
    assert snapshot.stat().st_ctime > time.time() - 60
    assert (snapshot / "main.py").read_text(encoding="utf-8") == "print('ok')"
    assert (snapshot / "blade_workflow.py").exists()
    assert not (snapshot / "linked-secret").exists()
    assert prepared["env"]["BLADE_WORKFLOW_INPUTS"] == '{"topic": "42"}'
    assert prepared["env"]["PYTHONPATH"].endswith(":/existing")
    assert prepared["unprovided"] == ["optional(extra)"]
    second = await internal_runner.prepare_workflow(
        internal_runner.WorkflowPrepare(session_id="s1", user_id="alice", name="demo", inputs={"topic": 43}),
        engine=engine,
    )
    second_snapshot = tmp_path / "workflows" / f".run-{second['run_id']}"
    # A different uvicorn worker has an empty in-memory registry.
    assert resources.runs.for_session("s1") == []
    await ResourceRuntime.reap_orphan_snapshots(resources, "s1")
    assert snapshot.exists() and second_snapshot.exists()
    await internal_runner.finish_workflow(
        internal_runner.WorkflowFinish(session_id="s1", user_id="alice", run_id=prepared["run_id"]),
        engine=engine,
    )
    assert not snapshot.exists()
    await internal_runner.finish_workflow(
        internal_runner.WorkflowFinish(session_id="s1", user_id="alice", run_id=second["run_id"]), engine=engine,
    )
    assert not second_snapshot.exists()
    stale = tmp_path / "workflows" / ".run-go-ffffffffffffffffffffffffffffffff"
    stale.mkdir()
    monkeypatch.setattr(runtime_module, "time", SimpleNamespace(time=lambda: time.time() + 25 * 60 * 60))
    await ResourceRuntime.reap_orphan_snapshots(resources, "s1")
    assert not stale.exists()


@pytest.mark.asyncio
async def test_go_workflow_agent_callback_uses_session_command(monkeypatch, tmp_path) -> None:
    import redis.asyncio as redis

    sent: list[tuple[str, dict]] = []

    class FakeRedis:
        async def eval(self, _script, _count, key, payload):
            sent.append((key, json.loads(payload)))

        async def blpop(self, key, *, timeout):
            assert timeout == 3600
            return key, json.dumps({"output": "child done", "is_error": False})

        async def aclose(self):
            pass

    monkeypatch.setenv("BLADE_RUNNER_REDIS_URL", "redis://localhost/0")
    monkeypatch.setattr(redis, "from_url", lambda *_args, **_kwargs: FakeRedis())
    snapshot = tmp_path / "workflows" / ".run-go-0123456789abcdef0123456789abcdef"
    snapshot.mkdir(parents=True)
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        resources=SimpleNamespace(store_for=lambda _: SimpleNamespace(root=tmp_path)),
    )
    monkeypatch.setattr(resources_route, "get_engine", lambda: engine)
    result = await resources_route.run_workflow_agent(
        "s1", resources_route.AgentRunRequest(prompt="do work", description="step"),
        auth=SimpleNamespace(user_id="alice"),
        x_blade_workflow_run_id="go-0123456789abcdef0123456789abcdef",
    )
    assert result == {"output": "child done"}
    assert sent[0][0] == "sess:{s1}:cmd"
    assert sent[0][1]["kind"] == "workflow_agent"
    assert sent[0][1]["payload"]["workflow_run_id"].startswith("go-")


@pytest.mark.asyncio
async def test_go_workflow_agent_callback_rejects_missing_snapshot_before_queue(monkeypatch, tmp_path) -> None:
    import redis.asyncio as redis

    monkeypatch.setenv("BLADE_RUNNER_REDIS_URL", "redis://localhost/0")
    monkeypatch.setattr(redis, "from_url", lambda *_args, **_kwargs: pytest.fail("unexpected Redis connection"))
    (tmp_path / "s2" / "workflows" / ".run-go-0123456789abcdef0123456789abcdef").mkdir(parents=True)
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice"),
        resources=SimpleNamespace(store_for=lambda sid: SimpleNamespace(root=tmp_path / sid)),
    )
    monkeypatch.setattr(resources_route, "get_engine", lambda: engine)
    body = resources_route.AgentRunRequest(prompt="do work")
    for run_id in ("go-invalid", "go-0123456789abcdef0123456789abcdef"):
        with pytest.raises(HTTPException) as error:
            await resources_route.run_workflow_agent(
                "s1", body, auth=SimpleNamespace(user_id="alice"), x_blade_workflow_run_id=run_id,
            )
        assert error.value.status_code == 422


@pytest.mark.asyncio
async def test_unconfigured_runner_redis_leaves_existing_workflow_path_alone(monkeypatch, tmp_path) -> None:
    monkeypatch.delenv("BLADE_RUNNER_REDIS_URL", raising=False)
    import redis.asyncio as redis
    monkeypatch.setattr(redis, "from_url", lambda *_args, **_kwargs: pytest.fail("unexpected Redis connection"))
    (tmp_path / "workflows" / ".run-go-0123456789abcdef0123456789abcdef").mkdir(parents=True)
    resources = SimpleNamespace(
        run_workflow_agent=lambda *_args, **_kwargs: asyncio.sleep(0, result=ToolResult(output="legacy result")),
        store_for=lambda _: SimpleNamespace(root=tmp_path),
    )
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"), resources=resources)
    monkeypatch.setattr(resources_route, "get_engine", lambda: engine)
    body = resources_route.AgentRunRequest(prompt="do work", description="step")
    result = await resources_route.run_workflow_agent(
        "s1", body, auth=SimpleNamespace(user_id="alice"), x_blade_workflow_run_id="legacy-run",
    )
    assert result == {"output": "legacy result"}
    with pytest.raises(HTTPException) as error:
        await resources_route.run_workflow_agent(
            "s1", body, auth=SimpleNamespace(user_id="alice"),
            x_blade_workflow_run_id="go-0123456789abcdef0123456789abcdef",
        )
    assert error.value.status_code == 503


def test_runner_routes_require_service_key_and_owned_session(tmp_path) -> None:
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="alice"))
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    client = TestClient(app)
    body = {"session_id": "s1", "user_id": "bob"}
    assert client.post("/internal/runner/run-spec", json=body).status_code == 401
    key = service_auth._load_or_create_key().hex()
    result = client.post("/internal/runner/run-spec", json=body, headers={"Authorization": f"Bearer {key}"})
    assert result.status_code == 404


@pytest.mark.asyncio
async def test_context_atoms_return_loader_result_without_projecting(monkeypatch, tmp_path) -> None:
    snapshot = SimpleNamespace(workspace=SimpleNamespace(host_path=tmp_path), shared={})
    prompt = SimpleNamespace(assemble_context=snapshot)
    monkeypatch.setattr(internal_runner, "_run_spec_and_prompt", lambda *_args: (
        {"message": "hello", "branch_tip": None, "client_request_id": None, "start_reason": "user"}, prompt,
    ))
    monkeypatch.setattr(internal_runner, "ContextBuilder", lambda _: object())
    monkeypatch.setattr(internal_runner.ContextProjector, "prior_state", lambda self, **_kw: SimpleNamespace(values={}))
    async def registry_pat(_user_id):
        return None
    monkeypatch.setattr(deps, "get_registry_pat_for_user_async", registry_pat)
    value = ContextValue(
        content="profile text", source=ContextSource(kind="profile", form="snapshot", key="alice"), display={},
    )
    async def assemble(_prompt, _load):
        return SimpleNamespace(contexts=(AssembledContext(name="user-profile", order=10, result=Present(value)),))
    orchestrator = SimpleNamespace(
        _build_context_services=lambda **_kw: ContextServices(),
        _complete_prompt_assembly=assemble,
    )
    manager = SimpleNamespace(
        history_store=lambda _: SimpleNamespace(active_branch=None),
        read_chat_runtime=lambda *_args: ([], False, None),
    )
    engine = SimpleNamespace(
        chat_orchestrator=orchestrator, session_manager=manager,
        get_session=lambda _: SimpleNamespace(user_id="alice", memory_enabled=False, biz_role_id=None),
        get_session_solution=lambda _: None,
    )
    result = await internal_runner.load_context_atoms(
        internal_runner.RunLookup(session_id="s1", user_id="alice"), None, engine,
    )
    assert result["atoms"] == [{
        "name": "user-profile", "order": 10, "status": "present",
        "value": {"content": "profile text", "source": {"kind": "profile", "form": "snapshot", "key": "alice", "version": 1, "data": {}}, "display": {}},
        "error_code": None, "update_format": "snapshot", "injection_policy": "refresh", "retained_value": None,
    }]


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
    monkeypatch.setattr(internal_runner.ContextProjector, "prior_state", lambda self, **_kw: SimpleNamespace(values={}))
    monkeypatch.setattr(internal_runner.ContextProjector, "project", lambda self, **_kw: SimpleNamespace(
        projected=[SimpleNamespace(message={"role": "system", "content": "child memory"})],
        history_entries=[{"kind": "context", "message": {"role": "system", "content": "child memory"}}],
    ))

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
        assert load.services.memory_recall is None
        assert load.services.user_profile is not None
        assert load.services.sandbox_agents_md is not None
        assert load.services.plugin_mcp_capabilities is not None
        return SimpleNamespace(system_prompt=prompt.system_prompt, contexts=())

    services = ContextServices(
        user_profile=lambda _ctx: None,
        sandbox_agents_md=lambda _ctx: None,
        plugin_mcp_capabilities=lambda _ctx: None,
    )
    orchestrator = SimpleNamespace(
        _tool_registry=object(), _skill_registry=SimpleNamespace(get_session_skills=lambda _: [skill]),
        _builtin_skills_resolver=None, _builtin_skills=[], _memory_store=None,
        _workspace_context=lambda _: SimpleNamespace(host_path=tmp_path),
        _build_prompt=build_prompt, _build_context_services=lambda **_kw: services,
        _complete_prompt_assembly=assemble,
    )
    manager = SimpleNamespace(
        mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=None)),
        get_mode=lambda _: "executing", sandbox_skill_root=lambda _: tmp_path,
        history_store=lambda _: SimpleNamespace(active_branch=None),
        read_chat_runtime=lambda *_args: ([], False, None),
    )
    engine = SimpleNamespace(
        session_manager=manager, chat_orchestrator=orchestrator,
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
    assert "联网检索：可用。" in build_web_capabilities(available_web_tools(seen["tools"]))
    assert result["context_messages"] == [{"role": "system", "content": "child memory"}]
    assert len(result["context_records"]) == 1
    with pytest.raises(HTTPException, match="not available"):
        await internal_runner.get_child_spec(request.model_copy(update={"skill_id": "missing"}), None, engine)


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
            update_workspace_path=lambda _sid, path: updated.append(path),
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=object())),
            get_mode=lambda _: "executing",
        ),
        chat_orchestrator=SimpleNamespace(
            _workspace_context=lambda _: SimpleNamespace(tool_cwd="/workspace", host_path=Path("/workspace"), runtime_home="/root", path_namespace="sandbox"),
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
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=object())),
            get_mode=lambda _: "executing",
        ),
        chat_orchestrator=SimpleNamespace(
            _workspace_context=lambda _: SimpleNamespace(
                tool_cwd=str(workspace), host_path=workspace, runtime_home=str(tmp_path), path_namespace="sandbox",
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
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace(tool_filter=object())),
            get_mode=lambda _: "executing",
        ),
        chat_orchestrator=SimpleNamespace(_tool_registry=SimpleNamespace(call_tool=must_not_execute)),
    )
    value = await internal_runner.call_platform_tool(
        internal_runner.PlatformToolCall(session_id="s1", user_id="alice", name="builtin:WebSearch"), None, engine,
    )
    assert value["result"]["is_error"] is True
    assert json.loads(value["result"]["output"])["error"].startswith("Tool 'builtin:WebSearch' is not registered")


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
    })
    assert response.status_code == 200
    assert response.json()["content"] == "pdf text"
    assert seen == [(b"%PDF-sample", "1")]


@pytest.mark.asyncio
async def test_system_sections_only_rebuilds_prompt(monkeypatch) -> None:
    def forbidden(*_args, **_kwargs):
        raise AssertionError("history or tool registry rebuilt on every step")
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", forbidden)
    seen = []
    def build_prompt(**kwargs):
        seen.append(kwargs)
        return SimpleNamespace(system_prompt="new prompt")
    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="alice", biz_role_id=None),
        get_messages=forbidden,
        get_session_solution=lambda _: None,
        session_manager=SimpleNamespace(
            mode_manager=SimpleNamespace(get_spec=lambda _: SimpleNamespace()),
            get_mode=lambda _: "executing",
        ),
        chat_orchestrator=SimpleNamespace(
            _build_prompt=build_prompt,
            _workspace_context=lambda _: SimpleNamespace(host_path=Path("/workspace")),
            _builtin_skills_resolver=None, _builtin_skills=[],
        ),
    )
    result = await internal_runner.render_system_sections(
        internal_runner.SystemSectionsRequest(
            session_id="s1", user_id="alice", message="hello",
            tool_specs=[{"name": "builtin:Bash", "display_name": "Bash", "description": "run", "parameters": {}}],
        ), None, engine,
    )
    assert result == {"system_prompt": "new prompt"}
    assert [tool.name for tool in seen[0]["tools"]] == ["builtin:Bash"]
