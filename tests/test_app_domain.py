from __future__ import annotations

import pytest

from blade_agent.host import app_domain


def test_app_domain_unset_is_none(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    assert app_domain.app_domain() is None
    assert app_domain.sandbox_port_url(3000, "s1") is None
    assert app_domain.published_app_url("我的应用", "k3m9x2ab") is None


def test_app_domain_normalizes_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "  App.Localhost.  ")
    assert app_domain.app_domain() == "app.localhost"


def test_sandbox_port_url_uses_test_label(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    assert (
        app_domain.sandbox_port_url(3000, "0312-0747-2vfg")
        == "http://3000-0312-0747-2vfg-test.app.localhost"
    )


def test_published_app_url_slugs_decorative_name(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    # 英文名转 slug
    assert (
        app_domain.published_app_url("My Cool App!", "k3m9x2ab")
        == "http://my-cool-app-k3m9x2ab.app.localhost"
    )
    # 全中文名 slug 为空 → 回退 app(路由只认 short_id,前缀只是装饰)
    assert (
        app_domain.published_app_url("我的应用", "k3m9x2ab")
        == "http://app-k3m9x2ab.app.localhost"
    )


def test_published_app_url_requires_short_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    assert app_domain.published_app_url("app", "") is None
