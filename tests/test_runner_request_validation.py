"""Deterministic model input failures stay client errors at the runner boundary."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from blade_agent.host.llm import EngineConfig
from blade_agent.host.llm.errors import LLMError
from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps, service_auth
from blade_agent.server.routes import internal_runner
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.parametrize("request_input,detail", [
    ({"thinking_override": False, "reasoning_level_override": "off"}, "不支持关闭思考"),
    ({"thinking_override": True, "reasoning_level_override": "medium"}, "当前不支持思考档位"),
], ids=["thinking-off", "unmapped-level"])
def test_run_spec_rejects_unsupported_reasoning_without_masking_server_errors(
    tmp_path, monkeypatch, request_input, detail,
):
    manager = SessionManager(tmp_path / "workspace", default_model="mandatory-thinking")
    bind_offline_history(manager)
    manager.create_session("s1", "input validation", user_id="alice", memory_enabled=False)
    engine = make_context_engine(tmp_path, manager)
    engine.apply_model_configs([EngineConfig(
        model="mandatory-thinking", model_auth_mode="fixed_key", api_key="private-key",
        supports_vision=False, enable_thinking=True,
        thinking_request_format="qwen_enable_thinking", thinking_off_mode="unsupported",
        reasoning_effort_map={"low": "low", "high": "high"},
    )], default_model="mandatory-thinking")
    monkeypatch.setattr(engine, "_pre_chat_resource_sync", AsyncMock())
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(
        get=lambda _: SimpleNamespace(runtime_type="daemon", daemon_id="fixture"),
    ))
    service_auth.configure(manager.workspace)
    app = FastAPI()
    app.include_router(internal_runner.router)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    headers = {"Authorization": f"Bearer {service_auth._load_or_create_key().hex()}"}
    body = {"section": "spec","session_id": "s1", "user_id": "alice", "input": {"message": "continue"}}
    with TestClient(app, raise_server_exceptions=False) as client:
        assert client.post("/internal/runner/prepare", json=body, headers=headers).status_code == 200
        rejected = client.post("/internal/runner/prepare", headers=headers, json={
            **body, "input": {**body["input"], **request_input},
        })
        assert rejected.status_code == 422
        assert detail in rejected.json()["detail"]
        # A rejected override must not poison the next supported request.
        assert client.post("/internal/runner/prepare", json=body, headers=headers).status_code == 200
        def unavailable_dialect(*_args, **_kw):
            raise LLMError("unrelated server failure")
        monkeypatch.setattr(internal_runner, "_resolve_dialect_for", unavailable_dialect)
        assert client.post("/internal/runner/prepare", json=body, headers=headers).status_code == 500
