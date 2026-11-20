from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    HubSolutionRef,
    SessionSolutionIdentity,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import (
    sessions,
    sessions_files,
    solution_layouts,
    solution_name,
    solutions,
)
from blade_agent.server.routes._solution_test_session import (
    resync_test_session_solution,
)


def _auth(user_id: str = "user-1") -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


class _FakeSolutionRegistry:
    def __init__(self, source_dir=None) -> None:
        self._source_dir = source_dir or Path("/tmp/builtin/default")

    def list_all(self):
        return [
            SimpleNamespace(
                id="default",
                name="Default",
                version="0.1.0",
                description="Default solution",
                layout_type="default",
                initial_message=None,
                data=None,
                roles=(),
                source_dir=self._source_dir,
            ),
            SimpleNamespace(
                id="skill_editor",
                name="Skill Editor",
                version="0.1.0",
                description="Edit skills",
                layout_type="skill-editor",
                initial_message="请开始引导我创建一个 skill。",
                data=None,
                roles=(),
                source_dir=self._source_dir,
            ),
        ]

    def get(self, solution_id):
        for solution in self.list_all():
            if solution.id == solution_id:
                return solution
        raise KeyError(solution_id)


class _FakeEngine:
    def __init__(self, source_dir=None) -> None:
        self.solution_registry = _FakeSolutionRegistry(source_dir)

    def reload_solution_registry(self):
        return self.solution_registry


def test_resync_solution_test_session_uses_durable_engine_rebind(
    tmp_path: Path,
) -> None:
    source_sandbox = tmp_path / "source"
    (source_sandbox / "solution_name").mkdir(parents=True)
    solution = SimpleNamespace(
        id="draft-demo",
        imported_skills=("org/ppt",),
        roles=(SimpleNamespace(id="default"),),
    )
    replacement: dict[str, object] = {}

    class _Registry:
        def load_from_dir(self, source_dir: Path, *, skill_registry):
            assert source_dir == source_sandbox / "solution_name"
            return solution

    class _Engine:
        solution_registry = _Registry()
        skill_registry = object()

        def replace_session_solution_snapshot(
            self,
            session_id: str,
            replacement_solution,
            *,
            solution_identity,
            biz_role_id: str | None,
            registry_token: str | None,
        ) -> None:
            replacement.update(
                session_id=session_id,
                solution=replacement_solution,
                solution_identity=solution_identity,
                biz_role_id=biz_role_id,
                registry_token=registry_token,
            )

    assert resync_test_session_solution(
        engine=_Engine(),
        test_session_id="test-session",
        source_sandbox=source_sandbox,
        registry_token_resolver=lambda: "user-hub-token",
    )
    assert replacement["session_id"] == "test-session"
    assert replacement["solution"] is solution
    identity = replacement["solution_identity"]
    assert isinstance(identity, SessionSolutionIdentity)
    assert identity.source_ref is None
    assert replacement["biz_role_id"] == "default"
    assert replacement["registry_token"] == "user-hub-token"


def test_create_solution_test_session_passes_import_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source_sandbox = tmp_path / "source"
    test_sandbox = tmp_path / "test"
    (source_sandbox / "solution_name").mkdir(parents=True)
    test_sandbox.mkdir()
    solution = SimpleNamespace(
        id="draft-demo",
        imported_skills=("org/ppt",),
        roles=(SimpleNamespace(id="default", imported_skills=()),),
    )
    received: dict[str, object] = {}

    class _Engine:
        def get_session_sandbox(self, session_id: str) -> Path:
            return source_sandbox if session_id == "source" else test_sandbox

        def create_session(self, **kwargs: object) -> str:
            received.update(kwargs)
            return "test"

    monkeypatch.setattr(solution_name, "get_engine", _Engine)
    monkeypatch.setattr(solution_name, "_get_owned_session", lambda *_args: None)
    monkeypatch.setattr(
        solution_name, "load_test_session_solution_only", lambda **_kwargs: solution
    )
    monkeypatch.setattr(
        solution_name, "resolve_test_biz_role_id", lambda *_args: "default"
    )
    monkeypatch.setattr(
        solution_name, "copy_solution_name_to_test_session", lambda **_kwargs: True
    )
    monkeypatch.setattr(
        solution_name, "_user_hub_token", lambda _auth: "user-hub-token"
    )

    result = solution_name.create_solution_test_session(
        "source", {}, BackgroundTasks(), auth=_auth()
    )

    assert result == {"test_session_id": "test"}
    assert received["registry_token"] == "user-hub-token"


