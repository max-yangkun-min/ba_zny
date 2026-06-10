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
