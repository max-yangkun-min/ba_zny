from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CreateWithSolutionPackage,
    HubSolutionRef,
    SessionSolutionIdentity,
    SolutionInitFailed,
    SolutionNotFound,
    solution_ref_manifest_id,
)
from blade_agent.host.solutions.remote_sync import (
    RemoteSolutionError,
    RemoteSolutionManifestError,
)
from blade_agent.server import deps
from blade_agent.server import deps_license
from blade_agent.server.routes import sessions


class _FakeSolutionRegistry:
    def __init__(self, events: list[tuple[str, str]]) -> None:
        self.events = events

    def get(self, solution_id: str):
        self.events.append(("get", solution_id))
        if solution_id in {"general_chat", "remote-demo"}:
            return SimpleNamespace(
                id=solution_id,
                roles=(SimpleNamespace(id="default"),),
            )
        raise SolutionNotFound(f"solution {solution_id!r} not found")

    def list_all(self):
        return []


def test_builtin_package_input_must_use_builtin_ref_resolution() -> None:
    builtin_ref = BuiltinSolutionRef(name="general_chat")
    with pytest.raises(ValueError, match="从镜像读取"):
        CreateWithSolutionPackage(
            solution=SimpleNamespace(id="general_chat", ref=builtin_ref),
            solution_identity=SessionSolutionIdentity.from_source_ref(builtin_ref),
        )


class _FakeEngine:
    def __init__(self) -> None:
        if not hasattr(self, "_workspace"):
            self._workspace = Path("workspace")
        self.resources = SimpleNamespace(plugin_catalog=None)
        self.initiators: dict[str, str] = {}
        self.session_manager = SimpleNamespace(index=SimpleNamespace(
            record_initiator=lambda sid, source: self.initiators.setdefault(sid, source),
        ))
        self.calls: list[dict[str, object]] = []
        self.create_kwargs: list[dict[str, object]] = []
        self.solution_events: list[tuple[str, str]] = []
        self.solution_registry = _FakeSolutionRegistry(self.solution_events)

    async def ensure_user_home_async(self, _user_id: str) -> Path:
        return Path("workspace/users/user-1")

    def solution_for_new_session(self, solution_ref, *, viewer_token=None):
        solution_id = solution_ref.name
        self.solution_events.append(("refresh", solution_ref_manifest_id(solution_ref)))
        solution = self.solution_registry.get(solution_id)
        solution.ref = solution_ref
        solution.id = solution_ref_manifest_id(solution_ref)
        return solution, isinstance(solution_ref, BuiltinSolutionRef)

    def staged_solution_registry_id(self, solution) -> str | None:
        return "blade/remote-demo" if solution.id == "remote-demo" else None

    def create_session(
        self,
        intent,
        *,
        user_id=None,
        model=None,
        solution_ref=None,
        solution_id=None,
        memory_enabled=None,
        **kwargs,
    ):
        self.create_kwargs.append(dict(kwargs))
        self.calls.append(
            {
                "intent": intent,
                "user_id": user_id,
                "model": model,
                "solution_ref": solution_ref,
                "memory_enabled": memory_enabled,
            }
        )
        if solution_id == "missing":
            raise SolutionNotFound("solution 'missing' not found")
        created_session_id = str(kwargs.get("session_id") or "session-1")
        pre_workspace_hook = kwargs.get("pre_workspace_hook")
        if pre_workspace_hook is not None:
            pre_workspace_hook(created_session_id, Path("workspace/session-1"))
        pre_init_hook = kwargs.get("pre_init_hook")
        if pre_init_hook is not None:
            pre_init_hook(created_session_id, Path("workspace/session-1"))
        return created_session_id


class _FakeSandboxPortPool:
    def __init__(self) -> None:
        self.ensured_user_ids: list[str] = []

    def ensure_user_block(self, user_id: str) -> None:
        self.ensured_user_ids.append(user_id)


class _FakeUserDB:
    def __init__(self) -> None:
        self.whitelist_calls: list[tuple[str, str]] = []

    def get_preference(self, user_id: str, key: str) -> str | None:
        del user_id, key
        return None

    def get_biz_role_whitelist(self, user_id: str, solution_id: str) -> None:
        self.whitelist_calls.append((user_id, solution_id))
        return None


