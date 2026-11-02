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
    assert app_domain.app_scheme() == "http"


def test_app_domain_accepts_https_url_config(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", " https://App.Example.com/ ")
    assert app_domain.app_domain() == "app.example.com"
    assert app_domain.app_scheme() == "https"
    assert (
        app_domain.sandbox_port_url(3000, "0312-0747-2vfg")
        == "https://3000-0312-0747-2vfg-test.app.example.com"
    )
    assert (
        app_domain.published_app_url("My Cool App!", "k3m9x2ab")
        == "https://my-cool-app-k3m9x2ab.app.example.com"
    )
    assert (
        app_domain.sandbox_port_from_host("3000-0312-0747-2vfg-test.app.example.com")
        == 3000
    )


def test_sandbox_port_url_uses_test_label(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    assert (
        app_domain.sandbox_port_url(3000, "0312-0747-2vfg")
        == "http://3000-0312-0747-2vfg-test.app.localhost"
    )
    assert (
        app_domain.sandbox_port_preview_url(3000, "0312-0747-2vfg", "/docs/index.html?compact=1#top")
        == "http://3000-0312-0747-2vfg-test.app.localhost/docs/index.html?compact=1#top"
    )
    assert app_domain.is_sandbox_port_gateway_url(
        "http://3000-0312-0747-2vfg-test.app.localhost/docs/index.html"
    )
    assert not app_domain.is_sandbox_port_gateway_url("http://{HOST}:3000/docs")
    assert not app_domain.is_sandbox_port_gateway_url("http://box:3000/docs")


def test_sandbox_port_preview_url_without_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    assert (
        app_domain.sandbox_port_preview_url(3000, "s1", "/docs/index.html")
        == "http://{HOST}:3000/docs/index.html"
    )


def test_published_app_url_slugs_decorative_name(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    assert (
        app_domain.published_app_url("My Cool App!", "k3m9x2ab")
        == "http://my-cool-app-k3m9x2ab.app.localhost"
    )
    assert (
        app_domain.published_app_url("我的应用", "k3m9x2ab")
        == "http://k3m9x2ab.app.localhost"
    )


def test_published_app_url_requires_short_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    assert app_domain.published_app_url("app", "") is None


def test_sandbox_port_from_host_roundtrips(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost:81")
    assert (
        app_domain.sandbox_port_from_host("21000-2026-0818-0350-gm5p58zq-test.app.localhost")
        == 21000
    )


def test_sandbox_port_from_host_rejects_non_matching(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost:81")
    assert app_domain.sandbox_port_from_host("my-app-k3m9x2ab.app.localhost") is None
    assert app_domain.sandbox_port_from_host("21000-s-test.other.localhost") is None
    assert app_domain.sandbox_port_from_host("abc-s-test.app.localhost") is None


def test_sandbox_port_from_host_none_without_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    assert app_domain.sandbox_port_from_host("21000-s-test.app.localhost") is None


def test_is_app_host(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "https://apps.example.com:81/")
    assert app_domain.is_app_host("3000-s1-test.apps.example.com")
    assert app_domain.is_app_host("My-App-K3M9X2AB.apps.example.com.")
    assert app_domain.is_app_host("k3m9x2ab.apps.example.com")
    assert not app_domain.is_app_host("apps.example.com")
    assert not app_domain.is_app_host("agent.example.com")
    assert not app_domain.is_app_host("evil-apps.example.com")
    assert not app_domain.is_app_host("")


def test_platform_services_share_the_app_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """BLADE_APP_DOMAIN 就是整个环境的根域时,固定服务子域仍然是平台站。

    判据是应用地址的形态,不是"挂在这个域下面就算"——否则 agent 主站会被规则二把
    /api/auth/providers 403 掉,整个环境登不上。
    """
    monkeypatch.setenv("BLADE_APP_DOMAIN", "https://dev003.example.com")
    for name in ("agent", "os", "hub", "oauth", "gitea", "llm"):
        assert not app_domain.is_app_host(f"{name}.dev003.example.com"), name
    assert not app_domain.is_app_host("dev003.example.com")
    assert app_domain.is_app_host("21070-2026-0920-0717-abc-test.dev003.example.com")
    assert app_domain.is_app_host("app-chronometer-0tle0pkc.dev003.example.com")
    assert app_domain.is_app_host("0tle0pkc.dev003.example.com")


def test_platform_staging_host_is_not_a_sandbox(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``-test`` 结尾不等于沙盒:沙盒标签必须是 ``{port}-{session_id}-test``。

    否则 agent-test 这类平台自己的测试站会被当成应用,登录接口照样 403。
    """
    monkeypatch.setenv("BLADE_APP_DOMAIN", "https://dev003.example.com")
    assert not app_domain.is_app_host("agent-test.dev003.example.com")
    assert not app_domain.is_app_host("hub-test.dev003.example.com")
    assert not app_domain.is_app_host("test.dev003.example.com")
    assert not app_domain.is_app_host("99999-s1-test.dev003.example.com")
    assert app_domain.is_app_host("21070-s1-test.dev003.example.com")
    assert app_domain.is_app_host("1-s1-test.dev003.example.com")


def test_is_app_host_only_looks_at_leftmost_label(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """多级子域下只看最左标签:nginx 也是按最左标签转发的。"""
    monkeypatch.setenv("BLADE_APP_DOMAIN", "example.com")
    assert app_domain.is_app_host("3000-s1-test.staging.example.com")
    assert not app_domain.is_app_host("agent.staging.example.com")


def test_is_app_host_false_without_domain(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    assert not app_domain.is_app_host("x.apps.example.com")


def test_published_domain_falls_back_to_preview_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "https://apps.example.com")
    monkeypatch.delenv("BLADE_PUBLISHED_APP_DOMAIN", raising=False)
    assert app_domain.published_app_domain() == "apps.example.com"
    assert (
        app_domain.published_app_url("My App", "k3m9x2ab")
        == "https://my-app-k3m9x2ab.apps.example.com"
    )


def test_published_domain_separate_from_preview_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "https://apps.example.com")
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", "https://example.site")
    assert app_domain.published_app_domain() == "example.site"
    assert app_domain.published_app_scheme() == "https"
    assert (
        app_domain.sandbox_port_url(3000, "s1")
        == "https://3000-s1-test.apps.example.com"
    )
    assert (
        app_domain.published_app_url("My App", "k3m9x2ab")
        == "https://my-app-k3m9x2ab.example.site"
    )
    assert app_domain.is_app_host("3000-s1-test.apps.example.com")
    assert app_domain.is_app_host("my-app-k3m9x2ab.example.site")
    assert not app_domain.is_app_host("example.site")
    assert not app_domain.is_app_host("agent.example.site")
    assert app_domain.sandbox_port_from_host("3000-s1-test.example.site") is None


def test_published_domain_alone_does_not_enable_preview_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", "example.site")
    assert app_domain.app_domain() is None
    assert app_domain.sandbox_port_url(3000, "s1") is None
    assert app_domain.published_app_url("x", "k3m9x2ab") == "http://x-k3m9x2ab.example.site"


def test_invalid_published_domain_does_not_fall_back_to_preview_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", "https://apps.example.com")
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", "htps://example.site")
    assert app_domain.published_app_domain() is None
    assert app_domain.published_app_url("x", "k3m9x2ab") is None
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", "   ")
    assert app_domain.published_app_domain() == "apps.example.com"


@pytest.mark.parametrize(
    "value",
    [
        "https:/example.site",
        "example.site/apps",
        "ex ample.site",
        "a:b:c",
        "https://user:pass@example.site",
        "https://example.site/apps",
        "https://example.site?x=1",
        "https://example.site#f",
        "https://[example.site",
        "https://example.site:99999",
        "example.site:0",
    ],
)
def test_malformed_bare_domain_is_rejected(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("BLADE_APP_DOMAIN", value)
    assert app_domain.app_domain() is None
    monkeypatch.delenv("BLADE_APP_DOMAIN")
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", value)
    assert app_domain.published_app_domain() is None


def test_cross_node_preview_uses_agent_gateway(monkeypatch):
    monkeypatch.delenv('BLADE_APP_DOMAIN', raising=False)
    monkeypatch.setenv('BLADE_SANDBOX_CLUSTER_URL', 'http://os.internal')
    monkeypatch.setenv('BLADE_PUBLIC_API_URL', 'https://agent.example.com:8443')
    base = app_domain.sandbox_port_url(21020, 's1')
    assert base == 'https://agent.example.com:21020/'
    assert app_domain.sandbox_port_from_url(base) == 21020
    assert app_domain.sandbox_port_preview_url(21020, 's1', '/docs/index.html?q=1') == base + 'docs/index.html?q=1'
    assert app_domain.is_sandbox_port_gateway_url(base)
    assert app_domain.sandbox_port_from_url('https://untrusted.example.com/proxy/s1/21020/') is None
    assert app_domain.sandbox_port_from_url('https://agent.example.com:8443/proxy/s1/8020/') is None
    monkeypatch.delenv('BLADE_PUBLIC_API_URL')
    assert app_domain.sandbox_port_url(21020, 's1') is None


def test_gateway_preview_path_preserves_application_path(monkeypatch):
    monkeypatch.delenv('BLADE_APP_DOMAIN', raising=False)
    monkeypatch.setenv('BLADE_PUBLIC_API_URL', 'https://agent.example.com')
    url = 'https://agent.example.com/proxy/s1/21020/docs/index.html?q=1'
    assert app_domain.sandbox_port_local_path(url, 's1', 21020) == '/docs/index.html'
    import pytest
    with pytest.raises(ValueError):
        app_domain.sandbox_port_local_path(url, 'other-session', 21020)
    assert app_domain.sandbox_port_from_url('http://[invalid') is None


def test_cross_node_preview_uses_configured_public_endpoint(monkeypatch):
    from blade_agent.host import service_endpoints

    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    monkeypatch.delenv("BLADE_PUBLIC_API_URL", raising=False)
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    monkeypatch.setattr(service_endpoints, "public_service_url", lambda name: "https://agent.example.com")
    url = app_domain.sandbox_port_url(21020, "s1")
    assert url == "https://agent.example.com:21020/"
    assert app_domain.sandbox_port_from_url(url) == 21020
    assert app_domain.sandbox_port_local_path(url + "index.html", "s1", 21020) == "/index.html"
    assert app_domain.sandbox_port_from_url("https://other.example.com/proxy/s1/21020/") is None


@pytest.mark.parametrize("origin", ["http://localhost:8020", "http://127.0.0.1:8020", "http://192.168.130.55:8020", "http://[::1]:8020", "https://localhost:8020", "https://[::1]:8020"])
def test_box_preview_keeps_agent_port_without_domain(monkeypatch, origin):
    from blade_agent.host import service_endpoints
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    monkeypatch.delenv("BLADE_PUBLIC_API_URL", raising=False)
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "bss:19090")
    monkeypatch.setattr(service_endpoints, "public_service_url", lambda _name: None)
    base = app_domain.sandbox_port_url(21000, "s1", request_origin=origin)
    assert base == origin.replace(":8020", ":21000") + "/"
    assert app_domain.sandbox_port_from_url(base, request_origin=origin) == 21000
    other_scheme = base.replace("https://", "http://") if origin.startswith("https:") else base.replace("http://", "https://")
    assert app_domain.sandbox_port_from_url(other_scheme, request_origin=origin) is None
    assert app_domain.sandbox_port_local_path(base + "docs/index.html?q=1", "s1", 21000, request_origin=origin) == "/docs/index.html"
    assert app_domain.sandbox_port_from_url("http://another-box:8020/proxy/s1/21000/", request_origin=origin) is None
    # Session isolation is enforced by the lease/HTTP handler; no session prefix
    # is injected into application URLs.
    assert app_domain.sandbox_port_local_path(base, "s2", 21000, request_origin=origin) == "/"
