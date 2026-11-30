import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from blade_agent.server.routes import prod_agents, prod_solution


@pytest.mark.parametrize(("module", "path", "probe"), [
    (prod_agents, "/api/prod_agents/catalog/solutions", "get_engine"),
    (prod_solution, "/api/prod_solution/agents", "_run_multica_json"),
])
def test_prod_routes_authenticate_before_backend(module, path, probe, monkeypatch):
    app = FastAPI()
    app.include_router(module.router)

    async def require_auth():
        raise HTTPException(401, "Authentication required")

    def unexpected_probe(*args, **kwargs):
        raise AssertionError("backend called before authentication")

    app.dependency_overrides[module.get_current_auth] = require_auth
    monkeypatch.setattr(module, probe, unexpected_probe)
    with TestClient(app) as client:
        assert client.get(path).status_code == 401
