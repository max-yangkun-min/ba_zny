from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from blade_agent.server import deps, model_request, personal_models, service_auth
from blade_agent.server.auth import AuthenticatedUser


MODEL_ID = "provider-1::chat"


@pytest.fixture(autouse=True)
def _clear_settings_cache():
    personal_models._SETTINGS_CACHE.clear()
    yield
    personal_models._SETTINGS_CACHE.clear()


@pytest.fixture
def settings_store(monkeypatch, tmp_path):
    """A store with alice owning MODEL_ID and bob owning nothing."""
    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.server.auth import UserDB
    from blade_agent.server.runtime_model_config import (
        RuntimeModelOverride,
        RuntimeModelSettings,
        RuntimeModelSettingsStore,
        RuntimeProviderSpec,
    )

    store = RuntimeModelSettingsStore(UserDB(tmp_path / "models.db"))
    service = EngineConfig(model="chat", base_url="https://model.example.com/v1")
    store.bound_to("alice").save_settings(
        RuntimeModelSettings(
            service_config=service,
            auth_mode="fixed_key",
            active_provider_id="provider-1",
            providers=(
                RuntimeProviderSpec(
                    id="provider-1", name="alice-service",
                    service_config=service, auth_mode="fixed_key",
                ),
            ),
            model_overrides=(
                RuntimeModelOverride(
                    model_id="chat", config_id=MODEL_ID, provider_id="provider-1",
                    context_window=4096,
                ),
            ),
        )
    )
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)
    return store


@pytest.fixture
def authority(monkeypatch, settings_store):
    client = Mock(base_url="http://127.0.0.1:18021/api/internal/runner/")
    row = {"id": "provider-1", "base_url": "https://model.example.com/v1",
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
    assert personal_models.validate_selection("alice", MODEL_ID) == MODEL_ID
    assert personal_models.get_context_window("alice", MODEL_ID) == 4096
    assert all(call.args[0].endswith("metadata") for call in authority.request_sync.call_args_list)
    profile = personal_models.resolve_profile("alice", MODEL_ID)
    assert profile.api_key == "personal-secret"
    assert profile.api_base == "https://model.example.com/v1"
    with pytest.raises(ValueError, match="个人模型不可用"):
        personal_models.validate_selection("bob", MODEL_ID)


def test_preferred_personal_model_resolves_only_for_its_owner(authority):
    from blade_agent.server.model_catalog import EffectiveModelCatalog, resolve_new_session_model

    preferences = SimpleNamespace(get_preference=lambda *_: MODEL_ID)
    empty = EffectiveModelCatalog(())

    def resolve(user):
        return resolve_new_session_model(
            None, empty, user_id=user, preferences=preferences,
            personal_selection=personal_models.validate_selection,
        )

    assert resolve("alice") == MODEL_ID
    # bob does not own the model, so it falls through to the platform catalog,
    # which does not contain it.
    with pytest.raises(ValueError, match="当前不可用"):
        resolve("bob")


@pytest.mark.asyncio
async def test_anonymous_session_cannot_select_personal_model(settings_store):
    from fastapi import HTTPException

    from blade_agent.server.routes.sessions import _prepare_anonymous_model

    with pytest.raises(HTTPException, match="匿名会话无法使用个人模型") as error:
        await _prepare_anonymous_model(None, MODEL_ID, AuthenticatedUser("alice", "alice", None))
    assert error.value.status_code == 422


@pytest.mark.parametrize("selected", [None, MODEL_ID])
def test_shared_background_session_client_uses_go_owner_outlet(tmp_path, authority, settings_store, selected):
    from blade_agent.host._engine_runtime import EngineRuntimeMixin

    class Engine(EngineRuntimeMixin):
        _llm = Mock()
        _session_manager = SimpleNamespace(
            session_root=lambda _: tmp_path,
            get_session_config=lambda _: SimpleNamespace(model=MODEL_ID),
        )
        def _resolve_session_user_id(self, _):
            return "alice"
        def resolve_model_config(self, _):
            pytest.fail("Personal model must never resolve the platform config")

    engine = Engine()
    engine.set_session_llm_resolver(lambda sid, model: model_request.session_llm(engine, sid, model))
    client = engine._get_session_llm("session", selected)
    # Same factory used by titles, followup and memory, with credentials to the Go service only.
    profile = client._inner._inner._profile_for(None)
    assert profile.api_base == "http://127.0.0.1:18021/api/internal/runner/personal-models/alice/provider-1"
    assert profile.api_key == (b"s" * 32).hex()
    assert profile.model_auth_mode == "internal_proxy"
    engine._resolve_session_user_id = lambda _: "bob"
    from fastapi import HTTPException

    engine.resolve_model_profile = lambda model: SimpleNamespace(config_id="")
    with pytest.raises(HTTPException, match="个人模型不可用") as error:
        engine._get_session_llm("session", selected)
    assert error.value.status_code == 422
    with pytest.raises(HTTPException) as error:
        model_request.resolve_user_model_profile(engine, MODEL_ID, "bob")
    assert error.value.status_code == 422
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
            return SimpleNamespace(user_id="alice", shared=True, model=MODEL_ID)

    monkeypatch.setattr(sessions, "get_engine", Engine)
    stats = sessions.get_session_context_stats("session", "bob")
    assert stats["context_window"] == 4096
    assert stats["tokens_used"] == 0
    # Context stats read metadata, then resolve the profile for the vision flag.
    operations = [call.args[0] for call in authority.request_sync.call_args_list]
    assert operations[-2:] == ["personal-models/metadata", "personal-models/resolve"]
    assert authority.request_sync.call_args_list[-2].args[1] == {
        "user_id": "alice", "model_id": "provider-1",
    }


def test_personal_profile_reads_the_owners_thinking_and_vision_settings(monkeypatch, tmp_path):
    """A configured reasoning map and vision flag reach the runner profile."""
    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.server.runtime_model_config import (
        RuntimeModelOverride,
        RuntimeProviderSpec,
        RuntimeModelSettings,
        RuntimeModelSettingsStore,
    )

    from blade_agent.server.auth import UserDB

    store = RuntimeModelSettingsStore(UserDB(tmp_path / "personal.db"))
    model_id = "provider-1::chat"
    service = EngineConfig(
        model="chat",
        base_url="https://model.example/v1",
        enable_thinking=True,
        thinking_request_format="openai_reasoning_effort",
    )
    store.bound_to("alice").save_settings(
        RuntimeModelSettings(
            service_config=service,
            auth_mode="fixed_key",
            active_provider_id="provider-1",
            providers=(
                RuntimeProviderSpec(
                    id="provider-1",
                    name="alice-service",
                    service_config=service,
                    auth_mode="fixed_key",
                ),
            ),
            model_overrides=(
                RuntimeModelOverride(
                    model_id="chat",
                    config_id=model_id,
                    provider_id="provider-1",
                    context_window=32000,
                    supports_vision=True,
                    reasoning_effort_map={"low": "low", "high": "high"},
                ),
            ),
        )
    )

    client = Mock(base_url="http://127.0.0.1:18021/api/internal/runner/")
    client.request_sync.return_value = {
        "id": "provider-1", "base_url": "https://model.example/v1",
        "model": "chat", "context_window": 8192, "api_key": "secret",
    }
    monkeypatch.setattr(deps, "get_runner_internal_client", lambda: client)
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)

    profile = personal_models.resolve_profile("alice", model_id)

    assert profile.supports_vision is True
    assert profile.enable_thinking is True
    assert profile.thinking_request_format == "openai_reasoning_effort"
    assert profile.reasoning_effort_map == {"low": "low", "high": "high"}
    assert profile.context_window == 32000
    assert profile.model_capabilities_resolved is True
    assert profile.api_key == "secret"


