"""License client 单测。"""

from __future__ import annotations

import httpx
import pytest

from blade_agent.services.license_client import (
    LicenseCheckFailed,
    LicenseClient,
)


def _ok(body: dict) -> httpx.Response:
    return httpx.Response(200, request=httpx.Request("GET", "http://test"), json=body)


class TestLicenseClient:
    def test_validate_success(self, monkeypatch):
        monkeypatch.setattr(httpx, "get", lambda url, **kw: _ok({
            "state": "valid",
            "validate": True,
            "message": "",
        }))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = client.validate()
        assert result.state == "valid"
        assert result.validate is True

    def test_validate_unreachable(self, monkeypatch):
        def boom(url, **kw):
            raise httpx.ConnectError("connection refused")
        monkeypatch.setattr(httpx, "get", boom)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = client.validate()
        assert result.state == "unknown"
        assert result.validate is False

    def test_validate_invalid_license(self, monkeypatch):
        monkeypatch.setattr(httpx, "get", lambda url, **kw: _ok({
            "state": "invalid",
            "validate": False,
            "message": "领铄系统证书已过期",
        }))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = client.validate()
        assert result.state == "invalid"
        assert result.validate is False

    def test_validate_not_configured(self):
        client = LicenseClient("", "")
        result = client.validate()
        assert result.state == "unknown"

    def test_require_valid_license_passes(self, monkeypatch):
        monkeypatch.setattr(httpx, "get", lambda url, **kw: _ok({
            "state": "valid", "validate": True,
        }))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        client.require_valid_license()

    def test_require_valid_license_fails(self, monkeypatch):
        monkeypatch.setattr(httpx, "get", lambda url, **kw: _ok({
            "state": "invalid", "validate": False, "message": "证书已过期",
        }))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        with pytest.raises(LicenseCheckFailed, match="证书已过期"):
            client.require_valid_license()

    def test_require_valid_license_unknown_passes(self, monkeypatch):
        def boom(url, **kw):
            raise httpx.ConnectError("refused")
        monkeypatch.setattr(httpx, "get", boom)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        client.require_valid_license()

    def test_validate_401_fails_closed(self, monkeypatch):
        monkeypatch.setattr(httpx, "get", lambda url, **kw: httpx.Response(
            401, request=httpx.Request("GET", url), json={"error": "missing_api_key"},
        ))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = client.validate()
        assert result.state == "invalid"
        assert not result.validate

    def test_require_valid_license_blocks_on_401(self, monkeypatch):
        monkeypatch.setattr(httpx, "get", lambda url, **kw: httpx.Response(
            401, request=httpx.Request("GET", url), json={"error": "missing_api_key"},
        ))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        with pytest.raises(LicenseCheckFailed, match="鉴权失败"):
            client.require_valid_license()

    def test_validate_500_fails_open(self, monkeypatch):
        monkeypatch.setattr(httpx, "get", lambda url, **kw: httpx.Response(
            500, request=httpx.Request("GET", url),
        ))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = client.validate()
        assert result.state == "unknown"

    def test_is_configured(self):
        assert LicenseClient("http://host", "").is_configured()
        assert not LicenseClient("", "").is_configured()


class TestLicenseCache:
    def _counting_get(self, body: dict):
        calls = {"n": 0}

        def _get(url, **kw):
            calls["n"] += 1
            return _ok(body)

        return _get, calls

    def test_result_cached_within_token_ttl(self, monkeypatch):
        import time

        import jwt

        get, calls = self._counting_get({"state": "valid", "validate": True})
        monkeypatch.setattr(httpx, "get", get)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        token = jwt.encode({"exp": int(time.time()) + 3600}, "secret-key-at-least-32-bytes-long-xx", algorithm="HS256")

        client.require_valid_license(token)
        client.require_valid_license(token)
        client.require_valid_license(token)
        # 同一 token、TTL 内：只打一次 bo
        assert calls["n"] == 1

    def test_different_tokens_cached_separately(self, monkeypatch):
        import time

        import jwt

        get, calls = self._counting_get({"state": "valid", "validate": True})
        monkeypatch.setattr(httpx, "get", get)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        t1 = jwt.encode({"exp": int(time.time()) + 3600, "sub": "a"}, "secret-key-at-least-32-bytes-long-xx", algorithm="HS256")
        t2 = jwt.encode({"exp": int(time.time()) + 3600, "sub": "b"}, "secret-key-at-least-32-bytes-long-xx", algorithm="HS256")

        client.require_valid_license(t1)
        client.require_valid_license(t2)
        assert calls["n"] == 2

    def test_unknown_not_cached(self, monkeypatch):
        # bo 不可达返回 unknown（fail-open），不缓存 → 每次都重试
        calls = {"n": 0}

        def counting(url, **kw):
            calls["n"] += 1
            raise httpx.ConnectError("refused")

        monkeypatch.setattr(httpx, "get", counting)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        client.require_valid_license("tok")  # fail-open, no raise
        client.require_valid_license("tok")
        assert calls["n"] == 2

    def test_invalid_blocks_and_is_cached(self, monkeypatch):
        import time

        import jwt

        get, calls = self._counting_get({"state": "invalid", "validate": False, "message": "过期"})
        monkeypatch.setattr(httpx, "get", get)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        token = jwt.encode({"exp": int(time.time()) + 3600}, "secret-key-at-least-32-bytes-long-xx", algorithm="HS256")

        with pytest.raises(LicenseCheckFailed):
            client.require_valid_license(token)
        with pytest.raises(LicenseCheckFailed):
            client.require_valid_license(token)
        # invalid 也缓存，避免 bo 被打爆
        assert calls["n"] == 1


class TestEnforceLicense:
    def test_enforce_raises_http_403_on_invalid(self, monkeypatch):
        from fastapi import HTTPException

        from blade_agent.server import deps_license
        from blade_agent.services import license_client

        monkeypatch.setattr(httpx, "get", lambda url, **kw: _ok(
            {"state": "invalid", "validate": False, "message": "过期"}
        ))
        license_client.reset_license_client()
        monkeypatch.setenv("BLADE_OAUTH_URL", "http://blade-oauth:19010")
        monkeypatch.setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "bk-token")

        with pytest.raises(HTTPException) as ei:
            deps_license.enforce_license("tok")
        assert ei.value.status_code == 403
        license_client.reset_license_client()

    def test_enforce_passes_on_valid(self, monkeypatch):
        from blade_agent.server import deps_license
        from blade_agent.services import license_client

        monkeypatch.setattr(httpx, "get", lambda url, **kw: _ok(
            {"state": "valid", "validate": True}
        ))
        license_client.reset_license_client()
        monkeypatch.setenv("BLADE_OAUTH_URL", "http://blade-oauth:19010")
        monkeypatch.setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "bk-token")

        deps_license.enforce_license("tok")  # no raise
        license_client.reset_license_client()
