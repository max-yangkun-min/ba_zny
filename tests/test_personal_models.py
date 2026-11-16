from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from blade_agent.server import deps, personal_models, service_auth
from blade_agent.server.auth import AuthenticatedUser


@pytest.fixture
def authority(monkeypatch):
    client = Mock(base_url="http://127.0.0.1:18021/api/internal/runner/")
    row = {"id": "personal::alice", "base_url": "https://model.example.com/v1",
           "model": "chat", "context_window": 4096, "api_key": "personal-secret"}

    def request(operation, body):
        if body["user_id"] != "alice" or body["model_id"] != row["id"]:
            response = httpx.Response(404, request=httpx.Request("POST", "http://internal"))
            raise httpx.HTTPStatusError("missing", request=response.request, response=response)
        return {k: v for k, v in row.items() if k != "api_key" or operation.endswith("resolve")}

    client.request_sync.side_effect = request
    monkeypatch.setattr(deps, "get_runner_internal_client", lambda: client)
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"s" * 32)
    return client


def test_personal_model_resolution_is_owned_and_stats_never_read_credentials(authority):
    assert personal_models.validate_selection("alice", "personal::alice") == "personal::alice"
    assert personal_models.get_context_window("alice", "personal::alice") == 4096
    assert all(call.args[0].endswith("metadata") for call in authority.request_sync.call_args_list)
    profile = personal_models.resolve_profile("alice", "personal::alice")
    assert profile.api_key == "personal-secret"
    assert profile.api_base == "https://model.example.com/v1"
    with pytest.raises(ValueError, match="个人模型不可用"):
        personal_models.validate_selection("bob", "personal::alice")


def test_preferred_personal_model_resolves_only_for_its_owner(authority):
    from blade_agent.server.model_catalog import resolve_new_session_model

    preferences = SimpleNamespace(get_preference=lambda *_: "personal::alice")
    def resolve(user):
        return resolve_new_session_model(None, None, user_id=user, preferences=preferences,
                                        personal_selection=personal_models.validate_selection)
    assert resolve("alice") == "personal::alice"
    with pytest.raises(ValueError, match="个人模型不可用"):
        resolve("bob")


@pytest.mark.asyncio
async def test_anonymous_session_cannot_select_personal_model():
    from fastapi import HTTPException

    from blade_agent.server.routes.sessions import _prepare_anonymous_model

    with pytest.raises(HTTPException, match="匿名会话无法使用个人模型") as error:
        await _prepare_anonymous_model(None, "personal::model", AuthenticatedUser("alice", "alice", None))
    assert error.value.status_code == 422


@pytest.mark.parametrize("selected", [None, "personal::alice"])
def test_shared_background_session_client_uses_go_owner_outlet(tmp_path, authority, selected):
    from blade_agent.host._engine_runtime import EngineRuntimeMixin

    class Engine(EngineRuntimeMixin):
        _llm = Mock()
        _session_manager = SimpleNamespace(
            session_root=lambda _: tmp_path,
            get_session_config=lambda _: SimpleNamespace(model="personal::alice"),
        )
        def _resolve_session_user_id(self, _):
            return "alice"
        def resolve_model_config(self, _):
            pytest.fail("Personal model must never resolve the platform config")

    engine = Engine()
    engine.set_session_llm_resolver(lambda sid, model: personal_models.session_llm(engine, sid, model))
    client = engine._get_session_llm("session", selected)
    # Same factory used by titles, followup and memory, with credentials to the Go service only.
    profile = client._inner._profile
    assert profile.api_base == "http://127.0.0.1:18021/api/internal/runner/personal-models/alice/personal%3A%3Aalice"
    assert profile.api_key == (b"s" * 32).hex()
    assert profile.model_auth_mode == "internal_proxy"
    engine._resolve_session_user_id = lambda _: "bob"
    with pytest.raises(LookupError, match="个人模型不可用"):
        engine._get_session_llm("session", selected)
    engine._llm.complete.assert_not_called()


def test_shared_session_context_stats_use_owner_limit(authority, monkeypatch):
    from blade_agent.host._engine_helpers import EngineHelperMixin
    from blade_agent.server.routes import sessions

    class Engine(EngineHelperMixin):
        _config = SimpleNamespace(compaction_ratio=0.8)
        _session_manager = SimpleNamespace(
            history_store=lambda _: SimpleNamespace(entries=lambda **_: []),
            context_builder=lambda _: SimpleNamespace(build_llm_context=lambda **_: []),
        )
        def get_session(self, _):
            return SimpleNamespace(user_id="alice", shared=True, model="personal::alice")

    monkeypatch.setattr(sessions, "get_engine", Engine)
    stats = sessions.get_session_context_stats("session", "bob")
    assert stats["context_window"] == 4096
    assert stats["tokens_used"] == 0
    assert authority.request_sync.call_args.args == (
        "personal-models/metadata", {"user_id": "alice", "model_id": "personal::alice"},
    )
