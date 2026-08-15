"""Sentry 过滤：已知噪声丢弃，同类错误按小时封顶，真崩溃放行。"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from starlette.websockets import WebSocketDisconnect

from blade_agent.server.sentry_filter import (
    HOURLY_CAP,
    before_send,
    event_fingerprint,
    reset_sentry_caps_for_tests,
)


@pytest.fixture(autouse=True)
def _reset_caps() -> None:
    reset_sentry_caps_for_tests()


def _event(exc: BaseException | None = None, *, message: str = "", logger: str = "") -> tuple[dict, dict]:
    event: dict = {}
    hint: dict = {}
    if exc is not None:
        event["exception"] = {
            "values": [{"type": type(exc).__name__, "value": str(exc)}],
        }
        hint["exc_info"] = (type(exc), exc, None)
    if message:
        event["message"] = message
    if logger:
        event["logger"] = logger
    return event, hint


def test_ignores_websocket_disconnect() -> None:
    event, hint = _event(WebSocketDisconnect())
    assert before_send(event, hint) is None


def test_ignores_browserd_unreachable() -> None:
    event, hint = _event(HTTPException(502, "browserd 不可达: connection refused"))
    assert before_send(event, hint) is None


def test_ignores_missing_request_handler() -> None:
    event, hint = _event(RuntimeError("Missing requestHandler or method: foo"))
    assert before_send(event, hint) is None


def test_caps_unknown_errors_per_hour() -> None:
    kept = 0
    for _ in range(HOURLY_CAP + 5):
        event, hint = _event(RuntimeError("xxx 未就绪"))
        if before_send(event, hint) is not None:
            kept += 1
    assert kept == HOURLY_CAP


def test_different_errors_have_separate_caps() -> None:
    first_kept = 0
    second_kept = 0
    for _ in range(HOURLY_CAP):
        event, hint = _event(RuntimeError("alpha 失败"))
        if before_send(event, hint) is not None:
            first_kept += 1
    for _ in range(3):
        event, hint = _event(ValueError("beta 失败"))
        if before_send(event, hint) is not None:
            second_kept += 1
    assert first_kept == HOURLY_CAP
    assert second_kept == 3


def test_real_crash_is_not_blacklisted() -> None:
    event, hint = _event(RuntimeError("unexpected KeyError in session store"))
    assert before_send(event, hint) is event


def test_non_browser_502_is_not_blacklisted() -> None:
    """远端 solution / API key 这类 502 仍要进 Sentry，只靠小时封顶挡刷。"""
    event, hint = _event(HTTPException(502, "Failed to request skill registry"))
    assert before_send(event, hint) is event


def test_fingerprint_groups_detail_suffix() -> None:
    left, left_hint = _event(HTTPException(502, "网关超时: host-a"))
    right, right_hint = _event(HTTPException(502, "网关超时: host-b"))
    assert event_fingerprint(left, left_hint) == event_fingerprint(right, right_hint)
    assert event_fingerprint(left, left_hint) == "HTTPException:网关超时"


def test_hourly_cap_sweeps_unrelated_expired_buckets() -> None:
    from blade_agent.server.sentry_filter import _HourlyCap

    cap = _HourlyCap(limit=2, window_sec=10)
    assert cap.allow("old", 0.0) is True
    assert "old" in cap._hits
    assert cap.allow("new", 61.0) is True
    assert "old" not in cap._hits
    assert "new" in cap._hits


def test_hourly_cap_allows_same_error_after_window(monkeypatch) -> None:
    clock = {"now": 0.0}
    monkeypatch.setattr("blade_agent.server.sentry_filter._now", lambda: clock["now"])
    kept = 0
    for _ in range(HOURLY_CAP):
        event, hint = _event(RuntimeError("alpha 失败"))
        if before_send(event, hint) is not None:
            kept += 1
    event, hint = _event(RuntimeError("alpha 失败"))
    assert kept == HOURLY_CAP
    assert before_send(event, hint) is None
    clock["now"] = 3601.0
    event, hint = _event(RuntimeError("alpha 失败"))
    assert before_send(event, hint) is event


def test_fingerprint_keeps_http_exception_details_apart() -> None:
    left, left_hint = _event(HTTPException(502, "Failed to request skill registry"))
    right, right_hint = _event(HTTPException(502, "User configuration token unavailable"))
    assert event_fingerprint(left, left_hint) == "HTTPException:Failed to request skill registry"
    assert event_fingerprint(right, right_hint) == "HTTPException:User configuration token unavailable"


def _stub_sentry(monkeypatch) -> dict[str, object]:
    captured: dict[str, object] = {}

    class _IdleClient:
        def is_active(self) -> bool:
            return False

    class _Scope:
        def set_client(self, client):
            captured["client"] = client

    class _Starlette:
        def __init__(self, **kwargs):
            captured["starlette_kwargs"] = kwargs

    class _FastApi:
        def __init__(self, **kwargs):
            captured["fastapi_kwargs"] = kwargs

    monkeypatch.setattr("sentry_sdk.init", lambda **kwargs: captured.update(kwargs))
    monkeypatch.setattr("sentry_sdk.set_tag", lambda key, value: captured.__setitem__(f"tag:{key}", value))
    monkeypatch.setattr("sentry_sdk.get_client", lambda: _IdleClient())
    monkeypatch.setattr("sentry_sdk.get_global_scope", lambda: _Scope())
    monkeypatch.setitem(
        __import__("sys").modules,
        "sentry_sdk.integrations.fastapi",
        SimpleNamespace(FastApiIntegration=_FastApi),
    )
    monkeypatch.setitem(
        __import__("sys").modules,
        "sentry_sdk.integrations.starlette",
        SimpleNamespace(StarletteIntegration=_Starlette),
    )
    return captured


def test_init_sentry_sets_release_from_env_version(monkeypatch) -> None:
    captured = _stub_sentry(monkeypatch)
    monkeypatch.setenv("BLADE_AGENT_VERSION", "v1.2.3")
    monkeypatch.delenv("SENTRY_ENVIRONMENT", raising=False)

    from blade_agent.server.sentry_filter import init_sentry

    init_sentry("https://key@example.invalid/1")
    assert captured["release"] == "v1.2.3"
    assert captured["environment"] == "production"
    assert captured["tag:blade.version"] == "v1.2.3"
    # 探测类失败已经改成 JSONResponse，不再靠全局排除 502/503，
    # 否则 solutions / api_keys 这类真故障也会进不了 Sentry。
    assert captured["starlette_kwargs"] == {}
    assert captured["fastapi_kwargs"] == {}


def test_sentry_environment_prefers_configured_value(monkeypatch) -> None:
    from blade_agent.server.sentry_filter import sentry_environment

    monkeypatch.setenv("SENTRY_ENVIRONMENT", "staging")
    assert sentry_environment("v1.2.3") == "staging"
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "")
    assert sentry_environment("development") == "development"
    assert sentry_environment("v1.2.3") == "production"
    assert sentry_environment("v1.2.3", configured="preview") == "preview"


def test_validate_sentry_dsn_rejects_garbage() -> None:
    from blade_agent.server.sentry_filter import validate_sentry_dsn

    assert validate_sentry_dsn("") == ""
    assert validate_sentry_dsn("https://abc@example.invalid/1") == "https://abc@example.invalid/1"
    try:
        validate_sentry_dsn("not-a-dsn")
    except ValueError as exc:
        assert "DSN" in str(exc)
    else:
        raise AssertionError("invalid DSN should fail")


def test_init_sentry_falls_back_when_version_env_is_blank(monkeypatch) -> None:
    captured = _stub_sentry(monkeypatch)
    monkeypatch.setenv("BLADE_AGENT_VERSION", "   ")
    monkeypatch.delenv("SENTRY_ENVIRONMENT", raising=False)
    monkeypatch.setattr("blade_agent.server.sentry_filter.server_version", lambda: "development")

    from blade_agent.server.sentry_filter import init_sentry

    init_sentry("https://key@example.invalid/1")
    assert captured["release"] == "development"
    assert captured["environment"] == "development"


def test_apply_sentry_settings_closes_client_when_dsn_cleared(monkeypatch) -> None:
    closed: list[float] = []

    class _Client:
        def is_active(self) -> bool:
            return True

        def close(self, timeout: float) -> None:
            closed.append(timeout)

    class _Scope:
        def set_client(self, client):
            captured["client"] = client

    captured: dict[str, object] = {}
    monkeypatch.setattr("sentry_sdk.get_client", lambda: _Client())
    monkeypatch.setattr("sentry_sdk.get_global_scope", lambda: _Scope())
    from blade_agent.server.sentry_filter import apply_sentry_settings

    apply_sentry_settings("", "prod")
    assert closed == [2.0]
    assert captured["client"] is None


def test_apply_sentry_settings_closes_old_client_before_reinit(monkeypatch) -> None:
    closed: list[float] = []
    captured: dict[str, object] = {}

    class _OldClient:
        def is_active(self) -> bool:
            return True

        def close(self, timeout: float) -> None:
            closed.append(timeout)

    class _Scope:
        def set_client(self, client):
            captured["client"] = client

    monkeypatch.setattr("sentry_sdk.get_client", lambda: _OldClient())
    monkeypatch.setattr("sentry_sdk.get_global_scope", lambda: _Scope())
    monkeypatch.setattr("sentry_sdk.init", lambda **kwargs: captured.update(kwargs))
    monkeypatch.setattr("sentry_sdk.set_tag", lambda key, value: captured.__setitem__(f"tag:{key}", value))
    monkeypatch.setitem(
        __import__("sys").modules,
        "sentry_sdk.integrations.fastapi",
        SimpleNamespace(FastApiIntegration=lambda: None),
    )
    monkeypatch.setitem(
        __import__("sys").modules,
        "sentry_sdk.integrations.starlette",
        SimpleNamespace(StarletteIntegration=lambda: None),
    )
    from blade_agent.server.sentry_filter import apply_sentry_settings

    apply_sentry_settings("https://key@example.invalid/1", "prod")
    assert closed == [2.0]
    assert captured["dsn"] == "https://key@example.invalid/1"
    assert captured["environment"] == "prod"


def test_apply_sentry_settings_resets_caps(monkeypatch) -> None:
    from blade_agent.server.sentry_filter import HOURLY_CAP, apply_sentry_settings, before_send

    for _ in range(HOURLY_CAP):
        event, hint = _event(RuntimeError("alpha 失败"))
        assert before_send(event, hint) is event
    event, hint = _event(RuntimeError("alpha 失败"))
    assert before_send(event, hint) is None

    monkeypatch.setattr("sentry_sdk.get_client", lambda: SimpleNamespace(is_active=lambda: False))
    monkeypatch.setattr("sentry_sdk.get_global_scope", lambda: SimpleNamespace(set_client=lambda _c: None))
    monkeypatch.setattr("sentry_sdk.init", lambda **kwargs: None)
    monkeypatch.setattr("sentry_sdk.set_tag", lambda *_args, **_kwargs: None)
    apply_sentry_settings("https://key@example.invalid/1", "prod")
    event, hint = _event(RuntimeError("alpha 失败"))
    assert before_send(event, hint) is event
