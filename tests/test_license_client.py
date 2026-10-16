"""License client 单测。"""

from __future__ import annotations

import asyncio
import time

import httpx
import jwt
import pytest

from blade_agent.services.license_client import (
    LicenseCheckFailed,
    LicenseClient,
)

pytestmark = pytest.mark.real_license

_KEY = "secret-key-at-least-32-bytes-long-xx"


def _tok(ttl: int = 3600, **extra) -> str:
    return jwt.encode({"exp": int(time.time()) + ttl, **extra}, _KEY, algorithm="HS256")


def _patch_transport(monkeypatch, handler):
    """把 httpx.AsyncClient 的 transport 换成 MockTransport(handler)。"""
    real_init = httpx.AsyncClient.__init__

    def _init(self, *args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        real_init(self, *args, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "__init__", _init)


def _json(body: dict):
    def handler(request):
        return httpx.Response(200, json=body)

    return handler


@pytest.fixture(autouse=True)
def _ignore_local_license_service(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_SERVICE_OAUTH_URL", raising=False)
    monkeypatch.delenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", raising=False)


class TestLicenseClient:
    @pytest.mark.asyncio
    async def test_validate_success(self, monkeypatch):
        _patch_transport(monkeypatch, _json({"state": "valid", "validate": True, "message": ""}))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = await client.validate()
        assert result.state == "valid"
        assert result.validate is True

    @pytest.mark.asyncio
    async def test_validate_unreachable(self, monkeypatch):
        def boom(request):
            raise httpx.ConnectError("connection refused")

        _patch_transport(monkeypatch, boom)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = await client.validate()
        assert result.state == "unknown"
        assert result.validate is False

    @pytest.mark.asyncio
    async def test_validate_invalid_license(self, monkeypatch):
        _patch_transport(monkeypatch, _json({"state": "invalid", "validate": False, "message": "领铄系统证书已过期"}))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = await client.validate()
        assert result.state == "invalid"
        assert result.validate is False

    @pytest.mark.asyncio
    async def test_validate_not_configured(self, monkeypatch):
        monkeypatch.delenv("BLADE_SERVICE_OAUTH_URL", raising=False)
        monkeypatch.delenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", raising=False)
        client = LicenseClient("", "")
        result = await client.validate()
        assert result.state == "unknown"

    @pytest.mark.asyncio
    async def test_require_valid_license_passes(self, monkeypatch):
        _patch_transport(monkeypatch, _json({"state": "valid", "validate": True}))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        await client.require_valid_license()

    @pytest.mark.asyncio
    async def test_require_valid_license_blocks(self, monkeypatch):
        _patch_transport(monkeypatch, _json({"state": "invalid", "validate": False, "message": "过期"}))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        with pytest.raises(LicenseCheckFailed, match="过期"):
            await client.require_valid_license()

    @pytest.mark.asyncio
    async def test_require_valid_license_blocks_on_401(self, monkeypatch):
        def handler(request):
            return httpx.Response(401, json={"error": "missing_api_key"})

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        with pytest.raises(LicenseCheckFailed, match="鉴权失败"):
            await client.require_valid_license()

    @pytest.mark.asyncio
    async def test_validate_500_maps_to_unknown(self, monkeypatch):
        def handler(request):
            return httpx.Response(500)

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        result = await client.validate()
        assert result.state == "unknown"

    def test_is_configured(self, monkeypatch):
        monkeypatch.delenv("BLADE_SERVICE_OAUTH_URL", raising=False)
        monkeypatch.delenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", raising=False)
        assert LicenseClient("http://host", "tok").is_configured() is True
        assert not LicenseClient("", "tok").is_configured()


class TestLicenseCache:
    @pytest.mark.asyncio
    async def test_concurrent_tokens_share_one_machine_validation(self, monkeypatch):
        calls = {"n": 0}

        async def handler(request):
            calls["n"] += 1
            await asyncio.sleep(0.01)
            return httpx.Response(200, json={"state": "valid", "validate": True})

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        tokens = [_tok(sub=f"user-{index}") for index in range(100)]

        await asyncio.gather(*(client.require_valid_license(token) for token in tokens))

        assert calls["n"] == 1
        assert len(client._cache) == len(tokens)

    @pytest.mark.asyncio
    async def test_result_cached_within_token_ttl(self, monkeypatch):
        calls = {"n": 0}

        def handler(request):
            calls["n"] += 1
            return httpx.Response(200, json={"state": "valid", "validate": True})

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        token = _tok()
        await client.require_valid_license(token)
        await client.require_valid_license(token)
        await client.require_valid_license(token)
        assert calls["n"] == 1

    @pytest.mark.asyncio
    async def test_expired_entries_pruned_on_write(self, monkeypatch):
        from blade_agent.services import license_client as lc

        _patch_transport(monkeypatch, _json({"state": "valid", "validate": True}))
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        past = 1.0
        result = lc.LicenseValidateResult(state="valid", validate=True)
        for i in range(lc._CACHE_PRUNE_THRESHOLD + 1):
            client._cache[f"stale-{i}"] = (past, result)
        assert len(client._cache) > lc._CACHE_PRUNE_THRESHOLD

        await client.require_valid_license(_tok(sub="fresh"))
        assert not any(k.startswith("stale-") for k in client._cache)
        assert len(client._cache) == 1

    @pytest.mark.asyncio
    async def test_different_tokens_cached_separately(self, monkeypatch):
        calls = {"n": 0}

        def handler(request):
            calls["n"] += 1
            return httpx.Response(200, json={"state": "valid", "validate": True})

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        await client.require_valid_license(_tok(sub="a"))
        await client.require_valid_license(_tok(sub="b"))
        assert calls["n"] == 2

    @pytest.mark.asyncio
    async def test_unknown_not_cached(self, monkeypatch):
        calls = {"n": 0}

        def handler(request):
            calls["n"] += 1
            raise httpx.ConnectError("refused")

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        with pytest.raises(LicenseCheckFailed):
            await client.require_valid_license("tok")
        with pytest.raises(LicenseCheckFailed):
            await client.require_valid_license("tok")
        assert calls["n"] == 2

    @pytest.mark.asyncio
    async def test_invalid_not_cached_recovers_immediately(self, monkeypatch):
        state = {"v": "invalid"}

        def handler(request):
            if state["v"] == "invalid":
                return httpx.Response(200, json={"state": "invalid", "validate": False, "message": "过期"})
            return httpx.Response(200, json={"state": "valid", "validate": True})

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        token = _tok()
        with pytest.raises(LicenseCheckFailed):
            await client.require_valid_license(token)
        state["v"] = "valid"
        await client.require_valid_license(token)


class TestLicenseFailClose:
    """fail-close 策略（spec 260707-license-fail-close）：unknown 默认拒，
    仅已在线（有 valid 缓存）会话在宽限窗内放行。"""

    @pytest.mark.asyncio
    async def test_unknown_new_session_denied(self, monkeypatch):
        def handler(request):
            raise httpx.ConnectError("refused")

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        with pytest.raises(LicenseCheckFailed, match="不可达"):
            await client.require_valid_license(_tok(sub="new"))

    @pytest.mark.asyncio
    async def test_unknown_not_configured_denied(self, monkeypatch):
        client = LicenseClient("", "")
        with pytest.raises(LicenseCheckFailed):
            await client.require_valid_license(_tok(sub="x"))

    @pytest.mark.asyncio
    async def test_online_session_graced_then_denied_after_expiry(self, monkeypatch):
        reachable = {"v": True}

        def handler(request):
            if not reachable["v"]:
                raise httpx.ConnectError("refused")
            return httpx.Response(200, json={"state": "valid", "validate": True})

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        token = _tok(ttl=1)

        await client.require_valid_license(token)
        reachable["v"] = False
        await client.require_valid_license(token)

        with client._lock:
            k = token or ""
            exp, res = client._cache[k]
            client._cache[k] = (time.time() - 1, res)

        with pytest.raises(LicenseCheckFailed):
            await client.require_valid_license(token)

    @pytest.mark.asyncio
    async def test_grace_is_per_token(self, monkeypatch):
        reachable = {"v": True}

        def handler(request):
            if not reachable["v"]:
                raise httpx.ConnectError("refused")
            return httpx.Response(200, json={"state": "valid", "validate": True})

        _patch_transport(monkeypatch, handler)
        client = LicenseClient("http://blade-oauth:19010", "bk-token")
        tok_a = _tok(sub="a")
        await client.require_valid_license(tok_a)
        reachable["v"] = False
        await client.require_valid_license(tok_a)
        with pytest.raises(LicenseCheckFailed):
            await client.require_valid_license(_tok(sub="b"))


class TestEnforceLicense:
    @pytest.mark.asyncio
    async def test_enforce_raises_http_403_on_invalid(self, monkeypatch):
        from fastapi import HTTPException

        from blade_agent.server import deps_license
        from blade_agent.services import license_client

        _patch_transport(monkeypatch, _json({"state": "invalid", "validate": False, "message": "过期"}))
        license_client.reset_license_client()
        monkeypatch.setenv("BLADE_SERVICE_OAUTH_URL", "http://blade-oauth:19010")
        monkeypatch.setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "bk-token")

        with pytest.raises(HTTPException) as ei:
            await deps_license.enforce_license("tok")
        assert ei.value.status_code == 403
        license_client.reset_license_client()

    @pytest.mark.asyncio
    async def test_enforce_passes_on_valid(self, monkeypatch):
        from blade_agent.server import deps_license
        from blade_agent.services import license_client

        _patch_transport(monkeypatch, _json({"state": "valid", "validate": True}))
        license_client.reset_license_client()
        monkeypatch.setenv("BLADE_SERVICE_OAUTH_URL", "http://blade-oauth:19010")
        monkeypatch.setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "bk-token")

        await deps_license.enforce_license("tok")
        license_client.reset_license_client()