def _client(
    engine: _FakeEngine,
    monkeypatch,
    *,
    port_pool: _FakeSandboxPortPool | None = None,
    user_db: _FakeUserDB | None = None,
) -> TestClient:
    from blade_agent.host.resources import default_plugins

    monkeypatch.setattr(default_plugins, "read_default_plugins", lambda *_: [])
    app = FastAPI()
    app.include_router(sessions.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "user-1"
    app.dependency_overrides[deps.get_current_auth] = lambda: SimpleNamespace(
        user_id="user-1", token="user-token"
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions,
        "get_sandbox_port_pool",
        lambda: port_pool or _FakeSandboxPortPool(),
    )
    monkeypatch.setattr(sessions, "get_user_db", lambda: user_db or _FakeUserDB())
    monkeypatch.setattr(
        sessions, "validate_model_selection", lambda model, user_id=None: model.strip()
    )
    return TestClient(app)


def test_create_session_delegates_unspecified_top_level_to_engine(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo"})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}
    assert engine.calls == [
        {
            "intent": "demo",
            "user_id": "user-1",
            "model": None,
            "solution_ref": None,
            "memory_enabled": True,
        }
    ]


def test_create_session_does_not_reserve_user_port_block(monkeypatch) -> None:
    engine = _FakeEngine()
    port_pool = _FakeSandboxPortPool()

    with _client(engine, monkeypatch, port_pool=port_pool) as client:
        response = client.post("/api/sessions", json={"intent": "demo"})

    assert response.status_code == 200
    assert port_pool.ensured_user_ids == []


def test_create_session_checks_parent_off_loop(monkeypatch) -> None:
    engine = _FakeEngine()
    index = engine.session_manager.index
    recorded = {}

    def get_parent(session_id):
        assert session_id == "parent"
        with pytest.raises(RuntimeError, match="no running event loop"):
            asyncio.get_running_loop()
        return SimpleNamespace(user_id="user-1")

    index.get = get_parent
    index.get_extra_info = lambda _: None
    index.upsert_extra_info = recorded.__setitem__
    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo", "parent_session_id": "parent"})

    assert response.status_code == 200
    assert recorded["session-1"]["parent_session_id"] == "parent"
    assert recorded["session-1"]["session_depth"] == 1


def test_create_session_passes_model(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions", json={"intent": "demo", "model": "qwen3"}
        )

    assert response.status_code == 200
    assert engine.calls[0]["model"] == "qwen3"


def test_create_session_does_not_call_license_gate(monkeypatch) -> None:
    class FailingLicenseClient:
        def require_valid_license(self) -> None:
            raise AssertionError("session creation must not call license validation")

    engine = _FakeEngine()
    monkeypatch.setattr(
        deps_license, "get_license_client", lambda: FailingLicenseClient()
    )

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo"})

    assert response.status_code == 200
    assert response.json() == {"session_id": "session-1"}


def test_create_session_does_not_apply_legacy_model_allowlist(monkeypatch) -> None:
    engine = _FakeEngine()
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "deepseek,kimi")

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions", json={"intent": "demo", "model": "claude-opus"}
        )

    assert response.status_code == 200
    assert engine.calls[0]["model"] == "claude-opus"


def test_create_session_rejects_model_outside_effective_catalog(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        monkeypatch.setattr(
            sessions,
            "validate_model_selection",
            lambda _model, _user_id=None: (_ for _ in ()).throw(
                ValueError("模型当前不可用")
            ),
        )
        response = client.post(
            "/api/sessions", json={"intent": "demo", "model": "unknown"}
        )

    assert response.status_code == 422
    assert engine.calls == []


def test_create_session_rejects_solution_and_template(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={"solution_id": "default", "template_id": "vibe_coding"},
        )

    assert response.status_code == 422
    assert engine.calls == []


def test_create_session_refreshes_remote_solution_before_reading_roles(
    monkeypatch,
) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        first = client.post("/api/sessions", json={"solution_id": "blade/remote-demo"})
        second = client.post("/api/sessions", json={"solution_id": "blade/remote-demo"})

    assert first.status_code == 200
    assert second.status_code == 200
    assert engine.solution_events == [
        ("refresh", "blade/remote-demo"),
        ("get", "remote-demo"),
        ("refresh", "blade/remote-demo"),
        ("get", "remote-demo"),
    ]
    assert [call["solution_ref"] for call in engine.calls] == [None, None]
    assert all(
        isinstance(kwargs["solution_input"], CreateWithSolutionPackage)
        and kwargs["solution_input"].solution.id == "blade/remote-demo"
        for kwargs in engine.create_kwargs
    )


def test_create_session_accepts_structured_hub_ref(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={
                "solution_ref": {
                    "source": "hub",
                    "org": "blade",
                    "name": "remote-demo",
                }
            },
        )

    assert response.status_code == 200
    assert engine.solution_events[:2] == [
        ("refresh", "blade/remote-demo"),
        ("get", "remote-demo"),
    ]
    solution_input = engine.create_kwargs[0]["solution_input"]
    assert isinstance(solution_input, CreateWithSolutionPackage)
    assert solution_input.solution_identity.source_ref == HubSolutionRef(
        org="blade", name="remote-demo"
    )


def test_create_session_passes_user_hub_token_for_imports(monkeypatch) -> None:
    engine = _FakeEngine()
    resolve = engine.solution_for_new_session

    def with_imported_skill(ref, **kwargs):
        solution, builtin = resolve(ref, **kwargs)
        solution.imported_skills = ("org/ppt",)
        return solution, builtin

    async def user_token(_auth):
        return "user-hub-token"

    monkeypatch.setattr(engine, "solution_for_new_session", with_imported_skill)
    monkeypatch.setattr(sessions, "_registry_token", user_token)

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={"solution_ref": {"source": "hub", "org": "blade", "name": "remote-demo"}},
        )

    assert response.status_code == 200
    assert engine.create_kwargs[0]["registry_token"] == "user-hub-token"


