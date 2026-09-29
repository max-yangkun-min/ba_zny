"""Runner queries reject cross-session reads and never freeze model secrets."""

from __future__ import annotations

from pathlib import Path
import json
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from blade_agent.host.llm.config import LLMProfile
from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.prompting.types import AssembledContext, ContextServices, ContextSource, ContextValue, Present
from blade_agent.server import deps, service_auth
from blade_agent.server.routes import internal_runner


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
        history_store=lambda _: object(),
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
