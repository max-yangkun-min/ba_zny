"""启动期 fail-close 守卫单测（spec 260707-license-fail-close, T1.2/T1.3）。

覆盖 `_enforce_fail_close_startup_guards`：
- 生产禁止 mock；
- 生产必须配齐 license URL / token；
- 非生产环境放行（保留 dev/local 的 mock 与免配置）。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from blade_agent.server.auth_setup import _enforce_fail_close_startup_guards


def _cfg(mock: bool):
    return SimpleNamespace(oauth=SimpleNamespace(mock=mock))


def _prod(monkeypatch):
    monkeypatch.setenv("BLADE_ENV", "production")


def _configured(monkeypatch):
    monkeypatch.setenv("BLADE_SERVICE_OAUTH_URL", "http://127.0.0.1:19000")
    monkeypatch.setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "bk-token")


class TestMockProductionGuard:
    def test_production_mock_raises(self, monkeypatch):
        _prod(monkeypatch)
        _configured(monkeypatch)
        with pytest.raises(RuntimeError, match="mock"):
            _enforce_fail_close_startup_guards(_cfg(mock=True))

    def test_production_non_mock_ok(self, monkeypatch):
        _prod(monkeypatch)
        _configured(monkeypatch)
        _enforce_fail_close_startup_guards(_cfg(mock=False))

    def test_dev_mock_allowed(self, monkeypatch):
        monkeypatch.delenv("BLADE_ENV", raising=False)
        monkeypatch.delenv("BLADE_SERVICE_OAUTH_URL", raising=False)
        monkeypatch.delenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", raising=False)
        _enforce_fail_close_startup_guards(_cfg(mock=True))


class TestLicenseConfigGuard:
    def test_production_missing_url_raises(self, monkeypatch):
        _prod(monkeypatch)
        monkeypatch.delenv("BLADE_SERVICE_OAUTH_URL", raising=False)
        monkeypatch.setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "bk-token")
        with pytest.raises(RuntimeError, match="BLADE_SERVICE_OAUTH_URL"):
            _enforce_fail_close_startup_guards(_cfg(mock=False))

    def test_production_missing_token_raises(self, monkeypatch):
        _prod(monkeypatch)
        monkeypatch.setenv("BLADE_SERVICE_OAUTH_URL", "http://127.0.0.1:19000")
        monkeypatch.delenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", raising=False)
        with pytest.raises(RuntimeError, match="BLADE_AGENT_LICENSE_SERVICE_TOKEN"):
            _enforce_fail_close_startup_guards(_cfg(mock=False))

    def test_production_blank_token_raises(self, monkeypatch):
        _prod(monkeypatch)
        monkeypatch.setenv("BLADE_SERVICE_OAUTH_URL", "http://127.0.0.1:19000")
        monkeypatch.setenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "   ")
        with pytest.raises(RuntimeError, match="BLADE_AGENT_LICENSE_SERVICE_TOKEN"):
            _enforce_fail_close_startup_guards(_cfg(mock=False))

    def test_dev_missing_config_allowed(self, monkeypatch):
        monkeypatch.delenv("BLADE_ENV", raising=False)
        monkeypatch.delenv("BLADE_SERVICE_OAUTH_URL", raising=False)
        monkeypatch.delenv("BLADE_AGENT_LICENSE_SERVICE_TOKEN", raising=False)
        _enforce_fail_close_startup_guards(_cfg(mock=False))
