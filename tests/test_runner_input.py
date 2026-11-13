"""Business preparation remains short, owner-independent and off the event loop."""
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
import threading
import json

import pytest
from fastapi import HTTPException

from blade_agent.server import deps
from blade_agent.server.model_catalog import EffectiveModel, EffectiveModelCatalog
from blade_agent.server.runner_input import QueueInputLookup, prepare_queue_input
from blade_agent.server.routes import app_cli


@pytest.mark.asyncio
@pytest.mark.parametrize("headless", [False, True])
async def test_queue_preparation_preserves_context_and_does_not_deliver(monkeypatch, tmp_path, headless):
    event_thread = threading.get_ident()
    session = SimpleNamespace(user_id="u", model=None, shared=False)
    def get_session(sid):
        assert threading.get_ident() != event_thread
        return session if sid == "s1" else None
    engine = SimpleNamespace(get_session=get_session, ensure_user_home_async=AsyncMock())
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    @asynccontextmanager
    async def lock(_):
        yield
    monkeypatch.setattr(app_cli, "app_cli_state_lock", lock)
    monkeypatch.setattr(app_cli, "reconcile_app_background_refs", AsyncMock())
    def runtime(*_):
        assert threading.get_ident() != event_thread
        return {"command": "business", "APP_TOKEN": "private"}
    monkeypatch.setattr(app_cli, "get_app_cli_runtime", runtime)
    state = tmp_path / "s1"
    monkeypatch.setattr(app_cli, "_session_paths", lambda *_: (state, "/runtime/s1"))
    retained_text, stale_text = "{}", '{"old":true}'
    retained_id, stale_id = map(app_cli.app_context_snapshot_id, (retained_text, stale_text))
    app_cli.write_app_context(engine, "s1", retained_id, retained_text)
    app_cli.write_app_context(engine, "s1", stale_id, stale_text, {retained_id})
    task_dir = state / "bg_logs" / "bg-keep"
    task_dir.mkdir(parents=True)
    (task_dir / "meta.json").write_text(json.dumps({"app_resources": {"context_snapshot_id": retained_id}}))
    lookup = QueueInputLookup(session_id="s1", user_id="u", command_id="queue-1", client_request_id="request-1", message="你好", options={"headless": headless, "thinking_override": False, "context_attachments": [{"id": "a", "label": "a", "content": "facts", "data": {"n": 9007199254740993}}]})
    result = await prepare_queue_input(lookup)
    assert (state / "app-cli" / "contexts" / f"{retained_id}.json").exists()
    assert not (state / "app-cli" / "contexts" / f"{stale_id}.json").exists()
    assert result["input"]["command_id"] == "queue-1"
    assert result["input"]["client_request_id"] == "request-1"
    assert result["input"]["headless"] is headless
    assert result["input"]["thinking_override"] is False
    assert result["input"]["context_attachments"][0]["data"]["n"] == 9007199254740993
    assert result["runtime_env"] == {"APP_TOKEN": "private"}
    assert "business" in result["input"]["app_runtime_note"]
    engine.ensure_user_home_async.assert_awaited_once_with("u")
    with pytest.raises(HTTPException) as error:
        await prepare_queue_input(lookup.model_copy(update={"user_id": "other"}))
    assert error.value.status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ('requested', 'bound', 'available', 'expected'),
    [
        ('flash', 'provider-a::flash', True, 'provider-a::flash'),
        ('provider-a::flash', 'provider-a::flash', True, 'provider-a::flash'),
        ('flash', 'provider-a::flash', False, None),
        ('other', 'provider-a::flash', True, None),
        ('provider-b::flash', 'provider-a::flash', True, 'provider-b::flash'),
        ('provider-c::flash', 'provider-a::flash', True, None),
        ('flash', None, True, None),
        ('flash', 'provider-a::flash', True, 'flash'),
    ],
    ids=['wire-name', 'qualified', 'unavailable', 'different-model', 'explicit-provider', 'unknown-provider', 'unbound', 'exact-default-id'],
)
async def test_queue_model_recovery_keeps_session_provider_and_request(
    monkeypatch, requested, bound, available, expected,
):
    session = SimpleNamespace(user_id='u', model=bound, shared=False)
    engine = SimpleNamespace(
        get_session=lambda _: session, ensure_user_home_async=AsyncMock(),
        apply_discovered_model_capabilities=lambda _: None,
    )
    monkeypatch.setattr(deps, 'get_engine', lambda: engine)
    checked = []
    event_thread = threading.get_ident()

    models = [
        EffectiveModel(id='provider-a::flash', model_id='flash', enabled=available),
        EffectiveModel(id='provider-b::flash', model_id='flash'),
    ]
    if expected == 'flash':
        models.append(EffectiveModel(id='flash'))
    catalog = EffectiveModelCatalog(models=tuple(models))

    def effective_catalog(user):
        assert threading.get_ident() != event_thread
        assert user == 'u'
        checked.append(user)
        return None, catalog

    monkeypatch.setattr(deps, '_get_effective_model_catalog', effective_catalog)

    @asynccontextmanager
    async def lock(_):
        yield

    monkeypatch.setattr(app_cli, 'app_cli_state_lock', lock)
    monkeypatch.setattr(app_cli, 'reconcile_app_background_refs', AsyncMock())
    monkeypatch.setattr(app_cli, 'get_app_cli_runtime', lambda *_: {})
    monkeypatch.setattr(app_cli, 'prepare_app_context', lambda *_: None)
    engine.update_session_model = lambda sid, model: setattr(session, 'model', model)
    monkeypatch.setattr(deps, 'get_socketio_server', lambda: SimpleNamespace(emit=AsyncMock()))
    redis = SimpleNamespace(publish=AsyncMock())
    monkeypatch.setattr(deps, 'get_runner_redis', lambda: redis)
    lookup = QueueInputLookup(
        session_id='s1', user_id='u', command_id='queue-1',
        client_request_id='request-1', message='continue my work',
        options={'model': requested},
    )
    if expected is None:
        with pytest.raises(HTTPException) as error:
            await prepare_queue_input(lookup)
        assert error.value.status_code == 422
        assert '当前不可用，请重新选择' in error.value.detail
    else:
        # Retrying the durable receipt keeps its request, content and binding.
        for _ in range(2):
            result = await prepare_queue_input(lookup)
            assert result['input']['model_override'] == expected
            assert result['input']['command_id'] == 'queue-1'
            assert result['input']['client_request_id'] == 'request-1'
            assert result['input']['message'] == 'continue my work'
        assert checked == ['u', 'u']
        if expected == bound:
            redis.publish.assert_not_awaited()
    assert lookup.options.model == requested