def test_create_session_reuses_viewer_token_for_imports(monkeypatch) -> None:
    engine = _FakeEngine()
    resolve = engine.solution_for_new_session

    def with_imported_skill(ref, **kwargs):
        solution, builtin = resolve(ref, **kwargs)
        solution.imported_skills = ("org/ppt",)
        return solution, builtin

    calls: list[object] = []

    async def counting_token(auth):
        calls.append(auth)
        return "user-hub-token"

    monkeypatch.setattr(engine, "solution_for_new_session", with_imported_skill)
    monkeypatch.setattr(sessions, "_registry_token", counting_token)

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={"solution_ref": {"source": "hub", "org": "blade", "name": "remote-demo"}},
        )

    assert response.status_code == 200
    assert len(calls) == 1
    assert engine.create_kwargs[0]["registry_token"] == "user-hub-token"


def test_create_session_skips_token_when_only_other_role_imports(monkeypatch) -> None:
    engine = _FakeEngine()
    resolve = engine.solution_for_new_session

    def with_other_role_import(ref, **kwargs):
        solution, builtin = resolve(ref, **kwargs)
        solution.roles = (
            SimpleNamespace(id="default", imported_skills=()),
            SimpleNamespace(id="other", imported_skills=("org/ppt",)),
        )
        return solution, builtin

    token_calls: list[object] = []

    async def viewer_token_only(auth):
        token_calls.append(auth)
        return "user-hub-token"

    monkeypatch.setattr(engine, "solution_for_new_session", with_other_role_import)
    monkeypatch.setattr(sessions, "_registry_token", viewer_token_only)

    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions",
            json={
                "solution_ref": {
                    "source": "hub",
                    "org": "blade",
                    "name": "remote-demo",
                },
                "biz_role_id": "default",
            },
        )

    assert response.status_code == 200
    assert len(token_calls) == 1
    assert "registry_token" not in engine.create_kwargs[0]


def test_create_session_uses_hub_coordinate_for_biz_role_whitelist(monkeypatch) -> None:
    engine = _FakeEngine()
    user_db = _FakeUserDB()

    with _client(engine, monkeypatch, user_db=user_db) as client:
        response = client.post(
            "/api/sessions", json={"solution_id": "blade/remote-demo"}
        )

    assert response.status_code == 200
    assert user_db.whitelist_calls == [("user-1", "blade/remote-demo")]


def test_create_session_reports_invalid_remote_update_as_content_error(
    monkeypatch,
) -> None:
    engine = _FakeEngine()

    def _raise(_solution_id: str, **_kwargs) -> str:
        raise RemoteSolutionManifestError(
            "下载包缺 solution.yaml",
            registry_id="blade/remote-demo",
            field="solution.yaml",
        )

    engine.solution_for_new_session = _raise
    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions", json={"solution_id": "blade/remote-demo"}
        )

    assert response.status_code == 422
    assert "请联系方案作者更新后重新发布" in response.json()["detail"]
    assert engine.calls == []


def test_create_session_reports_solution_init_failure_as_content_error(
    monkeypatch,
) -> None:
    engine = _FakeEngine()

    def _raise(*_args, **_kwargs):
        raise SolutionInitFailed(
            exit_code=1,
            stdout_tail="install: cannot stat '/solution/bin/tool'",
            stderr_tail="",
        )

    engine.create_session = _raise
    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions", json={"solution_id": "blade/remote-demo"}
        )

    assert response.status_code == 422
    assert "请联系方案作者检查初始化配置后重新发布" in response.json()["detail"]
    assert "cannot stat" not in response.json()["detail"]