def test_reset_solution_test_keeps_snapshot_when_import_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source_sandbox = tmp_path / "source"
    test_sandbox = tmp_path / "test"
    source_sandbox.mkdir()
    test_sandbox.mkdir()
    resets: list[bool] = []

    class _Engine:
        def get_session_sandbox(self, session_id: str) -> Path:
            return source_sandbox if session_id == "source" else test_sandbox

    monkeypatch.setattr(solution_name, "get_engine", _Engine)
    monkeypatch.setattr(solution_name, "_get_owned_session", lambda *_args: None)
    monkeypatch.setattr(
        solution_name, "copy_solution_name_to_test_session", lambda **_kwargs: True
    )
    monkeypatch.setattr(
        solution_name, "resync_test_session_solution", lambda **_kwargs: False
    )
    monkeypatch.setattr(
        solution_name,
        "reset_solution_test_state",
        lambda _engine, _session_id, *, clear_skills=True: resets.append(clear_skills),
    )

    result = solution_name.reset_solution_test(
        "test", {"source_session_id": "source"}, auth=_auth()
    )

    assert result == {"success": False}
    assert resets == []


def test_create_session_snapshot_source_is_explicit_and_exclusive() -> None:
    request = sessions.CreateSessionRequest(
        solution_snapshot_session_id="source-session",
    )
    assert request.solution_snapshot_session_id == "source-session"

    for conflicting in (
        {"solution_id": "org/demo"},
        {"session_solution_asset_id": "asset-1"},
    ):
        with pytest.raises(ValidationError, match="同时填写"):
            sessions.CreateSessionRequest(
                solution_snapshot_session_id="source-session",
                **conflicting,
            )


def test_import_solution_ref_uses_structured_hub_coordinate() -> None:
    assert (
        sessions_files._parse_import_solution_ref(
            '{"source":"hub","org":"acme","name":"review"}'
        )
        == "acme/review"
    )

    with pytest.raises(HTTPException) as exc_info:
        sessions_files._parse_import_solution_ref('"acme/review"')
    assert exc_info.value.status_code == 422
    assert "Hub 方案请传" in str(exc_info.value.detail)


@pytest.mark.asyncio
async def test_create_session_uses_owned_session_runtime_snapshot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _broadcast_user_session_created(*_args: object) -> None:
        return None

    solution = SimpleNamespace(
        id="temporary-draft",
        roles=(SimpleNamespace(id="default"),),
    )
    runtime_snapshot = SimpleNamespace(solution=solution)

    class _Engine:
        def __init__(self) -> None:
            self.create_kwargs: dict[str, object] | None = None
            self.resources = object()
            self._workspace = Path("unused")

        async def ensure_user_home_async(self, user_id: str) -> None:
            del user_id

        def get_session(self, session_id: str):
            assert session_id == "source-session"
            return SimpleNamespace(user_id="user-1", biz_role_id="default")

        def get_session_solution_snapshot(self, session_id: str):
            assert session_id == "source-session"
            return runtime_snapshot

        def create_session(self, intent: str, **kwargs):
            self.create_kwargs = {"intent": intent, **kwargs}
            return "copied-session"

    engine = _Engine()
    monkeypatch.setattr(
        "blade_agent.host.resources.default_plugins.enable_default_plugins", AsyncMock(),
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions,
        "get_user_db",
        lambda: SimpleNamespace(get_preference=lambda *_args: None),
    )
    monkeypatch.setattr(
        sessions,
        "get_sandbox_port_pool",
        lambda: SimpleNamespace(ensure_user_block=lambda _user_id: None),
    )
    monkeypatch.setattr(
        sessions,
        "broadcast_user_session_created",
        _broadcast_user_session_created,
    )

    result = await sessions.create_session(
        sessions.CreateSessionRequest(
            intent="new project",
            solution_snapshot_session_id="source-session",
        ),
        auth=_auth(),
    )

    assert result == {"session_id": "copied-session"}
    assert engine.create_kwargs is not None
    assert engine.create_kwargs["solution_input"] is runtime_snapshot
    assert engine.create_kwargs["biz_role_id"] == "default"


