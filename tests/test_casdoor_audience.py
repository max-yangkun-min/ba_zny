from __future__ import annotations

import pytest

from blade_agent.server import auth_setup as auth_setup_module


def test_load_auth_config_reads_required_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AUTH_CASDOOR_CLIENT_ID", "blade-agent")
    monkeypatch.setenv("BLADE_AUTH_CASDOOR_CLIENT_SECRET", "blade-secret")
    monkeypatch.setenv("BLADE_AUTH_INTERNAL_CASDOOR_ENDPOINT", "http://127.0.0.1:19000")
    monkeypatch.setenv("BLADE_AUTH_PUBLIC_CASDOOR_PORT", "19000")

    config = auth_setup_module.load_auth_config()

    assert config.casdoor_client_id == "blade-agent"
    assert config.internal_casdoor_endpoint == "http://127.0.0.1:19000"
    assert config.public_casdoor_port == 19000


def test_load_auth_config_rejects_missing_required_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("BLADE_AUTH_CASDOOR_CLIENT_SECRET", raising=False)

    with pytest.raises(ValueError, match="BLADE_AUTH_CASDOOR_CLIENT_SECRET"):
        auth_setup_module.load_auth_config()