def test_create_session_does_not_use_stale_solution_when_hub_is_unavailable(
    monkeypatch,
) -> None:
    engine = _FakeEngine()

    def _raise(_solution_id: str, **_kwargs) -> str:
        raise RemoteSolutionError("blade_hub 不可达: timeout")

    engine.solution_for_new_session = _raise
    with _client(engine, monkeypatch) as client:
        response = client.post(
            "/api/sessions", json={"solution_id": "blade/remote-demo"}
        )

    assert response.status_code == 502
    assert "blade_hub 不可达" in response.json()["detail"]
    assert engine.calls == []


def test_create_session_maps_unknown_solution_to_4xx(monkeypatch) -> None:
    engine = _FakeEngine()

    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"solution_id": "missing"})

    assert response.status_code == 422
    assert "发布到 Hub" in response.json()["detail"]
    assert "SDK 上传临时 Solution" in response.json()["detail"]
    assert engine.solution_events == []


@pytest.mark.parametrize("initiator", [None, "sdk", "ui"])
def test_create_records_application_ownership_before_first_run(monkeypatch, initiator) -> None:
    engine = _FakeEngine()
    payload = {"intent": "普通交互调用"}
    if initiator is not None:
        payload["initiator"] = initiator
    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json=payload)
    assert response.status_code == 200
    assert engine.initiators == {"session-1": initiator or "sdk"}


@pytest.mark.parametrize("group_id", [None, "group-1"])
def test_new_session_awaits_host_default_activation(monkeypatch, group_id):
    from unittest.mock import AsyncMock
    from blade_agent.host.resources import default_plugins

    engine = _FakeEngine()
    engine._chat_group_store = SimpleNamespace(get=lambda *_: object())
    activate = AsyncMock()
    monkeypatch.setattr(default_plugins, "enable_default_plugins", activate)
    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={"intent": "demo", "chat_group_id": group_id})
    assert response.status_code == 200
    activate.assert_awaited_once()
    assert activate.call_args.args == (engine.resources, engine._workspace / ".sessions.db", "session-1", "user-1")


def test_beta4_sandbox_and_default_template_use_existing_solution(monkeypatch) -> None:
    engine = _FakeEngine()
    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json={
            "intent": "legacy", "runtime_type": "sandbox", "template_id": "default",
            "daemon_id": None, "agent_runtime_id": None, "primary_skill_id": None,
        })
    assert response.status_code == 200
    assert engine.create_kwargs[0]["solution_input"].solution_ref == BuiltinSolutionRef("general_chat")


@pytest.mark.parametrize("payload", [
    {"runtime_type": "native"}, {"runtime_type": "daemon"},
    {"daemon_id": "remote"}, {"agent_runtime_id": "remote"},
    {"primary_skill_id": "old-skill"}, {"template_id": "ship_attack"},
    {"template_id": "default", "solution_ref": {"source": "builtin", "name": "general_chat"}},
    {"runtime_typo": "sandbox"},
])
def test_beta4_unsafe_or_ambiguous_fields_fail_before_creation(monkeypatch, payload) -> None:
    engine = _FakeEngine()
    with _client(engine, monkeypatch) as client:
        response = client.post("/api/sessions", json=payload)
    assert response.status_code == 422
    assert engine.calls == []


def test_beta4_create_parameter_warning_is_once_per_field(caplog) -> None:
    sessions._warn_deprecated_create_parameter.cache_clear()
    with caplog.at_level("WARNING"):
        for _ in range(3):
            sessions.CreateSessionRequest.model_validate({"runtime_type": "sandbox"})
    assert sum("Deprecated session create parameter runtime_type" in record.message for record in caplog.records) == 1
    sessions._warn_deprecated_create_parameter.cache_clear()


def test_beta4_skill_editor_template_resolves_builtin_identity() -> None:
    body = sessions.CreateSessionRequest.model_validate({"template_id": "skill_editor"})
    assert sessions._create_request_solution_ref(body, builtin_names={"skill_editor"}) == BuiltinSolutionRef("skill_editor")


def test_beta4_default_solution_alias_resolves_builtin_identity() -> None:
    body = sessions.CreateSessionRequest.model_validate({"solution_id": "default"})
    assert sessions._create_request_solution_ref(body, builtin_names={"general_chat"}) == BuiltinSolutionRef("general_chat")