@pytest.mark.asyncio
async def test_rejected_hub_role_releases_staged_solution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solution_ref = HubSolutionRef(org="acme", name="review")
    staged_solution = SimpleNamespace(
        id="acme/review",
        ref=solution_ref,
        roles=(SimpleNamespace(id="legal"), SimpleNamespace(id="finance")),
    )
    released: list[object] = []
    engine = SimpleNamespace(
        solution_for_new_session=lambda _ref, **_kwargs: (staged_solution, False),
        release_staged_solution=released.append,
    )
    monkeypatch.setattr(
        sessions,
        "get_user_db",
        lambda: SimpleNamespace(get_biz_role_whitelist=lambda *_args: None),
    )

    async def fake_token(_auth):
        return "viewer"

    monkeypatch.setattr(sessions, "_registry_token", fake_token)
    with pytest.raises(HTTPException, match="必须填写 biz_role_id"):
        await sessions._resolve_session_solution_input(
            engine,
            sessions.CreateSessionRequest(
                solution_ref={
                    "source": "hub",
                    "org": "acme",
                    "name": "review",
                }
            ),
            "user-1",
            auth=SimpleNamespace(user_id="user-1", token="t"),
        )

    assert released == [staged_solution]


def test_list_solutions_returns_manifest_subsets(monkeypatch) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    monkeypatch.setattr(solutions, "get_engine", lambda: _FakeEngine())
    monkeypatch.setattr(solutions, "_is_admin", lambda auth: False)
    monkeypatch.setattr(
        solutions,
        "get_user_db",
        lambda: SimpleNamespace(
            get_biz_role_whitelist=lambda user_id, solution_id: None
        ),
    )

    with TestClient(app) as client:
        response = client.get("/api/solutions")

    assert response.status_code == 200
    assert response.json() == {
        "items": [
            {
                "id": "default",
                "name": "Default",
                "version": "0.1.0",
                "description": "Default solution",
                "layout_type": "default",
                "source": "builtin",
                "initial_message": None,
                "discoverable": True,
                "data": None,
                "roles": [],
            },
            {
                "id": "skill_editor",
                "name": "Skill Editor",
                "version": "0.1.0",
                "description": "Edit skills",
                "layout_type": "skill-editor",
                "source": "builtin",
                "initial_message": "请开始引导我创建一个 skill。",
                "discoverable": True,
                "data": None,
                "roles": [],
            },
        ]
    }


def test_list_solutions_filters_roles_by_current_user(monkeypatch) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth("user-1")

    solution = SimpleNamespace(
        id="app-dev",
        ref=BuiltinSolutionRef(name="app-dev"),
        name="产品开发",
        version="0.1.0",
        description="",
        layout_type="default",
        initial_message=None,
        data=None,
        roles=(
            SimpleNamespace(id="frontend", name="前端开发", description=""),
            SimpleNamespace(id="pm", name="产品经理", description=""),
        ),
        source_dir=Path("/tmp/builtin/app-dev"),
    )

    class Engine:
        solution_registry = SimpleNamespace(list_all=lambda: [solution])

        def reload_solution_registry(self):
            return self.solution_registry

    monkeypatch.setattr(
        solutions,
        "get_engine",
        lambda: Engine(),
    )
    monkeypatch.setattr(solutions, "_is_admin", lambda auth: False)
    monkeypatch.setattr(
        solutions,
        "get_user_db",
        lambda: SimpleNamespace(
            get_biz_role_whitelist=lambda user_id, solution_id: ["frontend"]
        ),
    )

    with TestClient(app) as client:
        response = client.get("/api/solutions")

    assert response.status_code == 200
    assert response.json()["items"][0]["roles"] == [
        {
            "id": "frontend",
            "name": "前端开发",
            "description": "",
            "version": "",
            "layout_type": "default",
            "initial_message": None,
        }
    ]