def test_runner_provider_fills_thinking_and_multimodal_for_personal_models():
    """The personal branch used to return a minimal provider, dropping these."""
    from blade_agent.host.llm.config import LLMProfile
    from blade_agent.server.routes.internal_runner import _runner_provider

    profile = LLMProfile(
        model="chat",
        config_id="provider-1::chat",
        api_base="https://model.example/v1",
        api_key="secret",
        model_auth_mode=personal_models.AUTH_MODE,
        context_window=32000,
        supports_vision=True,
        enable_thinking=True,
        thinking_request_format="openai_reasoning_effort",
        reasoning_effort_map={"low": "low", "high": "high"},
        max_tokens=4096,
        temperature=0.3,
        top_p=0.9,
    )

    provider = _runner_provider(profile)

    assert provider["model_auth_mode"] == personal_models.AUTH_MODE
    assert provider["model"] == "chat"
    assert provider["supports_vision"] is True
    assert provider["enable_thinking"] is True
    assert provider["context_window"] == 32000
    assert provider["max_tokens"] == 4096
    assert provider["temperature"] == 0.3
    assert provider["top_p"] == 0.9
    # Dialect resolution ran, so thinking parameters exist for the runner.
    assert "thinking_params" in provider


def test_listing_shows_a_model_whose_key_is_not_written_yet(authority, settings_store):
    """A saved model belongs in the picker before its key exists.

    Reading the credential while rendering the list made one missing key hide
    every configured model, which looked like the feature was broken.
    """
    from unittest.mock import Mock

    client = Mock(base_url="http://127.0.0.1:18021/api/internal/runner/")

    def missing(operation, body):
        response = httpx.Response(404, request=httpx.Request("POST", "http://internal"))
        raise httpx.HTTPStatusError("missing", request=response.request, response=response)

    client.request_sync.side_effect = missing
    deps.get_runner_internal_client = lambda: client
    personal_models._SETTINGS_CACHE.clear()

    profile = personal_models.configured_profile("alice", MODEL_ID)
    assert profile is not None
    assert profile.config_id == MODEL_ID

    # Running is still refused, but with a message that names the missing key.
    with pytest.raises(ValueError, match="还没有填写 API 密钥"):
        personal_models.validate_selection("alice", MODEL_ID)


def test_credentials_are_looked_up_by_provider_not_model_route_id():
    """One API key covers every model on a service, so Go stores it once per
    provider. A model route id must be reduced before the lookup, or every model
    reports a missing key."""
    assert personal_models.provider_id_of("provider-1::chat") == "provider-1"
    assert personal_models.provider_id_of("provider-1::chat-large") == "provider-1"
    # A route id from the platform's own provider has no separator.
    assert personal_models.provider_id_of("deepseek-flash") == "deepseek-flash"
