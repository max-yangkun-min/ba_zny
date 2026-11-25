from types import SimpleNamespace
from dataclasses import replace
from unittest.mock import Mock

import pytest

from blade_agent.server import deps, model_request, personal_models, service_auth
from blade_agent.server.auth import AuthenticatedUser


MODEL_ID = "provider-1::chat"


def test_personal_proxy_uses_environment_only_and_trusts_configured_sidecar(monkeypatch):
    from blade_agent.host.llm import personal_transport

    monkeypatch.setattr(personal_transport, "getproxies_environment", lambda: {
        "https": "127.0.0.1:7890",
        "no": "direct.example",
    })
    assert str(personal_transport._proxy("https://model.example/v1", "")) == "http://127.0.0.1:7890"
    assert personal_transport._proxy("https://direct.example/v1", "") is None
    with pytest.raises(ValueError, match="不能指向本机"):
        personal_transport._proxy("https://model.example/v1", "http://127.0.0.1:7890")
    with pytest.raises(ValueError, match="不能指向本机"):
        personal_transport._proxy("https://169.254.169.254", "")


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
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"s" * 32)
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
                    encrypted_api_key=personal_models.encrypt_key("alice", "provider-1", "personal-secret"),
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
    decrypt = Mock(wraps=personal_models.decrypt_key)
    monkeypatch.setattr(personal_models, "decrypt_key", decrypt)
    return decrypt


def test_personal_model_resolution_is_owned_and_stats_never_read_credentials(authority):
    assert personal_models.validate_selection("alice", MODEL_ID) == MODEL_ID
    assert personal_models.get_context_window("alice", MODEL_ID) == 4096
    authority.assert_not_called()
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
def test_shared_background_session_client_resolves_owner_profile(tmp_path, authority, settings_store, selected):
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
    profile = client._inner._inner._profile_for(None)
    assert profile.api_base == "https://model.example.com/v1"
    assert profile.api_key == "personal-secret"
    assert profile.model_auth_mode == "personal_key"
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
    authority.assert_not_called()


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
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"s" * 32)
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
                    encrypted_api_key=personal_models.encrypt_key("alice", "provider-1", "secret"),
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


def test_listing_shows_a_model_whose_key_is_not_written_yet(settings_store):
    """A saved model belongs in the picker before its key exists.

    Reading the credential while rendering the list made one missing key hide
    every configured model, which looked like the feature was broken.
    """
    from blade_agent.host.llm.config import EngineConfig

    store = settings_store.bound_to("alice")
    settings = store.load_settings(EngineConfig())
    store.save_settings(replace(settings, providers=(replace(settings.providers[0], encrypted_api_key=""),)))

    profile = personal_models.configured_profile("alice", MODEL_ID)
    assert profile is not None
    assert profile.config_id == MODEL_ID

    # Running is still refused, but with a message that names the missing key.
    with pytest.raises(ValueError, match="还没有填写 API 密钥"):
        personal_models.validate_selection("alice", MODEL_ID)


def test_credentials_are_looked_up_by_provider_not_model_route_id():
    """A model route identifies a credential shared by its provider."""
    assert personal_models.provider_id_of("provider-1::chat") == "provider-1"
    assert personal_models.provider_id_of("provider-1::chat-large") == "provider-1"
    # A route id from the platform's own provider has no separator.
    assert personal_models.provider_id_of("deepseek-flash") == "deepseek-flash"


def test_personal_profile_does_not_inherit_platform_vision_policy(monkeypatch, tmp_path):
    """A user's own service keeps its image policy independent of the platform.

    ``SUPPORTS_VISION=false`` describes the platform's default service. Inheriting
    it made every personal model text-only even when the user configured a vision
    model, while the picker (fed by the provider catalogue/override) still showed
    image support.
    """
    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.server.auth import UserDB
    from blade_agent.server.runtime_model_config import (
        RuntimeModelOverride,
        RuntimeModelSettings,
        RuntimeModelSettingsStore,
        RuntimeProviderSpec,
    )
    from blade_agent.server.routes.internal_runner import _runner_provider

    monkeypatch.setenv("SUPPORTS_VISION", "false")
    monkeypatch.setenv("TOOL_RESULT_IMAGE_MODE", "disabled")
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"s" * 32)
    store = RuntimeModelSettingsStore(UserDB(tmp_path / "personal.db"))
    service = EngineConfig(
        model="chat",
        base_url="https://model.example/v1",
        supports_vision=False,
        tool_result_image_mode="disabled",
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
                    encrypted_api_key=personal_models.encrypt_key("alice", "provider-1", "secret"),
                ),
            ),
            model_overrides=(
                RuntimeModelOverride(
                    model_id="chat",
                    config_id=MODEL_ID,
                    provider_id="provider-1",
                    context_window=32000,
                ),
            ),
        )
    )
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)

    profile = personal_models.resolve_profile("alice", MODEL_ID)

    assert profile.supports_vision is True
    assert profile.tool_result_image_mode == "user_message"
    assert _runner_provider(profile)["supports_vision"] is True


def test_personal_profile_keeps_an_explicit_text_only_choice(monkeypatch, tmp_path):
    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.server.auth import UserDB
    from blade_agent.server.runtime_model_config import (
        RuntimeModelOverride,
        RuntimeModelSettings,
        RuntimeModelSettingsStore,
        RuntimeProviderSpec,
    )

    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"s" * 32)
    store = RuntimeModelSettingsStore(UserDB(tmp_path / "personal.db"))
    service = EngineConfig(model="chat", base_url="https://model.example/v1")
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
                    encrypted_api_key=personal_models.encrypt_key("alice", "provider-1", "secret"),
                ),
            ),
            model_overrides=(
                RuntimeModelOverride(
                    model_id="chat",
                    config_id=MODEL_ID,
                    provider_id="provider-1",
                    context_window=32000,
                    supports_vision=False,
                ),
            ),
        )
    )
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)

    profile = personal_models.resolve_profile("alice", MODEL_ID)

    assert profile.supports_vision is False