def test_list_solutions_hides_non_discoverable_solution_from_regular_user(
    monkeypatch,
) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    engine = _FakeEngine()
    hidden = engine.solution_registry.list_all()[0]
    hidden.discoverable = False
    engine.solution_registry.list_all = lambda: [hidden]
    monkeypatch.setattr(solutions, "get_engine", lambda: engine)
    monkeypatch.setattr(solutions, "_is_admin", lambda auth: False)

    with TestClient(app) as client:
        response = client.get("/api/solutions")

    assert response.status_code == 200
    assert response.json() == {"items": []}


def test_list_hub_solution_roles_uses_registry_coordinate_for_whitelist(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth("user-1")
    solution = SimpleNamespace(
        id="product-dev",
        ref=HubSolutionRef(org="org-a", name="product-dev"),
        roles=(SimpleNamespace(id="frontend", name="前端开发", description=""),),
        layout_type="default",
        initial_message=None,
    )
    released: list[object] = []
    engine = SimpleNamespace(
        solution_for_new_session=lambda solution_id, **_kwargs: (solution, False),
        release_staged_solution=released.append,
    )
    whitelist_calls: list[tuple[str, str]] = []
    monkeypatch.setattr(solutions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        solutions,
        "get_user_db",
        lambda: SimpleNamespace(
            get_biz_role_whitelist=lambda user_id, solution_id: (
                whitelist_calls.append((user_id, solution_id)) or ["frontend"]
            )
        ),
    )

    with TestClient(app) as client:
        response = client.get("/api/solutions/org-a/product-dev/biz-roles")

    assert response.status_code == 200
    payload = response.json()
    assert payload["registry_id"] == "org-a/product-dev"
    assert whitelist_calls == [("user-1", "org-a/product-dev")]
    assert released == [solution]


def test_get_solution_file_reads_current_solution_file(monkeypatch, tmp_path) -> None:
    nav_path = tmp_path / "workspace-nav.json"
    nav_path.write_text(
        '{"version":"1","integrations":{},"groups":[]}', encoding="utf-8"
    )

    app = FastAPI()
    app.include_router(solutions.router)
    monkeypatch.setattr(solutions, "get_engine", lambda: _FakeEngine(tmp_path))

    class Registry(_FakeSolutionRegistry):
        def get(self, solution_id):
            return _FakeEngine(tmp_path).solution_registry.get(solution_id)

    monkeypatch.setattr(
        solutions,
        "get_engine",
        lambda: SimpleNamespace(solution_registry=Registry(tmp_path)),
    )

    with TestClient(app) as client:
        first = client.get("/api/solutions/default/files/workspace-nav.json")
        nav_path.write_text(
            '{"version":"1","integrations":{},"groups":[{"id":"x"}]}', encoding="utf-8"
        )
        second = client.get("/api/solutions/default/files/workspace-nav.json")

    assert first.status_code == 200
    assert first.json()["groups"] == []
    assert second.status_code == 200
    assert second.json()["groups"] == [{"id": "x"}]


def test_get_solution_file_rejects_path_escape(monkeypatch, tmp_path) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    monkeypatch.setattr(solutions, "get_engine", lambda: _FakeEngine(tmp_path))

    with TestClient(app) as client:
        response = client.get("/api/solutions/default/files/%2E%2E%2Fsecret.txt")

    assert response.status_code == 422


def test_read_latest_solution_file_stages_and_releases_hub_package(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    tmp_path.joinpath("ui.json").write_text(
        '{"branding":{"name":"Hub App"}}',
        encoding="utf-8",
    )
    solution = SimpleNamespace(source_dir=tmp_path)
    resolved_refs = []
    released = []

    class Engine:
        def solution_for_new_session(self, solution_ref, *, viewer_token=None):
            resolved_refs.append(solution_ref)
            return solution, False

        def release_staged_solution(self, staged_solution):
            released.append(staged_solution)

    monkeypatch.setattr(solutions, "get_engine", Engine)

    response = solutions.read_latest_solution_file(
        solutions.ReadLatestSolutionFileRequest(
            solution_ref={"source": "hub", "org": "acme", "name": "review"},
            file_path="ui.json",
        ),
        _auth(),
    )

    assert response.body == b'{"branding":{"name":"Hub App"}}'
    assert resolved_refs == [HubSolutionRef(org="acme", name="review")]
    assert released == [solution]


def test_get_session_solution_file_reads_session_snapshot(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    snapshot = tmp_path / "session-solution"
    snapshot.mkdir()
    (snapshot / "workspace-nav.json").write_text('{"version":"1"}', encoding="utf-8")
    engine = SimpleNamespace(
        get_session_solution=lambda session_id: SimpleNamespace(
            source_dir=snapshot,
            data=None,
        )
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions,
        "_get_readable_session",
        lambda *args: SimpleNamespace(user_id="user-1"),
    )

    response = sessions.get_session_solution_file(
        "session-1", "workspace-nav.json", "user-1"
    )

    assert response.body == b'{"version":"1"}'
    assert response.media_type == "application/json"


def test_get_session_solution_file_rejects_path_escape(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = SimpleNamespace(
        get_session_solution=lambda session_id: SimpleNamespace(
            source_dir=tmp_path,
            data=None,
        )
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions,
        "_get_readable_session",
        lambda *args: SimpleNamespace(user_id="user-1"),
    )

    with pytest.raises(HTTPException) as excinfo:
        sessions.get_session_solution_file("session-1", "../secret", "user-1")

    assert excinfo.value.status_code == 422


def test_get_session_solution_file_limits_shared_viewer_to_public_config(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    (tmp_path / "ui.json").write_text('{"branding":{}}', encoding="utf-8")
    (tmp_path / "custom-nav.json").write_text('{"version":"1"}', encoding="utf-8")
    (tmp_path / "AGENTS.md.j2").write_text("private prompt", encoding="utf-8")
    engine = SimpleNamespace(
        get_session_solution=lambda session_id: SimpleNamespace(
            source_dir=tmp_path,
            data={"navigation": {"path": "custom-nav.json"}},
        )
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions,
        "_get_readable_session",
        lambda *args: SimpleNamespace(user_id="owner"),
    )

    ui_response = sessions.get_session_solution_file("session-1", "ui.json", "viewer")
    nav_response = sessions.get_session_solution_file(
        "session-1", "custom-nav.json", "viewer"
    )
    with pytest.raises(HTTPException) as excinfo:
        sessions.get_session_solution_file("session-1", "AGENTS.md.j2", "viewer")

    assert ui_response.body == b'{"branding":{}}'
    assert nav_response.body == b'{"version":"1"}'
    assert excinfo.value.status_code == 403


def test_get_session_solution_file_allows_owner_to_read_other_snapshot_files(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    (tmp_path / "AGENTS.md.j2").write_text("owner prompt", encoding="utf-8")
    engine = SimpleNamespace(
        get_session_solution=lambda session_id: SimpleNamespace(
            source_dir=tmp_path,
            data=None,
        )
    )
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    monkeypatch.setattr(
        sessions,
        "_get_readable_session",
        lambda *args: SimpleNamespace(user_id="owner"),
    )

    response = sessions.get_session_solution_file("session-1", "AGENTS.md.j2", "owner")

    assert response.body == b"owner prompt"


def test_session_layout_snapshot_uses_readable_session_for_viewers(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    solution = object()
    engine = SimpleNamespace(
        get_session_sandbox=lambda _session_id: tmp_path,
        get_session_solution=lambda _session_id: solution,
    )
    calls: list[str] = []
    monkeypatch.setattr(solution_layouts, "get_engine", lambda: engine)
    monkeypatch.setattr(
        solution_layouts,
        "_get_readable_session",
        lambda *_args: calls.append("readable") or SimpleNamespace(solution_id="demo"),
    )
    monkeypatch.setattr(
        solution_layouts,
        "_get_owned_session",
        lambda *_args: calls.append("owned") or SimpleNamespace(solution_id="demo"),
    )

    assert (
        solution_layouts._get_session_solution("session-1", "viewer", readable=True)
        is solution
    )
    assert solution_layouts._get_session_solution("session-1", "owner") is solution
    assert calls == ["readable", "owned"]


def test_session_layout_build_stream_reads_cached_build_for_viewer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solution = object()
    calls: list[bool] = []
    response = object()
    cached_build = object()
    monkeypatch.setattr(
        solution_layouts,
        "_get_session_solution",
        lambda _session_id, _user_id, *, readable=False: (
            calls.append(readable) or solution
        ),
    )
    monkeypatch.setattr(solution_layouts, "solution_has_layout", lambda _solution: True)
    monkeypatch.setattr(
        solution_layouts,
        "get_cached_solution_layout",
        lambda _solution: cached_build,
    )
    monkeypatch.setattr(
        solution_layouts,
        "_cached_build_stream_response",
        lambda *_args, **_kwargs: response,
    )

    readable_response = solution_layouts.stream_session_solution_layout_build(
        "session-1",
        force=False,
        auth=_auth("viewer"),
    )
    assert readable_response is response
    assert calls == [True]


def test_session_layout_build_stream_requires_owner_on_cache_miss(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solution = object()
    calls: list[bool] = []

    def get_solution(_session_id: str, _user_id: str, *, readable: bool = False):
        calls.append(readable)
        if not readable:
            raise HTTPException(403, "forbidden")
        return solution

    monkeypatch.setattr(solution_layouts, "_get_session_solution", get_solution)
    monkeypatch.setattr(solution_layouts, "solution_has_layout", lambda _solution: True)
    monkeypatch.setattr(
        solution_layouts, "get_cached_solution_layout", lambda _solution: None
    )

    with pytest.raises(HTTPException) as exc_info:
        solution_layouts.stream_session_solution_layout_build(
            "session-1",
            force=False,
            auth=_auth("viewer"),
        )

    assert exc_info.value.status_code == 403
    assert calls == [True, False]


def test_session_layout_manifest_requires_owner_on_cache_miss(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solution = object()
    calls: list[bool] = []

    def get_solution(_session_id: str, _user_id: str, *, readable: bool = False):
        calls.append(readable)
        if not readable:
            raise HTTPException(403, "forbidden")
        return solution

    monkeypatch.setattr(solution_layouts, "_get_session_solution", get_solution)
    monkeypatch.setattr(solution_layouts, "solution_has_layout", lambda _solution: True)
    monkeypatch.setattr(
        solution_layouts, "get_cached_solution_layout", lambda _solution: None
    )

    with pytest.raises(HTTPException) as exc_info:
        solution_layouts.get_session_solution_layout_manifest(
            "session-1",
            auth=_auth("viewer"),
        )

    assert exc_info.value.status_code == 403
    assert calls == [True, False]


def test_session_layout_asset_rejects_build_from_other_snapshot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    solution = object()
    cached_build = SimpleNamespace(build_id="current-build")
    resolve_calls: list[str] = []
    monkeypatch.setattr(
        solution_layouts,
        "get_cached_solution_layout",
        lambda _solution: cached_build,
    )
    monkeypatch.setattr(
        solution_layouts,
        "resolve_layout_asset",
        lambda _solution, build_id, _file_path: resolve_calls.append(build_id),
    )

    with pytest.raises(HTTPException) as exc_info:
        solution_layouts._resolve_session_layout_asset(
            solution,
            "private-build",
            "index.js",
        )

    assert exc_info.value.status_code == 404
    assert resolve_calls == []


@pytest.mark.parametrize(
    ("error", "status", "detail"),
    [
        (FileNotFoundError("internal"), 404, "solution file not found: ui.json"),
        (PermissionError("internal"), 403, "无权读取方案文件"),
        (OSError("internal"), 500, "读取方案文件失败"),
    ],
    ids=["missing", "permission", "io"],
)
def test_read_solution_file_distinguishes_io_failures(tmp_path, monkeypatch, error, status, detail):
    def fail_read(*args, **kwargs):
        raise error

    monkeypatch.setattr(Path, "read_text", fail_read)
    with pytest.raises(HTTPException) as caught:
        solutions._read_solution_file(SimpleNamespace(source_dir=tmp_path), "ui.json")

    assert (caught.value.status_code, caught.value.detail) == (status, detail)
