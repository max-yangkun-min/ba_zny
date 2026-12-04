from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CreateWithSolutionPackage,
    HubSolutionRef,
    SessionSolutionIdentity,
    SolutionInitFailed,
    solution_ref_manifest_id,
)
from blade_agent.host.solutions.remote_sync import RemoteSolutionError, RemoteSolutionManifestError
from blade_agent.server import service_auth
from blade_agent.server.routes import _go_session_creation as bridge
from blade_agent.server.routes import sessions


def test_builtin_package_input_must_use_builtin_ref_resolution() -> None:
    ref = BuiltinSolutionRef(name="general_chat")
    with pytest.raises(ValueError, match="从镜像读取"):
        CreateWithSolutionPackage(
            solution=SimpleNamespace(id="general_chat", ref=ref),
            solution_identity=SessionSolutionIdentity.from_source_ref(ref),
        )


@pytest.fixture
def solution_bridge(monkeypatch):
    solution = SimpleNamespace(
        id="blade/remote-demo",
        ref=HubSolutionRef(org="blade", name="remote-demo"),
        roles=(SimpleNamespace(id="default", imported_skills=()),),
        imported_skills=("org/ppt",),
    )
    engine = SimpleNamespace(
        solution_for_new_session=Mock(return_value=(solution, False)),
        release_staged_solution=Mock(),
    )
    prepare = Mock(return_value={"role": "default"})
    whitelist = Mock(return_value=None)
    tokens = []

    async def token(auth):
        tokens.append(auth.token)
        return "hub-token"

    monkeypatch.setattr(bridge, "get_engine", lambda: engine)
    monkeypatch.setattr(bridge, "_registry_token", token)
    monkeypatch.setattr(bridge, "_prepare_solution_files", prepare)
    monkeypatch.setattr(sessions, "_registry_token", token)
    monkeypatch.setattr(sessions, "get_user_db", lambda: SimpleNamespace(get_biz_role_whitelist=whitelist))
    app = FastAPI()
    app.include_router(bridge.router)
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None

    with TestClient(app) as client:
        def post(request):
            return client.post("/internal/runner/session-creation/solution", json={
                "session_id": "2026-1230-1200-12345678", "user_id": "owner",
                "creator_id": "creator", "token": "user-token", "request": request,
            })

        yield post, engine, solution, prepare, whitelist, tokens


@pytest.mark.parametrize("imports", [True, False])
def test_bridge_refreshes_hub_solution_and_reuses_viewer_token(solution_bridge, imports):
    post, engine, solution, prepare, whitelist, tokens = solution_bridge
    solution.imported_skills = ("org/ppt",) if imports else ()
    solution.roles += (SimpleNamespace(id="other", imported_skills=("org/ppt",)),)

    for body in (
        {"solution_id": "blade/remote-demo"},
        {"solution_ref": {"source": "hub", "org": "blade", "name": "remote-demo"}},
    ):
        response = post({**body, "biz_role_id": "default"})
        assert response.status_code == 200, response.text
        ref = engine.solution_for_new_session.call_args.args[0]
        assert solution_ref_manifest_id(ref) == "blade/remote-demo"
        assert engine.solution_for_new_session.call_args.kwargs == {"viewer_token": "hub-token"}
        whitelist.assert_called_with("creator", "blade/remote-demo")
        source, role, token = prepare.call_args.args[3:6]
        assert source.solution_identity.source_ref == ref
        assert role == "default"
        assert token == ("hub-token" if imports else None)
        engine.release_staged_solution.assert_called_with(solution)

    assert tokens == ["user-token", "user-token"]
    assert engine.solution_for_new_session.call_count == 2


@pytest.mark.parametrize("error,status,detail", [
    (RemoteSolutionManifestError(
        "下载包缺 solution.yaml", registry_id="blade/remote-demo", field="solution.yaml",
    ), 422, "请联系方案作者更新后重新发布"),
    (RemoteSolutionError("blade_hub 不可达"), 502, "blade_hub 不可达"),
])
def test_bridge_rejects_invalid_or_unavailable_hub_solution(solution_bridge, error, status, detail):
    post, engine, _, prepare, _, _ = solution_bridge
    engine.solution_for_new_session.side_effect = error
    response = post({"solution_id": "blade/remote-demo"})
    assert response.status_code == status
    assert detail in response.json()["detail"]
    prepare.assert_not_called()


@pytest.mark.asyncio
async def test_bridge_reports_solution_init_failure_without_command_output(monkeypatch):
    from fastapi import HTTPException

    async def init(*args):
        raise SolutionInitFailed(exit_code=1, stdout_tail="cannot stat", stderr_tail="")

    engine = SimpleNamespace(
        get_session=lambda _: SimpleNamespace(user_id="owner", biz_role_id="default"),
        get_session_solution=lambda _: object(),
        _run_solution_init_async=init,
    )
    monkeypatch.setattr(bridge, "get_engine", lambda: engine)
    with pytest.raises(HTTPException) as exc:
        await bridge.initialize_solution(bridge.CreationIdentity(session_id="id", user_id="owner"))
    assert exc.value.status_code == 422
    assert "请联系方案作者检查初始化配置后重新发布" in exc.value.detail
    assert "cannot stat" not in exc.value.detail
