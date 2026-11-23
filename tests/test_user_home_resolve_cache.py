"""用户文件目录解析的负缓存行为（#1232）。

成功结果由 SessionManager.register_user_home() 缓存（唯一来源）；这里只验证
本模块对“解析失败”的短时负缓存，避免每个文件请求都重打 blade-os。
"""

from __future__ import annotations

from types import SimpleNamespace

import blade_agent.host._engine_runtime as rt
import httpx
import pytest


def test_failure_is_negatively_cached(monkeypatch):
    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://blade-os")
    rt._user_home_fail_cache.clear()
    calls: list[str] = []

    def fake(user_id, base_url, service_token):
        calls.append(user_id)
        return None

    monkeypatch.setattr(rt, "_resolve_user_home_uncached", fake)
    session = SimpleNamespace(user_id="u1")

    with pytest.raises(rt.UserHomeUnavailableError):
        rt._resolve_user_home_host_path(session)
    with pytest.raises(rt.UserHomeUnavailableError):
        rt._resolve_user_home_host_path(session)
    assert calls == ["u1"]


def test_success_is_not_negatively_cached(monkeypatch, tmp_path):
    """成功不进本模块缓存（正结果归 SessionManager），且清掉遗留的失败标记。"""
    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://blade-os")
    rt._user_home_fail_cache.clear()
    rt._user_home_fail_cache["u2"] = 0.0

    monkeypatch.setattr(rt, "_resolve_user_home_uncached", lambda *a: tmp_path)
    session = SimpleNamespace(user_id="u2")

    assert rt._resolve_user_home_host_path(session) == tmp_path
    assert "u2" not in rt._user_home_fail_cache


def test_no_base_url_returns_none_without_resolving(monkeypatch):
    monkeypatch.delenv("BLADE_SERVICE_OS_URL", raising=False)
    monkeypatch.delenv("BLADE_SERVICE_OS_URL", raising=False)
    rt._user_home_fail_cache.clear()
    called = False

    def fake(*args):
        nonlocal called
        called = True
        return None

    monkeypatch.setattr(rt, "_resolve_user_home_uncached", fake)
    assert rt._resolve_user_home_host_path(SimpleNamespace(user_id="u3")) is None
    assert called is False


def test_transient_not_found_is_retried(monkeypatch, tmp_path):
    responses = [
        SimpleNamespace(status_code=404),
        SimpleNamespace(status_code=404),
        SimpleNamespace(status_code=200, json=lambda: {"user_id": 7}),
    ]
    sleeps: list[float] = []

    class FakeClient:
        def get(self, _path, *, params):
            return responses.pop(0)

    user_home = tmp_path / "7"
    user_home.mkdir()
    monkeypatch.setattr(rt, "_DEFAULT_USER_FILES_ROOT", str(tmp_path))
    monkeypatch.setattr(rt, "_blade_os_http_client", lambda *_args: FakeClient())
    monkeypatch.setattr(rt.time, "sleep", sleeps.append)

    assert rt._resolve_user_home_uncached("u4", "http://blade-os", "") == user_home
    assert sleeps == list(rt._USER_HOME_RETRY_DELAYS)


def test_ba_local_id_resolves_os_home_by_oauth_subject(monkeypatch, tmp_path):
    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://blade-os")
    rt._user_home_fail_cache.clear()
    subjects = []
    engine = rt.EngineRuntimeMixin()
    engine.set_sandbox_subject_resolver(
        lambda local_id: subjects.append(local_id) or "oauth-sub"
    )
    monkeypatch.setattr(
        rt, "_resolve_user_home_uncached",
        lambda subject, *_: tmp_path if subject == "oauth-sub" else None,
    )

    assert engine._resolve_user_home_host_path(SimpleNamespace(user_id="ba-local")) == tmp_path
    assert engine._sandbox_subject_for_user("ba-local") == "oauth-sub"
    assert subjects == ["ba-local"]


def test_bss_user_home_requires_os_and_oauth_binding(monkeypatch):
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "localhost:9090")
    monkeypatch.delenv("BLADE_SERVICE_OS_URL", raising=False)
    engine = rt.EngineRuntimeMixin()
    engine.set_sandbox_subject_resolver(lambda _: None)
    with pytest.raises(rt.UserHomeUnavailableError, match="BLADE_SERVICE_OS_URL"):
        engine._resolve_user_home_host_path(SimpleNamespace(user_id="ba-local"))

    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://blade-os")
    with pytest.raises(rt.UserHomeUnavailableError, match="OAuth 绑定"):
        engine._resolve_user_home_host_path(SimpleNamespace(user_id="ba-local"))


@pytest.mark.parametrize("failure", [httpx.ReadTimeout("slow"), httpx.Response(503)])
def test_upstream_failure_is_not_retried(monkeypatch, failure):
    calls = []

    def get(path, *, params):
        calls.append((path, params))
        if isinstance(failure, Exception):
            raise failure
        return failure

    monkeypatch.setattr(rt, "_blade_os_http_client", lambda *_: SimpleNamespace(get=get))

    assert rt._resolve_user_home_uncached("subject", "http://blade-os", "") is None
    assert calls == [("/api/v1/internal/resolve-user", {"sub": "subject"})]
