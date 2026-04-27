"""跨应用 SSO 下的共享 cookie 语义。"""

from __future__ import annotations

from fastapi.testclient import TestClient

def test_me_accepts_cross_port_cookie_session(client: TestClient, auth_harness) -> None:
    token = auth_harness.issue_token(sub="shared-user", preferred_username="shared-user")
    client.cookies.set(auth_harness.config.cookie.name, token)

    response = client.get(
        "/api/auth/me",
        headers={"Origin": "http://localhost:5927"},
    )

    assert response.status_code == 200
    assert response.json()["id"] == "shared-user"
    assert response.json()["token"] == token


def test_logout_clears_shared_cookie(client: TestClient, auth_harness) -> None:
    client.cookies.set(auth_harness.config.cookie.name, "stale-token")

    response = client.post("/api/auth/logout")

    assert response.status_code == 200
    set_cookie = response.headers["set-cookie"]
    assert f"{auth_harness.config.cookie.name}=" in set_cookie
    assert "Max-Age=0" in set_cookie
