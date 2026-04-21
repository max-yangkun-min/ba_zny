from __future__ import annotations

from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives.asymmetric import rsa
import jwt
import pytest

import blade_agent.server.auth as auth_module


def test_casdoor_token_verifier_accepts_token_with_aud_claim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    issuer_url = "https://casdoor.example"
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_key = private_key.public_key()
    token = jwt.encode(
        {
            "sub": "casdoor-user-1",
            "iss": issuer_url,
            "aud": "skill-registry",
            "nbf": datetime.now(timezone.utc) - timedelta(seconds=1),
            "exp": datetime.now(timezone.utc) + timedelta(minutes=5),
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "test-kid"},
    )
    verifier = auth_module.CasdoorTokenVerifier(issuer_url=issuer_url)
    monkeypatch.setattr(verifier, "_get_discovery", lambda: {"issuer": issuer_url})
    monkeypatch.setattr(
        verifier,
        "_get_signing_key",
        lambda kid, force_refresh=False: public_key if kid == "test-kid" else None,
    )

    claims = verifier.verify(token)

    assert claims is not None
    assert claims["sub"] == "casdoor-user-1"
    assert claims["aud"] == "skill-registry"


def test_get_casdoor_token_verifier_cache_signature_ignores_client_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CASDOOR_ISSUER_URL", "https://casdoor.example")
    monkeypatch.setenv("CASDOOR_CLIENT_ID", "client-id-1")
    monkeypatch.setenv("CASDOOR_JWKS_CACHE_TTL_SECONDS", "300")
    monkeypatch.setattr(auth_module, "_casdoor_token_verifier", None)
    monkeypatch.setattr(auth_module, "_casdoor_token_verifier_signature", None)

    first = auth_module.get_casdoor_token_verifier()

    monkeypatch.setenv("CASDOOR_CLIENT_ID", "client-id-2")
    second = auth_module.get_casdoor_token_verifier()

    assert first is not None
    assert second is first
