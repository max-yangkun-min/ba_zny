from __future__ import annotations

import os

from blade_agent.server.oauth import oauth
from blade_agent.server.auth import casdoor_login_enabled

_registered_providers: list[str] = []


def _client_kwargs() -> dict[str, str]:
    return {
        "scope": "openid profile email",
        "token_endpoint_auth_method": "client_secret_post",
    }


def register_providers() -> list[str]:
    _registered_providers.clear()

    if casdoor_login_enabled():
        issuer_url = os.environ["CASDOOR_ISSUER_URL"].rstrip("/")
        if oauth.create_client("casdoor") is None:
            oauth.register(
                name="casdoor",
                client_id=os.environ["CASDOOR_CLIENT_ID"],
                client_secret=os.environ["CASDOOR_CLIENT_SECRET"],
                server_metadata_url=f"{issuer_url}/.well-known/openid-configuration",
                client_kwargs=_client_kwargs(),
            )
        _registered_providers.append("casdoor")

    return list(_registered_providers)


def get_registered_providers() -> list[str]:
    return list(_registered_providers)
