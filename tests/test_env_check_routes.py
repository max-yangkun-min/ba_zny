from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from blade_agent.host.network_env import NetworkEnv
from blade_agent.server.routes import env

SECRET = "model-credential-for-tests"


@pytest.fixture
def client(monkeypatch):
    engine = SimpleNamespace(
        _config=SimpleNamespace(api_key=SECRET, fast_api_key="", helicone_api_key="", provider_headers={}),
        _network_monitor=SimpleNamespace(startup=NetworkEnv.OFFLINE),
    )
    app = FastAPI()
    app.include_router(env.router)
    monkeypatch.setattr(env, "get_engine", lambda: engine)

    async def require_auth():
        raise HTTPException(401, "Authentication required")

    app.dependency_overrides[env.get_current_user_id] = require_auth
    return TestClient(app), app


@pytest.mark.parametrize(("method", "path"), [
    ("GET", "/api/env/check"),
    ("POST", "/api/env/check/model_api"),
])
def test_diagnostics_require_login(client, monkeypatch, method, path):
    http, _ = client

    def unexpected_engine():
        pytest.fail("diagnostics must authenticate before obtaining the engine")

    monkeypatch.setattr(env, "get_engine", unexpected_engine)
    assert http.request(method, path).status_code == 401


def test_diagnostics_redact_json_and_sse_and_keep_metrics(client, monkeypatch):
    http, app = client
    app.dependency_overrides[env.get_current_user_id] = lambda: "user"

    async def run_check(_cfg):
        return (
            "fail",
            f"provider returned {SECRET}",
            {"API_KEY": "masked-key-fragment", "actual_total_tokens": 42,
             "nested": [{"authorization": "test-authorization", "message": SECRET}]},
            f"replace {SECRET}",
        )

    monkeypatch.setattr(env, "CHECK_ORDER", ["model_api"])
    monkeypatch.setattr(env, "make_runners", lambda **_: {"model_api": run_check})
    result = http.post("/api/env/check/model_api")
    assert result.status_code == 200
    assert result.json()["config"]["actual_total_tokens"] == 42
    assert result.json()["config"]["API_KEY"] == "***"
    stream = http.get("/api/env/check")
    assert stream.status_code == 200
    assert "data: [DONE]" in stream.text
    assert '"actual_total_tokens": 42' in stream.text
    for response in (result, stream):
        for sensitive in (SECRET, "masked-key-fragment", "test-authorization"):
            assert sensitive not in response.text


def test_context_window_redacts_progress_and_failure(client, monkeypatch):
    http, app = client
    app.dependency_overrides[env.get_current_user_id] = lambda: "user"

    async def run(_cfg, *, progress):
        attempt = {"actual_total_tokens": 42, "error": SECRET}
        await progress({"probe_attempts": [attempt], "probe_attempt": attempt})
        raise RuntimeError(f"provider returned {SECRET}")

    monkeypatch.setattr(env.check_context_window, "run", run)
    response = http.post("/api/env/check/context_window")
    assert response.status_code == 200
    assert '"actual_total_tokens": 42' in response.text
    assert '"status": "fail"' in response.text
    assert "data: [DONE]" in response.text
    assert SECRET not in response.text


def test_env_masks_provider_overrides_for_ordinary_user(client, monkeypatch):
    from blade_agent.host.llm.config import EngineConfig

    http, app = client
    app.dependency_overrides[env.get_current_user_id] = lambda: "ordinary-user"
    cfg = EngineConfig(
        provider_headers={"X-Custom": "fixture-header-value"},
        extra_body={"provider": {"auth": "fixture-body-value"}},
    )
    monkeypatch.setattr(env, "get_engine", lambda: SimpleNamespace(_config=cfg))
    response = http.get("/api/env")
    assert response.status_code == 200
    fields = {item["env_var"].lower(): item["value"] for item in response.json()[0]["items"]}
    assert fields["provider_headers"] == "***"
    assert fields["llm_extra_body"] == "***"
    assert isinstance(fields["reasoning_effort_map"], dict)



@pytest.mark.parametrize(("method", "path"), [
    ("GET", "/api/env/check"),
    ("POST", "/api/env/check/sandbox_registries"),
])
def test_registry_diagnostics_remove_url_userinfo(client, monkeypatch, method, path):
    import json

    import httpx

    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.services.env_checks import check_sandbox_registries

    http, app = client
    app.dependency_overrides[env.get_current_user_id] = lambda: "ordinary-user"
    pip = "https://fixture-user:fixture-password@packages.test/simple"
    npm = "https://fixture-npm:fixture-npm-password@registry.test/npm"
    cfg = EngineConfig(sandbox_pip_index_url=pip, sandbox_npm_config_registry=npm)

    async def offline():
        return NetworkEnv.OFFLINE

    monitor = SimpleNamespace(startup=NetworkEnv.OFFLINE, wait_for_startup=offline)
    monkeypatch.setattr(env, "get_engine", lambda: SimpleNamespace(_config=cfg, _network_monitor=monitor))
    monkeypatch.setattr(env, "CHECK_ORDER", ["sandbox_registries"])
    seen = []

    def fail_request(request):
        seen.append((request.url.username, request.url.password))
        raise httpx.ConnectError(f"cannot connect to {request.url}", request=request)

    monkeypatch.setattr(
        check_sandbox_registries, "new_client",
        lambda **_: httpx.AsyncClient(transport=httpx.MockTransport(fail_request)),
    )
    response = http.request(method, path)
    assert response.status_code == 200
    if method == "GET":
        assert "data: [DONE]" in response.text
        events = [json.loads(line[6:]) for line in response.text.splitlines()
                  if line.startswith("data: ") and line != "data: [DONE]"]
        result = next(event for event in events if event.get("status") == "fail")
    else:
        result = response.json()
    assert result["status"] == "fail"
    assert result["config"] == {
        "SANDBOX_PIP_INDEX_URL": "https://packages.test/simple",
        "SANDBOX_NPM_CONFIG_REGISTRY": "https://registry.test/npm",
    }
    assert "cannot connect to https://packages.test/simple" in result["message"]
    assert "cannot connect to https://registry.test/npm" in result["message"]
    assert "fixture-" not in response.text
    assert seen == [("fixture-user", "fixture-password"), ("fixture-npm", "fixture-npm-password")]


def test_model_check_and_config_display_remove_url_userinfo(client, monkeypatch):
    import httpx

    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.services.env_checks import check_model_api

    http, app = client
    app.dependency_overrides[env.get_current_user_id] = lambda: "ordinary-user"
    cfg = EngineConfig(base_url="https://fixture-user:fixture-password@model.test/v1")
    monitor = SimpleNamespace(startup=NetworkEnv.OFFLINE)
    monkeypatch.setattr(env, "get_engine", lambda: SimpleNamespace(_config=cfg, _network_monitor=monitor))
    monkeypatch.setattr(
        check_model_api, "new_client",
        lambda **_: httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200))),
    )

    result = http.post("/api/env/check/model_api").json()
    assert result["status"] == "pass"
    assert result["config"]["BASE_URL"] == "https://model.test/v1"
    assert result["message"] == "https://model.test/v1 可用"
    response = http.get("/api/env")
    assert response.status_code == 200
    assert "fixture-password" not in response.text
