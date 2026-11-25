"""Model-level dialect and request parameters, editable at runtime."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.llm._probe_support import ProbeCall
from blade_agent.host.llm.app_identity import build_app_identity_headers
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.llm.model_capabilities import ExtractedModels
from blade_agent.host.llm.probes import ModelProbeRunner
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.model_catalog import ModelCatalogService
from blade_agent.server.routes import admin_model_config, admin_model_probe
from blade_agent.server.runtime_model_config import (
    RuntimeModelOverride,
    RuntimeModelSettings,
    RuntimeModelSettingsStore,
    merge_model_config,
)

GATEWAY = "https://gateway.internal/v1"


@pytest.fixture(autouse=True)
def _ignore_local_model_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("API_KEY", raising=False)
    # These route units provide a local Engine; do not borrow the startup
    # snapshot of an application constructed by an earlier test in this worker.
    monkeypatch.setattr(deps, "_runtime_model_config_store", None)
    monkeypatch.setattr(deps, "_startup_model_config", None)


def test_model_input_normalizes_text_null_reasoning_effort() -> None:
    body = admin_model_config.ModelDetailsInput(
        id="model-a",
        reasoning_effort_map={"high": " null ", "max": " max "},
    )

    assert body.reasoning_effort_map == {"high": None, "max": "max"}


def _engine(config: EngineConfig) -> SimpleNamespace:
    engine = SimpleNamespace(_config=config, applied=[], discovered=[])

    def apply_model_configs(
        configs, *, default_model: str, service_config=None, provider_baselines=None
    ) -> None:
        configs = tuple(configs)
        engine.applied.append((configs, default_model, service_config))
        engine._config = next(item for item in configs if item.model == default_model)

    engine.apply_model_configs = apply_model_configs
    engine.apply_discovered_model_capabilities = engine.discovered.append
    return engine


def _client(
    *,
    user_db: UserDB,
    engine: SimpleNamespace,
    store: RuntimeModelSettingsStore,
    startup: EngineConfig,
) -> TestClient:
    app = FastAPI()
    app.include_router(admin_model_config.router)
    app.include_router(admin_model_probe.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: AuthenticatedUser(
        user_id="admin", username="admin", avatar_url=None
    )
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_model_config_store] = lambda: store
    app.dependency_overrides[deps.get_model_catalog_service] = lambda: ModelCatalogService(
        refresh_seconds=0
    )
    app.dependency_overrides[deps.get_startup_model_config] = lambda: startup
    return TestClient(app)


def _stub_catalog(monkeypatch: pytest.MonkeyPatch, *ids: str) -> None:
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(
            ids=list(ids),
            input_modalities_by_id={model_id: ["text"] for model_id in ids},
            context_window_by_id={model_id: 128_000 for model_id in ids},
        ),
    )


def test_model_level_dialect_overrides_the_service_guess(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """一个中转站下挂 GLM 和 DeepSeek 时，两者不能共用同一套方言。"""
    user_db.grant_admin("admin")
    startup = EngineConfig(model="glm-4.7", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "glm-4.7", "deepseek-chat")
    engine = _engine(startup)

    with _client(user_db=user_db, engine=engine, store=store, startup=startup) as client:
        glm = client.put(
            "/api/admin/model-config/models/glm-4.7",
            json={"model": {"id": "glm-4.7", "dialect": "zai-glm", "max_tokens": 8192}},
        )
        deepseek = client.put(
            "/api/admin/model-config/models/deepseek-chat",
            json={"model": {"id": "deepseek-chat", "dialect": "deepseek-official"}},
        )

    assert glm.status_code == 200
    assert deepseek.status_code == 200
    items = {item["id"]: item["model"] for item in deepseek.json()["items"]}
    assert items["glm-4.7"]["effective_dialect"] == "zai-glm"
    assert items["glm-4.7"]["dialect_matched_by"] == "explicit"
    assert items["deepseek-chat"]["effective_dialect"] == "deepseek-official"


def test_saved_request_params_reach_the_engine_without_restart(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")
    engine = _engine(startup)

    with _client(user_db=user_db, engine=engine, store=store, startup=startup) as client:
        response = client.put(
            "/api/admin/model-config/models/house-model",
            json={
                "model": {
                    "id": "house-model",
                    "dialect": "zai-glm",
                    "reasoning_level": "max",
                    "max_tokens": 4096,
                    "max_tokens_field": "max_tokens",
                    "temperature": 0.3,
                    "extra_body": {"proxy_flag": True},
                }
            },
        )

    assert response.status_code == 200
    applied_configs, _, _ = engine.applied[-1]
    config = next(item for item in applied_configs if item.model == "house-model")
    profile = config.create_profile()
    assert profile.dialect == "zai-glm"
    assert profile.reasoning_level == "max"
    assert profile.max_tokens == 4096
    assert profile.temperature == 0.3
    assert profile.extra_body == {"proxy_flag": True}


def test_custom_model_can_be_enabled_before_probe(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="custom-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch)

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config",
            json={
                "model": {
                    "id": "custom-model",
                    "context_window": 128_000,
                    "enabled": True,
                }
            },
        )

    assert response.status_code == 200
    override = store.load_settings(startup).get_override("custom-model")
    assert override is not None
    assert override.enabled is True
    assert override.chat_availability == "unknown"


def test_request_params_survive_a_reload_from_storage(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        client.put(
            "/api/admin/model-config/models/house-model",
            json={
                "model": {
                    "id": "house-model",
                    "dialect": "openrouter",
                    "extra_body": {"proxy_flag": 1},
                }
            },
        )

    override = store.load_settings(startup).get_override("house-model")
    assert override is not None
    assert override.dialect == "openrouter"
    assert override.extra_body == {"proxy_flag": 1}


def test_unknown_dialect_is_rejected(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=RuntimeModelSettingsStore(user_db),
        startup=startup,
    ) as client:
        response = client.put(
            "/api/admin/model-config/models/house-model",
            json={"model": {"id": "house-model", "dialect": "not-a-dialect"}},
        )

    assert response.status_code == 422


def test_collection_exposes_dialect_options_from_the_rule_table(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=RuntimeModelSettingsStore(user_db),
        startup=startup,
    ) as client:
        payload = client.get("/api/admin/model-config").json()

    options = {item["id"]: item for item in payload["dialects"]}
    assert "zai-glm" in options
    assert options["deepseek-official"]["supported_reasoning_levels"] == ["high", "max"]
    assert options["deepseek-official"]["reasoning_effort_map"] == {
        "off": None,
        "minimal": "high",
        "low": "high",
        "medium": "high",
        "high": "high",
        "xhigh": "max",
        "max": "max",
    }


def test_probe_apply_records_when_the_model_was_probed(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/probe-suite/apply",
            json={
                "model_id": "house-model",
                "dialect": "deepseek-official",
                "max_tokens_field": "max_tokens",
                "summary": "严格后端，思考格式 deepseek_thinking",
            },
        )

    assert response.status_code == 200
    override = store.load_settings(startup).get_override("house-model")
    assert override is not None
    assert override.dialect == "deepseek-official"
    assert override.probed_at
    assert override.probe_summary == "严格后端，思考格式 deepseek_thinking"


def test_probe_apply_persists_complete_detected_reasoning_map(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")
    detected_map = {
        "off": "none",
        "minimal": None,
        "low": "low",
        "medium": None,
        "high": "high",
        "xhigh": None,
        "max": None,
    }

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/probe-suite/apply",
            json={
                "model_id": "house-model",
                "dialect": "openrouter",
                "supports_text": True,
                "supports_stream_usage": False,
                "reasoning_effort_map": detected_map,
                "chat_availability": "available",
                "summary": "已逐档验证",
            },
        )

    assert response.status_code == 200
    override = store.load_settings(startup).get_override("house-model")
    assert override is not None
    assert override.reasoning_effort_map == detected_map
    assert override.supports_text is True
    assert override.supports_stream_usage is False
    assert override.chat_availability == "available"


def test_probe_apply_can_record_a_result_without_config_suggestions(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/probe-suite/apply",
            json={"model_id": "house-model", "summary": "配置已符合检测结果"},
        )

    assert response.status_code == 200
    override = store.load_settings(startup).get_override("house-model")
    assert override is not None
    assert override.probed_at
    assert override.probe_summary == "配置已符合检测结果"


def test_probe_apply_disables_after_unhealthy_result_and_does_not_auto_enable(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        for attempt in range(3):
            response = client.post(
                "/api/admin/model-config/probe-suite/apply",
                json={
                    "model_id": "house-model",
                    "chat_availability": "unhealthy",
                    "summary": f"第 {attempt + 1} 次返回空流",
                },
            )
            assert response.status_code == 200
            if attempt == 0:
                first_failure = store.load_settings(startup).get_override("house-model")
                assert first_failure is not None
                assert first_failure.enabled is False
                assert first_failure.disabled_by == "system"

        failed = store.load_settings(startup).get_override("house-model")
        assert failed is not None
        assert failed.enabled is False
        assert failed.chat_availability == "unhealthy"
        assert failed.consecutive_chat_failures == 3
        assert failed.disabled_by == "system"

        recovered_response = client.post(
            "/api/admin/model-config/probe-suite/apply",
            json={
                "model_id": "house-model",
                "chat_availability": "available",
                "summary": "流式回复正常",
            },
        )

    assert recovered_response.status_code == 200
    recovered = store.load_settings(startup).get_override("house-model")
    assert recovered is not None
    assert recovered.chat_availability == "available"
    assert recovered.consecutive_chat_failures == 0
    assert recovered.enabled is False
    assert recovered.disabled_by is None


def test_probe_apply_can_restore_the_dialect_reasoning_map(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(
        RuntimeModelSettings(
            service_config=startup,
            auth_mode="fixed_key",
            service_overridden=True,
            model_overrides=(
                RuntimeModelOverride(
                    model_id="house-model",
                    reasoning_effort_map={"high": None, "max": None},
                ),
            ),
        )
    )
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/probe-suite/apply",
            json={
                "model_id": "house-model",
                "reasoning_effort_map": {},
                "summary": "恢复方言默认思考映射",
            },
        )

    assert response.status_code == 200
    override = store.load_settings(startup).get_override("house-model")
    assert override is not None
    assert override.reasoning_effort_map is None


def test_probe_apply_keeps_previous_probe_trace_when_editing(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(
        RuntimeModelSettings(
            service_config=startup,
            auth_mode="fixed_key",
            service_overridden=True,
            model_overrides=(
                RuntimeModelOverride(
                    model_id="house-model",
                    probed_at="2026-07-27T00:00:00+00:00",
                    probe_summary="上次探测结论",
                ),
            ),
        )
    )
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        client.put(
            "/api/admin/model-config/models/house-model",
            json={"model": {"id": "house-model", "max_tokens": 2048}},
        )

    override = store.load_settings(startup).get_override("house-model")
    assert override is not None
    assert override.probed_at == "2026-07-27T00:00:00+00:00"
    assert override.probe_summary == "上次探测结论"


class _FakeService:
    """A tiny OpenAI-compatible service whose strictness can be toggled."""

    def __init__(self, *, strict: bool, thinking_format: str | None) -> None:
        self.strict = strict
        self.thinking_format = thinking_format
        self.requests: list[dict[str, Any]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "house-model"}]})
        body = json.loads(request.content)
        self.requests.append(body)

        if self.strict and "blade_probe_nonexistent_field" in body:
            return httpx.Response(400, json={"error": {"message": "unknown field"}})
        if self.strict and "max_completion_tokens" in body:
            return httpx.Response(400, json={"error": {"message": "unsupported field"}})

        content = body.get("messages", [{}])[0].get("content")
        answer = "red" if isinstance(content, list) else "ok"
        message: dict[str, Any] = {"role": "assistant", "content": answer}
        if self._thinking_requested(body):
            message["reasoning_content"] = "让我想想"
        if body.get("tools"):
            message["tool_calls"] = [
                {
                    "id": "call_1",
                    "type": "function",
                    "function": {"name": "read_file", "arguments": '{"path":"a"}'},
                }
            ]
        if body.get("stream") is True:
            event = {
                "choices": [
                    {
                        "delta": message,
                        "finish_reason": "length" if isinstance(content, str) and content.startswith("Count from 1 to 1000") else "stop",
                    }
                ]
            }
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
            )
        return httpx.Response(200, json={"choices": [{"message": message}]})

    def _thinking_requested(self, body: dict[str, Any]) -> bool:
        if self.thinking_format == "deepseek_thinking":
            return body.get("thinking", {}).get("type") == "enabled"
        if self.thinking_format == "zai_thinking":
            thinking = body.get("thinking", {})
            return thinking.get("type") == "enabled" and thinking.get("clear_thinking") is False
        if self.thinking_format == "openrouter_reasoning":
            return body.get("reasoning", {}).get("effort") not in (None, "none")
        return False


async def _run_probes(
    service: _FakeService,
    dialect_hint: str = "",
    on_progress: Any = None,
    max_output_tokens: int | None = None,
) -> Any:
    transport = httpx.MockTransport(service.handler)
    original = httpx.AsyncClient

    def factory(**kwargs: Any) -> httpx.AsyncClient:
        kwargs.pop("verify", None)
        return original(transport=transport, **kwargs)

    runner = ModelProbeRunner(
        base_url=GATEWAY,
        api_key="sk-test",
        model="house-model",
        max_output_tokens=max_output_tokens,
        retry_backoff=0,
        dialect_hint=dialect_hint,
        on_progress=on_progress,
    )
    import blade_agent.host.llm.probes as probes_module

    probes_module.httpx.AsyncClient = factory  # type: ignore[assignment]
    try:
        return await runner.run()
    finally:
        probes_module.httpx.AsyncClient = original  # type: ignore[assignment]


@pytest.mark.asyncio
async def test_thinking_format_candidates_use_bounded_concurrency() -> None:
    runner = ModelProbeRunner(
        base_url=GATEWAY,
        api_key="sk-test",
        model="house-model",
        retry_backoff=0,
        dialect_hint="default",
    )
    active = 0
    max_active = 0
    prompts: list[str] = []

    async def fake_post(_client: Any, body: dict[str, Any]) -> ProbeCall:
        nonlocal active, max_active
        prompts.append(body["messages"][0]["content"])
        active += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0)
        active -= 1
        return ProbeCall(status_code=200, body={}, stream_valid=True)

    runner._post = fake_post  # type: ignore[method-assign]
    result = await runner._probe_thinking_format(None)  # type: ignore[arg-type]

    assert result.status == "warn"
    assert max_active == 3
    assert prompts
    assert all("MUST reason before answering" in prompt for prompt in prompts)


@pytest.mark.asyncio
async def test_thinking_format_retries_throttled_concurrent_candidate() -> None:
    runner = ModelProbeRunner(
        base_url=GATEWAY,
        api_key="sk-test",
        model="house-model",
        retry_backoff=0,
        dialect_hint="default",
    )
    active = 0
    throttled_openrouter = False

    async def fake_post(_client: Any, body: dict[str, Any]) -> ProbeCall:
        nonlocal active, throttled_openrouter
        effort = body.get("reasoning", {}).get("effort")
        active += 1
        if active > 1:
            active -= 1
            if effort not in {None, "none"}:
                throttled_openrouter = True
            return ProbeCall(status_code=429, body={"error": {"message": "busy"}})
        try:
            await asyncio.sleep(0)
            delta: dict[str, Any] = {"content": "ok"}
            if effort not in {None, "none"}:
                delta["reasoning_content"] = "thinking"
            return ProbeCall(
                status_code=200,
                body={
                    "stream_events": [
                        {"choices": [{"delta": delta, "finish_reason": "stop"}]}
                    ]
                },
                stream_valid=True,
            )
        finally:
            active -= 1

    runner._post = fake_post  # type: ignore[method-assign]
    result = await runner._probe_thinking_format(None)  # type: ignore[arg-type]

    assert throttled_openrouter is True
    assert result.status == "pass"
    assert result.suggests["thinking_request_format"] == "openrouter_reasoning"
    assert all(
        value is not None
        for value in result.suggests["reasoning_effort_map"].values()
    )


@pytest.mark.asyncio
async def test_thinking_format_waits_before_retrying_rate_limit() -> None:
    runner = ModelProbeRunner(
        base_url=GATEWAY,
        api_key="sk-test",
        model="house-model",
        retry_backoff=0.01,
        dialect_hint="default",
    )
    throttle_until: float | None = None

    async def fake_post(_client: Any, body: dict[str, Any]) -> ProbeCall:
        nonlocal throttle_until
        effort = body.get("reasoning", {}).get("effort")
        now = asyncio.get_running_loop().time()
        if effort not in {None, "none"} and throttle_until is None:
            throttle_until = now + 0.005
            return ProbeCall(status_code=429, body={"error": {"message": "slow down"}})
        if throttle_until is not None and now < throttle_until:
            return ProbeCall(status_code=429, body={"error": {"message": "slow down"}})
        delta: dict[str, Any] = {"content": "ok"}
        if effort not in {None, "none"}:
            delta["reasoning_content"] = "thinking"
        return ProbeCall(
            status_code=200,
            body={
                "stream_events": [
                    {"choices": [{"delta": delta, "finish_reason": "stop"}]}
                ]
            },
            stream_valid=True,
        )

    runner._post = fake_post  # type: ignore[method-assign]
    result = await runner._probe_thinking_format(None)  # type: ignore[arg-type]

    assert result.status == "pass"
    assert result.suggests["thinking_request_format"] == "openrouter_reasoning"


@pytest.mark.asyncio
async def test_probe_zero_detects_a_strict_backend() -> None:
    report = await _run_probes(_FakeService(strict=True, thinking_format="deepseek_thinking"))

    assert report.strict_backend is True
    strictness = next(item for item in report.results if item.id == "strictness")
    assert strictness.status == "pass"
    assert "严格后端" in strictness.conclusion
    actual_request = strictness.request["http"]
    actual_response = strictness.response["http"]
    assert actual_request["method"] == "POST"
    assert actual_request["url"] == f"{GATEWAY}/chat/completions"
    assert actual_request["headers"]["Authorization"] == "Bearer {{API_KEY}}"
    assert actual_request["body"]["model"] == "house-model"
    assert actual_request["body"]["blade_probe_nonexistent_field"] == 1
    assert actual_response["status_code"] == 400
    assert "unknown field" in actual_response["error"]


@pytest.mark.asyncio
async def test_probe_evidence_masks_custom_request_headers() -> None:
    service = _FakeService(strict=True, thinking_format="deepseek_thinking")
    transport = httpx.MockTransport(service.handler)
    original = httpx.AsyncClient

    def factory(**kwargs: Any) -> httpx.AsyncClient:
        kwargs.pop("verify", None)
        return original(transport=transport, **kwargs)

    runner = ModelProbeRunner(
        base_url=GATEWAY,
        api_key="sk-test",
        model="house-model",
        extra_headers={"X-Custom-Credential": "must-not-leak"},
    )
    import blade_agent.host.llm.probes as probes_module

    probes_module.httpx.AsyncClient = factory  # type: ignore[assignment]
    try:
        report = await runner.run()
    finally:
        probes_module.httpx.AsyncClient = original  # type: ignore[assignment]

    connectivity = report.results[0]
    headers = connectivity.request["http"]["headers"]
    assert headers["X-Custom-Credential"] == "{{X_CUSTOM_CREDENTIAL}}"
    assert "must-not-leak" not in json.dumps(report.as_dict())


@pytest.mark.asyncio
async def test_probe_reports_real_progress_for_each_step() -> None:
    events: list[tuple[int, int, str, bool]] = []

    def on_progress(step: int, total: int, title: str, result: Any) -> None:
        events.append((step, total, title, result is not None))

    await _run_probes(
        _FakeService(strict=True, thinking_format="deepseek_thinking"),
        on_progress=on_progress,
    )

    started = [event for event in events if not event[3]]
    completed = [event for event in events if event[3]]
    assert [
        event[0] for event in started if event[2] != "逐档验证思考强度"
    ] == list(range(1, 10))
    assert any(event[2] == "逐档验证思考强度" for event in started)
    assert [event[0] for event in completed] == list(range(1, 10))
    assert all(event[1] == 9 for event in events)
    assert started[-1][2] == "图片输入"


@pytest.mark.asyncio
async def test_probe_zero_detects_a_lenient_proxy() -> None:
    """中转站静默吞掉未知字段时，“不报错”不能当作“支持”。"""
    report = await _run_probes(_FakeService(strict=False, thinking_format=None))

    assert report.strict_backend is False
    strictness = next(item for item in report.results if item.id == "strictness")
    assert strictness.status == "warn"
    assert "宽松后端" in strictness.conclusion

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.status == "warn"
    assert thinking.suggests["thinking_request_format"] == "none"


@pytest.mark.asyncio
async def test_thinking_format_is_judged_by_the_response_not_the_status_code() -> None:
    report = await _run_probes(_FakeService(strict=False, thinking_format="zai_thinking"))

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.status == "pass"
    assert thinking.suggests["thinking_request_format"] == "zai_thinking"
    assert thinking.suggests["reasoning_field"] == "reasoning_content"


@pytest.mark.asyncio
async def test_thinking_format_is_verified_with_the_streaming_chat_shape() -> None:
    class _StreamingOnlyThinking(_FakeService):
        def _thinking_requested(self, body: dict[str, Any]) -> bool:
            return body.get("stream") is True and super()._thinking_requested(body)

    service = _StreamingOnlyThinking(
        strict=False, thinking_format="openrouter_reasoning"
    )
    report = await _run_probes(service)

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.status == "pass"
    assert thinking.suggests["thinking_request_format"] == "openrouter_reasoning"
    thinking_requests = [
        body for body in service.requests if body.get("reasoning") is not None
    ]
    assert thinking_requests
    assert all(body.get("stream") is True for body in thinking_requests)


@pytest.mark.asyncio
async def test_probe_prioritizes_the_backend_thinking_format_from_models() -> None:
    class _VllmService(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return httpx.Response(
                    200,
                    json={"data": [{"id": "house-model", "owned_by": "vllm"}]},
                )
            return super().handler(request)

        def _thinking_requested(self, body: dict[str, Any]) -> bool:
            template = body.get("chat_template_kwargs", {})
            return template.get("enable_thinking") is True

    report = await _run_probes(
        _VllmService(strict=False, thinking_format=None),
        dialect_hint="openai-reasoning",
    )

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.status == "pass"
    assert thinking.suggests["thinking_request_format"] == "sglang_chat_template"
    assert thinking.suggests["dialect"] == "sglang-qwen"
    vision = next(item for item in report.results if item.id == "vision")
    vision_http = vision.request["http"]
    vision_request = vision_http[-1] if isinstance(vision_http, list) else vision_http
    assert vision_request["body"]["chat_template_kwargs"]["enable_thinking"] is False


@pytest.mark.asyncio
async def test_probe_detects_mandatory_reasoning_without_repeating_off_request() -> None:
    class _MandatoryReasoning(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            if body.get("reasoning", {}).get("effort") == "none":
                self.requests.append(body)
                return httpx.Response(
                    400,
                    json={
                        "error": {
                            "message": "Reasoning is mandatory for this endpoint and cannot be disabled."
                        }
                    },
                )
            return super().handler(request)

    service = _MandatoryReasoning(
        strict=False,
        thinking_format="openrouter_reasoning",
    )
    report = await _run_probes(service, dialect_hint="openrouter")

    thinking = next(item for item in report.results if item.id == "thinking_format")
    thinking_off = next(item for item in report.results if item.id == "thinking_off")
    assert thinking.status == "warn"
    assert thinking.suggests["reasoning_effort_map"] == {
        "off": None,
        "minimal": "minimal",
        "low": "low",
        "medium": "medium",
        "high": "high",
        "xhigh": "xhigh",
        "max": "max",
    }
    assert thinking_off.status == "warn"
    assert report.suggested_config["reasoning_effort_map"] == thinking.suggests[
        "reasoning_effort_map"
    ]
    off_requests = [
        body
        for body in service.requests
        if body.get("reasoning", {}).get("effort") == "none"
    ]
    assert len(off_requests) == 1


@pytest.mark.asyncio
async def test_probe_builds_map_from_individually_verified_reasoning_levels() -> None:
    class _OnlyLowAndHigh(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            effort = body.get("reasoning", {}).get("effort")
            if effort in {
                "minimal",
                "medium",
                "xhigh",
                "max",
            }:
                self.requests.append(body)
                return httpx.Response(
                    400,
                    json={"error": {"message": f"unsupported effort: {effort}"}},
                )
            return super().handler(request)

    report = await _run_probes(
        _OnlyLowAndHigh(strict=False, thinking_format="openrouter_reasoning"),
        dialect_hint="openrouter",
    )

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.suggests["reasoning_effort_map"] == {
        "off": "none",
        "minimal": None,
        "low": "low",
        "medium": None,
        "high": "high",
        "xhigh": None,
        "max": None,
    }
    level_attempts = thinking.request["level_attempts"]
    assert [item["level"] for item in level_attempts if item["status"] == "supported"] == [
        "off",
        "low",
        "high",
    ]
    thinking_requests = next(
        item for item in report.results if item.id == "thinking_format"
    ).request["http"]
    high_request = next(
        request
        for request in thinking_requests
        if request["body"].get("reasoning", {}).get("effort") == "high"
    )
    prompt = high_request["body"]["messages"][0]["content"]
    assert "requested reasoning effort is high" in prompt
    assert "depth and length match that effort" in prompt


@pytest.mark.asyncio
async def test_probe_keeps_accepted_levels_when_adaptive_model_does_not_reason() -> None:
    class _AdaptiveReasoning(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            effort = body.get("reasoning", {}).get("effort")
            if body.get("stream") is not True or effort == "max":
                return super().handler(request)

            self.requests.append(body)
            event = {
                "choices": [
                    {
                        "delta": {"role": "assistant", "content": "ok"},
                        "finish_reason": "stop",
                    }
                ]
            }
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
            )

    report = await _run_probes(
        _AdaptiveReasoning(strict=False, thinking_format="openrouter_reasoning"),
        dialect_hint="openrouter",
    )

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.suggests["reasoning_effort_map"] == {
        "off": "none",
        "minimal": "minimal",
        "low": "low",
        "medium": "medium",
        "high": "high",
        "xhigh": "xhigh",
        "max": "max",
    }
    level_attempts = thinking.request["level_attempts"]
    minimal = next(item for item in level_attempts if item["level"] == "minimal")
    maximum = next(item for item in level_attempts if item["level"] == "max")
    assert minimal["status"] == "supported"
    assert minimal["request_completed"] is True
    assert minimal["reasoning_returned"] is False
    assert "自适应思考" in minimal["reason"]
    assert maximum["reasoning_returned"] is True


@pytest.mark.asyncio
async def test_probe_discovers_high_only_format_and_retries_with_effort_budget() -> None:
    class _DeepReasoningUsesShortLimit(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            limit = body.get("max_tokens") or body.get("max_completion_tokens")
            thinking_enabled = body.get("thinking", {}).get("type") == "enabled"
            if body.get("stream") is True and thinking_enabled and limit == 256:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"reasoning_content": "仍在深入思考"},
                            "finish_reason": "length",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    service = _DeepReasoningUsesShortLimit(
        strict=False, thinking_format="deepseek_thinking"
    )
    report = await _run_probes(
        service,
        dialect_hint="deepseek-official",
        max_output_tokens=4096,
    )

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.suggests["thinking_request_format"] == "deepseek_thinking"
    assert thinking.suggests["reasoning_effort_map"]["high"] == "high"
    assert thinking.suggests["reasoning_effort_map"]["max"] == "max"
    high_requests = [
        body for body in service.requests if body.get("reasoning_effort") == "high"
    ]
    max_requests = [
        body for body in service.requests if body.get("reasoning_effort") == "max"
    ]
    assert [
        body.get("max_tokens") or body.get("max_completion_tokens")
        for body in high_requests
    ] == [256, 2048, 256, 2048]
    assert [
        body.get("max_tokens") or body.get("max_completion_tokens")
        for body in max_requests
    ] == [256, 4096]


@pytest.mark.asyncio
async def test_probe_does_not_expose_level_after_repeated_transient_failure() -> None:
    class _TransientMinimal(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            effort = body.get("reasoning", {}).get("effort")
            if body.get("stream") is True and effort == "minimal":
                self.requests.append(body)
                return httpx.Response(
                    429,
                    json={"error": {"message": "temporarily rate-limited upstream"}},
                )
            return super().handler(request)

    report = await _run_probes(
        _TransientMinimal(strict=False, thinking_format="openrouter_reasoning"),
        dialect_hint="openrouter",
    )

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert "minimal" not in thinking.suggests["reasoning_effort_map"]
    level_attempts = thinking.request["level_attempts"]
    minimal = next(item for item in level_attempts if item["level"] == "minimal")
    assert minimal["status"] == "inconclusive"
    assert minimal["attempt_count"] == 2
    assert "过于频繁" in minimal["reason"]


@pytest.mark.asyncio
async def test_probe_marks_mandatory_reasoning_model_unhealthy_when_all_levels_are_empty() -> None:
    class _MandatoryEmptyLevels(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            effort = body.get("reasoning", {}).get("effort")
            if effort == "none":
                self.requests.append(body)
                return httpx.Response(
                    400,
                    json={
                        "error": {
                            "message": "Reasoning is mandatory for this endpoint and cannot be disabled."
                        }
                    },
                )
            if body.get("stream") is True and effort:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"role": "assistant", "reasoning": "思考中"},
                            "finish_reason": "stop",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    report = await _run_probes(
        _MandatoryEmptyLevels(strict=False, thinking_format="openrouter_reasoning"),
        dialect_hint="openrouter",
    )

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert "reasoning_effort_map" not in thinking.suggests
    assert "chat_availability" not in thinking.suggests
    assert report.suggested_config["chat_availability"] == "available"


@pytest.mark.asyncio
async def test_probe_builds_map_for_mandatory_reasoning_subset() -> None:
    class _MandatorySubset(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            effort = body.get("reasoning", {}).get("effort")
            if effort == "none":
                self.requests.append(body)
                return httpx.Response(
                    400,
                    json={
                        "error": {
                            "message": "Reasoning is mandatory for this endpoint and cannot be disabled."
                        }
                    },
                )
            if effort in {"minimal", "max"}:
                self.requests.append(body)
                return httpx.Response(
                    400,
                    json={"error": {"message": f"unsupported effort: {effort}"}},
                )
            return super().handler(request)

    report = await _run_probes(
        _MandatorySubset(strict=False, thinking_format="openrouter_reasoning"),
        dialect_hint="openrouter",
    )

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.suggests["reasoning_effort_map"] == {
        "off": None,
        "minimal": None,
        "low": "low",
        "medium": "medium",
        "high": "high",
        "xhigh": "xhigh",
        "max": None,
    }


@pytest.mark.asyncio
async def test_probe_skips_batch_only_model_without_network_request() -> None:
    runner = ModelProbeRunner(
        base_url=GATEWAY,
        api_key="sk-test",
        model="anthropic/claude-opus-4.6:batch",
    )

    report = await runner.run()

    assert len(report.results) == 1
    assert report.results[0].status == "skip"
    assert report.results[0].suggests == {
        "supports_chat": False,
        "batch_only": True,
        "chat_availability": "unsupported",
    }


@pytest.mark.asyncio
async def test_probe_rejects_http_200_stream_without_sse_events() -> None:
    class _EmptyStreamService(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            if body.get("stream") is True:
                self.requests.append(body)
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text="",
                )
            return super().handler(request)

    report = await _run_probes(
        _EmptyStreamService(strict=False, thinking_format="openrouter_reasoning")
    )

    basic = next(item for item in report.results if item.id == "basic_completion")
    assert basic.status == "fail"
    assert "没有可用内容" in basic.conclusion
    assert basic.suggests == {"chat_availability": "unhealthy"}
    assert len(report.results) == 3


@pytest.mark.asyncio
async def test_probe_rejects_finished_stream_without_text_or_tool_calls() -> None:
    class _FinishedWithoutOutput(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            if body.get("stream") is True:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {
                                "role": "assistant",
                                "reasoning": "只有思考，没有最终回复",
                            },
                            "finish_reason": "stop",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    report = await _run_probes(
        _FinishedWithoutOutput(strict=False, thinking_format="openrouter_reasoning")
    )

    basic = next(item for item in report.results if item.id == "basic_completion")
    assert basic.status == "fail"
    assert basic.suggests == {"chat_availability": "unhealthy"}
    assert basic.response["body"]["done"] is True
    assert basic.response["body"]["has_usable_output"] is False


@pytest.mark.asyncio
async def test_probe_rejects_done_stream_without_finish_reason() -> None:
    class _DoneWithoutFinishReason(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            if body.get("stream") is True:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"role": "assistant", "content": "ok"},
                            "finish_reason": None,
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    report = await _run_probes(
        _DoneWithoutFinishReason(strict=False, thinking_format=None)
    )

    basic = next(item for item in report.results if item.id == "basic_completion")
    assert basic.status == "fail"
    assert "未正常结束" in basic.conclusion
    assert basic.suggests == {"chat_availability": "unhealthy"}
    assert basic.response["body"]["done"] is True
    assert basic.response["body"]["has_usable_output"] is True


@pytest.mark.asyncio
async def test_probe_retries_when_reasoning_exhausts_the_short_output_limit() -> None:
    class _ReasoningUsesShortLimit(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            limit = body.get("max_tokens") or body.get("max_completion_tokens")
            if body.get("stream") is True and limit == 64:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {
                                "role": "assistant",
                                "reasoning_content": "正在思考",
                            },
                            "finish_reason": "length",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    service = _ReasoningUsesShortLimit(
        strict=False, thinking_format="qwen_enable_thinking"
    )
    report = await _run_probes(service)

    basic = next(item for item in report.results if item.id == "basic_completion")
    assert basic.status == "pass"
    assert "提高回复长度后" in basic.conclusion
    basic_requests = [
        body
        for body in service.requests
        if body.get("messages")
        == [{"role": "user", "content": "Reply with the single word: ok."}]
        and body.get("stream") is True
        and body.get("stream_options") == {"include_usage": True}
    ]
    assert [body.get("max_tokens") for body in basic_requests] == [64, 512]


@pytest.mark.asyncio
async def test_probe_retries_a_length_limited_reasoning_stream_only_once() -> None:
    class _AlwaysLengthLimited(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            if body.get("stream") is True:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"reasoning_content": "仍在思考"},
                            "finish_reason": "length",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    service = _AlwaysLengthLimited(strict=False, thinking_format=None)
    report = await _run_probes(service)

    basic = next(item for item in report.results if item.id == "basic_completion")
    assert basic.status == "fail"
    assert [
        body.get("max_tokens")
        for body in service.requests
        if body.get("stream_options") == {"include_usage": True}
    ] == [64, 512]


@pytest.mark.asyncio
async def test_probe_detects_the_legacy_max_tokens_field() -> None:
    report = await _run_probes(_FakeService(strict=True, thinking_format="deepseek_thinking"))

    basic = next(item for item in report.results if item.id == "basic_completion")
    assert basic.suggests["supports_text"] is True
    max_tokens = next(item for item in report.results if item.id == "max_tokens_field")
    assert max_tokens.suggests["max_tokens_field"] == "max_tokens"


@pytest.mark.asyncio
async def test_max_tokens_field_is_verified_with_streaming() -> None:
    class _CompletionTokensFailOnlyWhenStreaming(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            if body.get("stream") is True and "max_completion_tokens" in body:
                self.requests.append(body)
                return httpx.Response(
                    400,
                    json={"error": {"message": "unsupported field for streaming"}},
                )
            return super().handler(request)

    service = _CompletionTokensFailOnlyWhenStreaming(
        strict=False, thinking_format=None
    )
    report = await _run_probes(service)

    max_tokens = next(item for item in report.results if item.id == "max_tokens_field")
    assert max_tokens.status == "pass"
    assert max_tokens.suggests["max_tokens_field"] == "max_tokens"
    completion_field_requests = [
        body for body in service.requests if "max_completion_tokens" in body
    ]
    assert completion_field_requests
    assert all(body.get("stream") is True for body in completion_field_requests)


@pytest.mark.asyncio
async def test_probe_reports_tool_call_and_continuation() -> None:
    service = _FakeService(strict=False, thinking_format=None)
    report = await _run_probes(service)

    tool_call = next(item for item in report.results if item.id == "tool_call")
    assert tool_call.status == "pass"
    continuation = next(item for item in report.results if item.id == "tool_continuation")
    assert continuation.status == "pass"
    assert all(request.get("stream") is True for request in service.requests if request.get("tools"))


@pytest.mark.asyncio
async def test_probe_checks_vision_with_streaming_request() -> None:
    service = _FakeService(strict=False, thinking_format=None)

    report = await _run_probes(service)

    vision = next(item for item in report.results if item.id == "vision")
    assert vision.status == "pass"
    image_requests = [
        request
        for request in service.requests
        if isinstance(request.get("messages", [{}])[0].get("content"), list)
    ]
    assert len(image_requests) == 1
    assert image_requests[0]["stream"] is True


@pytest.mark.asyncio
async def test_probe_retries_when_reasoning_exhausts_the_vision_output_limit() -> None:
    class _VisionReasoningUsesShortLimit(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            content = body.get("messages", [{}])[0].get("content")
            limit = body.get("max_tokens") or body.get("max_completion_tokens")
            if isinstance(content, list) and body.get("stream") is True and limit == 32:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"reasoning_content": "正在识别图片"},
                            "finish_reason": "length",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    service = _VisionReasoningUsesShortLimit(strict=False, thinking_format=None)
    report = await _run_probes(service)

    vision = next(item for item in report.results if item.id == "vision")
    assert vision.status == "pass"
    assert vision.suggests == {"supports_vision": True}
    assert "提高回复长度后" in vision.conclusion
    image_requests = [
        body
        for body in service.requests
        if isinstance(body.get("messages", [{}])[0].get("content"), list)
    ]
    assert [
        body.get("max_tokens") or body.get("max_completion_tokens")
        for body in image_requests
    ] == [32, 512]


@pytest.mark.asyncio
async def test_probe_disables_verified_thinking_for_the_vision_check() -> None:
    class _ThinkingVisionService(_FakeService):
        def _thinking_requested(self, body: dict[str, Any]) -> bool:
            template = body.get("chat_template_kwargs", {})
            return template.get("enable_thinking") is True

        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            content = body.get("messages", [{}])[0].get("content")
            template = body.get("chat_template_kwargs", {})
            if isinstance(content, list) and template.get("enable_thinking") is not False:
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"reasoning": "持续分析图片"},
                            "finish_reason": "length",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    service = _ThinkingVisionService(strict=False, thinking_format=None)
    report = await _run_probes(service, dialect_hint="sglang-qwen")

    vision = next(item for item in report.results if item.id == "vision")
    assert vision.status == "pass"
    image_requests = [
        body
        for body in service.requests
        if isinstance(body.get("messages", [{}])[0].get("content"), list)
    ]
    assert len(image_requests) == 1
    assert image_requests[0]["chat_template_kwargs"]["enable_thinking"] is False


@pytest.mark.asyncio
async def test_probe_does_not_disable_vision_after_an_inconclusive_empty_reply() -> None:
    class _EmptyVisionReply(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            content = body.get("messages", [{}])[0].get("content")
            if isinstance(content, list):
                self.requests.append(body)
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text="data: [DONE]\n\n",
                )
            return super().handler(request)

    report = await _run_probes(_EmptyVisionReply(strict=False, thinking_format=None))

    vision = next(item for item in report.results if item.id == "vision")
    assert vision.status == "warn"
    assert "暂时无法确认" in vision.conclusion
    assert "supports_vision" not in vision.suggests


@pytest.mark.asyncio
async def test_probe_accepts_chinese_color_names_for_vision() -> None:
    class _ChineseVisionReply(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            content = body.get("messages", [{}])[0].get("content")
            if isinstance(content, list):
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"content": "红色"},
                            "finish_reason": "stop",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    report = await _run_probes(_ChineseVisionReply(strict=False, thinking_format=None))

    vision = next(item for item in report.results if item.id == "vision")
    assert vision.status == "pass"
    assert vision.suggests == {"supports_vision": True}


@pytest.mark.asyncio
async def test_probe_does_not_enable_vision_for_an_incorrect_color_answer() -> None:
    class _IncorrectVisionReply(_FakeService):
        def handler(self, request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/models"):
                return super().handler(request)
            body = json.loads(request.content)
            content = body.get("messages", [{}])[0].get("content")
            if isinstance(content, list):
                self.requests.append(body)
                event = {
                    "choices": [
                        {
                            "delta": {"content": "blue"},
                            "finish_reason": "stop",
                        }
                    ]
                }
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n",
                )
            return super().handler(request)

    report = await _run_probes(
        _IncorrectVisionReply(strict=False, thinking_format=None)
    )

    vision = next(item for item in report.results if item.id == "vision")
    assert vision.status == "warn"
    assert "未正确识别" in vision.conclusion
    assert "supports_vision" not in vision.suggests


def test_dry_run_shows_the_request_without_opening_a_session(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """管理员配完参数要能直接看到实际会发出去的请求体。"""
    user_db.grant_admin("admin")
    startup = EngineConfig(model="glm-4.7", base_url=GATEWAY, api_key="sk-test")
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(
        RuntimeModelSettings(
            service_config=startup,
            auth_mode="fixed_key",
            service_overridden=True,
            model_overrides=(
                RuntimeModelOverride(
                    model_id="glm-4.7",
                    dialect="zai-glm",
                    max_tokens=4096,
                    extra_body={"proxy_flag": True},
                ),
            ),
        )
    )
    _stub_catalog(monkeypatch, "glm-4.7")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/dry-run", json={"model_id": "glm-4.7"}
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["request_body"]["model"] == "glm-4.7"
    assert payload["request_body"]["max_tokens"] == 4096
    assert payload["request_body"]["proxy_flag"] is True
    assert payload["request_body"]["thinking"] == {"type": "enabled", "clear_thinking": False}
    assert payload["decision_trace"]["dialect"] == "zai-glm"
    assert payload["decision_trace"]["matched_by"] == "explicit"


def test_dry_run_never_touches_the_network(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """预览请求体不能真的发请求：固定密钥模式下探测会产生真实计费。"""
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-fixed")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    def _explode(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("预览请求体时不应访问模型服务")

    monkeypatch.setattr("blade_agent.host.llm.config.verify_tool_call", _explode)
    monkeypatch.setattr("blade_agent.host.llm.config.detect_backend", _explode)
    monkeypatch.setattr(
        "blade_agent.host.llm.model_capabilities.fetch_model_capabilities", _explode
    )

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/dry-run", json={"model_id": "house-model"}
        )

    assert response.status_code == 200
    assert response.json()["credential"] == "平台固定密钥"


def test_dry_run_reports_the_per_user_token_mode(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-blade-x")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/dry-run", json={"model_id": "house-model"}
        )

    assert response.status_code == 200
    assert response.json()["credential"] == "当前管理员的访问令牌"


def test_probe_suite_uses_the_admin_token_in_per_user_mode(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-blade-x")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")
    monkeypatch.setattr(deps, "get_user_model_pat", lambda user_id: f"pat-{user_id}")

    seen: list[dict[str, str]] = []

    class _Runner:
        def __init__(self, **kwargs: Any) -> None:
            seen.append({"api_key": kwargs["api_key"], **kwargs["extra_headers"]})

        async def run(self) -> Any:
            from blade_agent.host.llm.probes import ProbeReport

            return ProbeReport(model="house-model", base_url=GATEWAY)

    monkeypatch.setattr(admin_model_probe, "ModelProbeRunner", _Runner)

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/probe-suite", json={"model_id": "house-model"}
        )

    assert response.status_code == 200
    assert seen == [{"api_key": "pat-admin", "X-User-ID": "admin", **build_app_identity_headers()}]
    payload = response.json()
    assert payload["credential"] == "当前管理员的访问令牌"
    assert payload["warnings"] == []


def test_probe_run_exposes_background_progress(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-fixed")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    class _Runner:
        def __init__(self, **kwargs: Any) -> None:
            self._on_progress = kwargs["on_progress"]

        async def run(self) -> Any:
            from blade_agent.host.llm.probes import ProbeReport, ProbeResult

            result = ProbeResult(
                id="connectivity",
                title="连接与访问权限",
                status="pass",
                conclusion="连接正常",
            )
            await self._on_progress(1, 9, "连接与访问权限", None)
            await self._on_progress(1, 9, "连接与访问权限", result)
            return ProbeReport(
                model="house-model", base_url=GATEWAY, results=[result]
            )

    monkeypatch.setattr(admin_model_probe, "ModelProbeRunner", _Runner)

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        created = client.post(
            "/api/admin/model-config/probe-runs", json={"model_id": "house-model"}
        )
        assert created.status_code == 202
        run_id = created.json()["id"]
        for _ in range(10):
            response = client.get(f"/api/admin/model-config/probe-runs/{run_id}")
            if response.json()["status"] == "completed":
                break

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "completed"
    assert payload["current_step"] == 1
    assert payload["completed_results"][0]["id"] == "connectivity"
    assert payload["report"]["model"] == "house-model"


def test_probe_suite_requires_a_token_in_per_user_mode(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-blade-x")
    _stub_catalog(monkeypatch, "house-model")
    monkeypatch.setattr(deps, "get_user_model_pat", lambda user_id: "")

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=RuntimeModelSettingsStore(user_db),
        startup=startup,
    ) as client:
        response = client.post(
            "/api/admin/model-config/probe-suite", json={"model_id": "house-model"}
        )

    assert response.status_code == 422
    assert "访问令牌" in response.json()["detail"]


def test_probe_suite_uses_the_platform_key_in_single_user_mode(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-fixed")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    seen: list[dict[str, Any]] = []

    class _Runner:
        def __init__(self, **kwargs: Any) -> None:
            seen.append(kwargs)

        async def run(self) -> Any:
            from blade_agent.host.llm.probes import ProbeReport

            return ProbeReport(model="house-model", base_url=GATEWAY)

    monkeypatch.setattr(admin_model_probe, "ModelProbeRunner", _Runner)

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        response = client.post(
            "/api/admin/model-config/probe-suite", json={"model_id": "house-model"}
        )

    assert response.status_code == 200
    assert seen[0]["api_key"] == "sk-fixed"
    assert seen[0]["extra_headers"] == build_app_identity_headers()
    assert response.json()["warnings"] == []


def test_model_params_are_platform_wide_not_per_user(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """方言和请求参数是"服务 + 模型"的属性，与调用者身份无关。"""
    user_db.grant_admin("admin")
    startup = EngineConfig(model="house-model", base_url=GATEWAY, api_key="sk-blade-x")
    store = RuntimeModelSettingsStore(user_db)
    _stub_catalog(monkeypatch, "house-model")

    with _client(
        user_db=user_db, engine=_engine(startup), store=store, startup=startup
    ) as client:
        client.put(
            "/api/admin/model-config/models/house-model",
            json={"model": {"id": "house-model", "dialect": "zai-glm"}},
        )

    settings = store.load_settings(startup)
    override = settings.get_override("house-model")
    assert override is not None and override.dialect == "zai-glm"
    assert settings.service_config.api_key == ""


@pytest.mark.usefixtures("offline_model_metadata")
def test_saving_many_models_does_not_probe_the_service(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """保存模型配置不应隐式触发真实服务探测。"""
    from blade_agent.host._engine_model_config import EngineModelConfigMixin

    probed: list[str] = []
    original = EngineConfig.create_profile

    def _record(self: EngineConfig, *, probe_service: bool = False) -> Any:
        if probe_service:
            probed.append(self.model)
        return original(self, probe_service=False)

    monkeypatch.setattr(EngineConfig, "create_profile", _record)

    class _Engine(EngineModelConfigMixin):
        def __init__(self) -> None:
            import threading

            self._model_config_lock = threading.RLock()
            self._session_manager = SimpleNamespace(set_default_model=lambda _model: None)
            self._chat_orchestrator = SimpleNamespace(apply_model_config=lambda **_kw: None)
            self._llm = None
            self._event_handler = None

    configs = [
        EngineConfig(model=name, base_url=GATEWAY, api_key="sk-fixed", context_window=1000)
        for name in ("model-a", "model-b", "model-c")
    ]

    _Engine().apply_model_configs(configs, default_model="model-a")

    assert probed == []


@pytest.mark.usefixtures("offline_model_metadata")
def test_engine_routes_same_provider_model_by_config_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading

    from blade_agent.host._engine_model_config import EngineModelConfigMixin

    monkeypatch.setattr(
        "blade_agent.host.llm.config.verify_tool_call", lambda *_a, **_k: True
    )
    monkeypatch.setattr(
        "blade_agent.host.llm.config.detect_backend", lambda *_a, **_k: ""
    )
    selected_defaults: list[str] = []

    class _Engine(EngineModelConfigMixin):
        def __init__(self) -> None:
            self._model_config_lock = threading.RLock()
            self._session_manager = SimpleNamespace(
                set_default_model=selected_defaults.append
            )
            self._chat_orchestrator = SimpleNamespace(
                apply_model_config=lambda **_kw: None
            )
            self._llm = None
            self._event_handler = None

    gateway = EngineConfig(
        model="shared/model",
        model_config_id="gateway::shared/model",
        base_url="https://gateway.example/v1",
        context_window=1000,
    )
    direct = EngineConfig(
        model="shared/model",
        model_config_id="direct::shared/model",
        base_url="https://direct.example/v1",
        provider_headers={"X-Provider": "direct"},
        context_window=2000,
    )
    engine = _Engine()

    engine.apply_model_configs(
        (gateway, direct),
        default_model="direct::shared/model",
        provider_baselines={
            "gateway": EngineConfig(
                base_url="https://gateway.example/v1",
                model_auth_mode="current_user",
            ),
            "direct": EngineConfig(
                base_url="https://direct.example/v1",
                api_key="direct-key",
                model_auth_mode="fixed_key",
            ),
        },
    )

    gateway_profile = engine.resolve_model_profile("gateway::shared/model")
    direct_profile = engine.resolve_model_profile("direct::shared/model")
    assert gateway_profile.model == direct_profile.model == "shared/model"
    assert gateway_profile.api_base == "https://gateway.example/v1"
    assert direct_profile.api_base == "https://direct.example/v1"
    assert direct_profile.extra_headers["X-Provider"] == "direct"
    fallback_config = engine.resolve_model_config("gateway::new/model")
    assert fallback_config.model == "new/model"
    assert fallback_config.model_config_id == "gateway::new/model"
    assert fallback_config.effective_model_auth_mode == "current_user"

    engine.apply_discovered_model_capabilities(
        ExtractedModels(
            ids=[
                "gateway::shared/model",
                "direct::shared/model",
                "gateway::new/model",
            ],
            input_modalities_by_id={
                "gateway::shared/model": ["text"],
                "direct::shared/model": ["text", "image"],
                "gateway::new/model": ["text", "image"],
            },
            context_window_by_id={"gateway::new/model": 32000},
        )
    )
    assert engine.resolve_model_profile("direct::shared/model").supports_vision is True
    assert (
        engine.resolve_model_profile("direct::shared/model").model_capabilities_resolved
        is True
    )
    discovered = engine.resolve_model_profile("gateway::new/model")
    assert discovered.model == "new/model"
    assert discovered.config_id == "gateway::new/model"
    assert discovered.api_base == "https://gateway.example/v1"
    assert discovered.model_auth_mode == "current_user"
    assert discovered.supports_vision is True
    assert discovered.context_window == 32000
    assert selected_defaults == ["direct::shared/model"]


@pytest.mark.usefixtures("offline_model_metadata")
def test_unconfigured_model_does_not_inherit_the_default_model_parameters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """中转站下挂多个家族的模型：没单独配的模型不能借用默认模型的方言。"""
    import threading

    from blade_agent.host._engine_model_config import EngineModelConfigMixin
    from blade_agent.host.llm.model_capabilities import ExtractedModels

    monkeypatch.setattr("blade_agent.host.llm.config.verify_tool_call", lambda *_a, **_k: True)
    monkeypatch.setattr("blade_agent.host.llm.config.detect_backend", lambda *_a, **_k: "")

    class _Engine(EngineModelConfigMixin):
        def __init__(self) -> None:
            self._model_config_lock = threading.RLock()
            self._session_manager = SimpleNamespace(set_default_model=lambda _m: None)
            self._chat_orchestrator = SimpleNamespace(apply_model_config=lambda **_kw: None)
            self._llm = None
            self._event_handler = None

    service = EngineConfig(base_url=GATEWAY, api_key="sk-fixed", context_window=1000)
    glm = merge_model_config(
        service,
        {
            "model": "glm-4.7",
            "dialect": "zai-glm",
            "max_tokens": 8192,
            "extra_body": {"glm_only": True},
        },
    )

    engine = _Engine()
    engine.apply_model_configs((glm,), default_model="glm-4.7", service_config=service)

    engine.apply_discovered_model_capabilities(
        ExtractedModels(ids=["glm-4.7", "deepseek-chat"])
    )

    configured = engine.resolve_model_profile("glm-4.7")
    assert configured.dialect == "zai-glm"
    assert configured.extra_body == {"glm_only": True}

    for unconfigured in (
        engine.resolve_model_profile("deepseek-chat"),
        engine.resolve_model_profile("brand-new-model"),
    ):
        assert unconfigured.dialect == "auto"
        from blade_agent.host.llm.config import DEFAULT_MAX_OUTPUT_TOKENS

        assert unconfigured.max_tokens == DEFAULT_MAX_OUTPUT_TOKENS
        assert unconfigured.max_tokens != configured.max_tokens
        assert unconfigured.extra_body == {}
        assert unconfigured.api_base == GATEWAY
        assert unconfigured.api_key == "sk-fixed"


@pytest.mark.asyncio
async def test_thinking_format_needs_control_not_just_correlation() -> None:
    """模型默认就在思考时，"返回了推理"对每种格式都成立，必须看关不关得掉。

    真实中转站上实测：7 种格式全部返回推理内容，只有一种真正控制得住。
    """

    class _AlwaysThinking(_FakeService):
        def _thinking_requested(self, body: dict[str, Any]) -> bool:
            return body.get("reasoning_effort") != "none"

    report = await _run_probes(_AlwaysThinking(strict=False, thinking_format=None))

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.status == "pass"
    assert thinking.suggests["thinking_request_format"] == "openai_reasoning_effort"
    assert report.suggested_config["supports_reasoning"] is True
    assert report.suggested_dialect == "openai-reasoning"
    assert "靠关掉后推理是否消失验证" in thinking.detail
    attempts = thinking.request["attempts"]
    assert sum(1 for item in attempts if item["reasoning_returned"]) > 1


@pytest.mark.asyncio
async def test_no_format_controls_thinking_is_reported_honestly() -> None:
    class _Uncontrollable(_FakeService):
        def _thinking_requested(self, _body: dict[str, Any]) -> bool:
            return True

    report = await _run_probes(_Uncontrollable(strict=False, thinking_format=None))

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert thinking.status == "warn"
    assert "没有一种格式能关掉它" in thinking.conclusion
    assert thinking.suggests["supports_reasoning"] is True


@pytest.mark.asyncio
async def test_thinking_probe_keeps_reasoning_unknown_when_output_is_not_observed() -> None:
    class _NeverThinking(_FakeService):
        def _thinking_requested(self, _body: dict[str, Any]) -> bool:
            return False

    report = await _run_probes(_NeverThinking(strict=False, thinking_format=None))

    thinking = next(item for item in report.results if item.id == "thinking_format")
    assert "supports_reasoning" not in thinking.suggests
    assert "supports_reasoning" not in report.suggested_config


@pytest.mark.asyncio
async def test_reasoning_replay_is_only_claimed_when_proven() -> None:
    """续轮不带推理也能通过，就不能声称"必须回放"。"""
    report = await _run_probes(_FakeService(strict=False, thinking_format="zai_thinking"))

    continuation = next(item for item in report.results if item.id == "tool_continuation")
    assert continuation.suggests["requires_reasoning_replay"] is False


@pytest.mark.asyncio
async def test_dialect_hint_is_tried_first_but_evidence_decides() -> None:
    """规则表的猜测只影响试探顺序，控制力验证才决定结果。"""

    class _OnlyZaiControls(_FakeService):
        def _thinking_requested(self, body: dict[str, Any]) -> bool:
            thinking = body.get("thinking") or {}
            return thinking.get("clear_thinking") is False

    service = _OnlyZaiControls(strict=False, thinking_format=None)
    report = await _run_probes(service, dialect_hint="zai-glm")
    assert report.suggested_dialect == "zai-glm"
    attempts = next(
        item for item in report.results if item.id == "thinking_format"
    ).request["attempts"]
    assert attempts[0]["dialect"] == "zai-glm"

    wrong = await _run_probes(
        _OnlyZaiControls(strict=False, thinking_format=None), dialect_hint="deepseek-official"
    )
    assert wrong.suggested_dialect == "zai-glm"


@pytest.mark.asyncio
@pytest.mark.parametrize("ignore_legacy", [False, True], ids=["legacy-enforced", "both-ignored"])
async def test_token_probe_rejects_silently_ignored_limits(ignore_legacy):
    class IgnoreLimits(_FakeService):
        def handler(self, request):
            response = super().handler(request)
            if request.url.path.endswith("/models"):
                return response
            body = json.loads(request.content)
            if not body.get("stream"):
                return httpx.Response(400, json={"error": "streaming only"})
            if body.get("stream") and ("max_completion_tokens" in body or ignore_legacy):
                return httpx.Response(200, headers={"content-type": "text/event-stream"},
                    text=response.text.replace('"finish_reason": "length"', '"finish_reason": "stop"'))
            return response

    report = await _run_probes(IgnoreLimits(strict=False, thinking_format=None))
    result = next(item for item in report.results if item.id == "max_tokens_field")
    if ignore_legacy:
        assert result.status == "warn"
        assert "max_tokens_field" not in result.suggests
    else:
        assert result.status == "pass"
        assert result.suggests == {"max_tokens_field": "max_tokens"}


@pytest.mark.asyncio
async def test_token_probe_accepts_reasoning_only_truncation():
    class ReasoningOnly(_FakeService):
        def handler(self, request):
            response = super().handler(request)
            if request.url.path.endswith("/models"):
                return response
            body = json.loads(request.content)
            if 16 in (body.get("max_tokens"), body.get("max_completion_tokens")):
                event = {"choices": [{"delta": {"reasoning_content": "thinking"}, "finish_reason": "length"}]}
                return httpx.Response(200, headers={"content-type": "text/event-stream"},
                    text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n\n")
            return response

    report = await _run_probes(ReasoningOnly(strict=False, thinking_format=None))
    result = next(item for item in report.results if item.id == "max_tokens_field")
    assert result.status == "pass"
    assert result.suggests == {"max_tokens_field": "max_completion_tokens"}
