from __future__ import annotations

from pathlib import Path

import pytest
import yaml

from blade_agent.server import auth_setup as auth_setup_module


def _write_yaml(path: Path, data: dict[str, object]) -> None:
    path.write_text(yaml.safe_dump(data, sort_keys=False), encoding="utf-8")


def test_load_auth_config_reads_yaml_fields(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    yaml_path = tmp_path / "oauth_config.yaml"
    _write_yaml(
        yaml_path,
        {
            "oauth": {
                "client_id": "blade-agent",
                "client_secret": "blade-secret",
                "internal_endpoint": "http://127.0.0.1:19000",
                "deploy_mode": "box",
                "public_port": 19000,
            }
        },
    )
    monkeypatch.setenv("OAUTH_CONFIG_YAML_PATH", str(yaml_path))

    config = auth_setup_module.load_auth_config()

    assert config.oauth.client_id == "blade-agent"
    assert config.oauth.internal_endpoint == "http://127.0.0.1:19000"
    assert config.oauth.public_port == 19000


def test_load_auth_config_rejects_missing_client_secret(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    yaml_path = tmp_path / "oauth_config.yaml"
    _write_yaml(
        yaml_path,
        {
            "oauth": {
                "client_id": "blade-agent",
                # client_secret 缺失 —— pydantic 应该 400
                "internal_endpoint": "http://127.0.0.1:19000",
            }
        },
    )
    monkeypatch.setenv("OAUTH_CONFIG_YAML_PATH", str(yaml_path))
    monkeypatch.delenv("CASDOOR_CLIENT_SECRET", raising=False)

    with pytest.raises(Exception, match="client_secret"):
        auth_setup_module.load_auth_config()


def test_load_auth_config_errors_when_yaml_missing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    missing = tmp_path / "does-not-exist.yaml"
    monkeypatch.setenv("OAUTH_CONFIG_YAML_PATH", str(missing))

    with pytest.raises(RuntimeError, match="oauth config yaml not found"):
        auth_setup_module.load_auth_config()
