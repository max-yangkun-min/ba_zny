"""Actual authenticated envelopes, not a mocked provider or E2E claim."""
import time

import pytest

from blade_agent.server.purpose_credentials import open_credential, seal, runtime_path_allowed


def test_purpose_is_authenticated_and_never_exposes_original_pat():
    key = b"k" * 32
    runtime = seal(key, "runtime", "sk-blade-v3-private")
    assert "private" not in runtime
    assert open_credential(key, runtime) == ("runtime", "sk-blade-v3-private")
    with pytest.raises(ValueError):
        open_credential(key, runtime.replace("runtime", "backend", 1))
    with pytest.raises(ValueError):
        open_credential(key, seal(key, "runtime", "pat", expires=int(time.time()) - 1))
    assert open_credential(key, seal(key, "backend", "pat")) == ("backend", "pat")
    assert open_credential(key, seal(key, "owner", "pat")) == ("owner", "pat")
    with pytest.raises(ValueError):
        open_credential(key, runtime.replace("runtime", "owner", 1))
    assert open_credential(key, "old-shared-pat") == ("", "old-shared-pat")


@pytest.mark.parametrize("path", ["/api/user/api-keys", "/api/user/pat", "/api/auth/token", "/api/admin/settings"])
def test_runtime_cannot_recover_owner_pat(path):
    assert not runtime_path_allowed(path)


def test_warm_credential_issuance_never_reads_key_file(tmp_path, monkeypatch):
    from pathlib import Path
    from blade_agent.server import service_auth

    service_auth.configure(tmp_path)
    expected = service_auth._load_or_create_key()
    def unexpected_read(*args, **kwargs):
        raise AssertionError("warm credential issuance performed file IO")
    monkeypatch.setattr(Path, "read_bytes", unexpected_read)
    for _ in range(20):
        assert open_credential(service_auth._load_or_create_key(), seal(expected, "runtime", "pat")) == ("runtime", "pat")


@pytest.mark.parametrize("token", ["sk-blade-old-shared", "sk-blade-v2-old-shared"])
def test_legacy_raw_key_never_acquires_host_authority(token):
    from starlette.requests import Request
    from blade_agent.server import auth_setup
    from blade_agent.server.auth import AuthenticatedUser

    request = Request({"type": "http", "headers": [], "state": {
        "blade_auth_token": token, "blade_auth_source": "bearer",
    }})
    auth = AuthenticatedUser(user_id="owner", username="owner", avatar_url=None, token=token, claims={"sub": "owner"})
    assert auth_setup.credential_purpose(request, auth, interactive="owner") == "runtime"


@pytest.mark.parametrize("purpose", ["", "owner", "backend", "runtime"])
def test_credential_purpose_without_verified_record_is_runtime(purpose, monkeypatch):
    from starlette.requests import Request
    from blade_agent.server import auth_setup
    from blade_agent.server.auth import AuthenticatedUser

    def unexpected_selection(*args, **kwargs):
        raise AssertionError("purpose must not select an unverified credential")

    monkeypatch.setattr(auth_setup, "select_request_credential", unexpected_selection)
    request = Request({"type": "http", "headers": [], "state": {"credential_purpose": purpose}})
    auth = AuthenticatedUser(user_id="owner", username="owner", avatar_url=None,
                             token="unverified-fallback", claims={"sub": "owner"})
    assert auth_setup.credential_purpose(request, auth, interactive="owner") == "runtime"


def test_runtime_cannot_write_connector_settings():
    from blade_agent.server.purpose_credentials import runtime_request_allowed

    for path in ("/api/connectors/connector.builtin.feishu/rules",
                 "/api/connectors/connector.builtin.feishu/push-settings/"):
        assert runtime_request_allowed("GET", path)
        assert not runtime_request_allowed("PUT", path)
    assert runtime_request_allowed("POST", "/api/plugins/call")
