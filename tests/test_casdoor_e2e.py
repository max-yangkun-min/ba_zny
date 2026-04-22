from __future__ import annotations

from urllib.parse import parse_qs, urlsplit

import pytest

pytestmark = pytest.mark.e2e


def test_casdoor_login_flow_round_trip(client, auth_harness) -> None:
    token = auth_harness.issue_token(
        sub="casdoor-user-1",
        preferred_username="casdoor-user",
        picture="https://example.com/casdoor-user.png",
    )
    auth_harness.register_code("code-123", token)

    authorize_response = client.get(
        "/api/auth/login",
        params={"next": "http://localhost:5927/workbench"},
        follow_redirects=False,
    )

    assert authorize_response.status_code == 302
    authorize_query = parse_qs(urlsplit(authorize_response.headers["location"]).query)
    assert authorize_query["redirect_uri"] == ["http://testserver/api/auth/oauth/casdoor/callback"]

    callback_response = client.get(
        "/api/auth/oauth/casdoor/callback",
        params={
            "code": "code-123",
            "state": authorize_query["state"][0],
        },
        follow_redirects=False,
    )

    assert callback_response.status_code == 302
    assert callback_response.headers["location"] == "http://localhost:5927/workbench"

    me_response = client.get("/api/auth/me")
    assert me_response.status_code == 200
    payload = me_response.json()
    assert payload["id"] == "casdoor-user-1"
    assert payload["username"] == "casdoor-user"
    assert payload["token"] == token
