from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.auth import UserDB
from blade_agent.server.sdk_authorization import (
    AUTHORIZATION_CODE_KIND,
    CONFIRMATION_KIND,
    SdkAuthorizationStore,
)

CLIENT_ORIGIN = "https://app.example.com"
STATE = "state-1234567890abcdef"


@pytest.fixture
def sdk_client(tmp_path: Path, auth_harness):
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    app = create_app(workspace=workspace, skills_path=skills)
    with TestClient(app) as client:
        token = auth_harness.issue_token(
            sub="sdk-user",
            preferred_username="SDK User",
        )
        client.cookies.set(auth_harness.config.cookie.name, token)
        yield client


def _confirmation_token(html: str) -> str:
    match = re.search(r'name="confirmation_token" value="([^"]+)"', html)
    assert match is not None
    return match.group(1)


def _authorization_code(html: str) -> str:
    match = re.search(r'"code": "([^"]+)"', html)
    assert match is not None
    return match.group(1)


def test_sdk_authorization_flow_issues_and_consumes_code(
    sdk_client: TestClient,
) -> None:
    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert authorize.status_code == 200
    assert CLIENT_ORIGIN in authorize.text
    assert "SDK User" in authorize.text
    assert "frame-ancestors 'none'" in authorize.headers["content-security-policy"]
    assert "connect-src 'self'" in authorize.headers["content-security-policy"]
    assert '<form method="post">' in authorize.text
    assert '<form method="post" action=' not in authorize.text
    assert "blade-sandbox-auth-token" in authorize.text
    assert "new FormData(form)" in authorize.text

    confirmation_token = _confirmation_token(authorize.text)
    approved = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": confirmation_token,
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "allow",
        },
    )
    assert approved.status_code == 200
    assert "sk-blade-" not in approved.text
    code = _authorization_code(approved.text)

    exchanged = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert exchanged.status_code == 200
    payload = exchanged.json()
    assert payload["access_token"].startswith("sk-blade-v3-")
    assert payload["user"]["id"] == "sdk-user"

    repeated = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert repeated.status_code == 400
    assert repeated.json() == {"detail": "invalid_or_expired_authorization"}

    # 沙箱内置浏览器把 PAT 放在 API Origin 存储中，授权页用 Bearer 自举；
    # 不依赖 host 级 Cookie，避免同 hostname 的其它预览端口收到凭据。
    sdk_client.cookies.clear()
    bearer_headers = {"Authorization": f"Bearer {payload['access_token']}"}
    bearer_authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
        headers=bearer_headers,
    )
    assert bearer_authorize.status_code == 200
    assert "SDK User" in bearer_authorize.text
    bearer_approved = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": _confirmation_token(bearer_authorize.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "allow",
        },
        headers=bearer_headers,
    )
    assert bearer_approved.status_code == 200
    assert '"status": "success"' in bearer_approved.text


def test_sdk_authorization_rejects_bad_origin_and_supports_denial(
    sdk_client: TestClient,
) -> None:
    invalid = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": "javascript:alert(1)", "state": STATE},
    )
    assert invalid.status_code == 400
    assert invalid.json() == {"detail": "invalid_client_origin"}

    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    denied = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": _confirmation_token(authorize.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "deny",
        },
    )
    assert denied.status_code == 200
    assert '"status": "denied"' in denied.text
    assert "authorization_denied" in denied.text


def test_sdk_authorization_reports_expired_login_to_opener(
    sdk_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )

    async def expired_auth(*_args, **_kwargs):
        raise HTTPException(status_code=401, detail="Unauthorized")

    monkeypatch.setattr(
        "blade_agent.server.routes.sdk_auth.authenticate_request", expired_auth
    )
    failed = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": _confirmation_token(authorize.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "allow",
        },
    )

    assert failed.status_code == 200
    assert '"status": "error"' in failed.text
    assert "authentication_expired" in failed.text
    assert "window.opener.postMessage" in failed.text


def test_sdk_authorization_preserves_non_authentication_failures(
    sdk_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def license_failure(*_args, **_kwargs):
        raise HTTPException(status_code=403, detail="license_invalid")

    monkeypatch.setattr(
        "blade_agent.server.routes.sdk_auth.authenticate_request", license_failure
    )
    response = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
        follow_redirects=False,
    )

    assert response.status_code == 403
    assert response.json() == {"detail": "license_invalid"}


def test_sdk_authorization_login_navigation_preserves_proxy_prefix(
    sdk_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def unauthenticated(*_args, **_kwargs):
        raise HTTPException(status_code=401, detail="Unauthorized")

    monkeypatch.setattr(
        "blade_agent.server.routes.sdk_auth.authenticate_request", unauthenticated
    )
    response = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
        follow_redirects=False,
    )

    assert response.status_code == 200
    assert 'new URL("../login", window.location.href)' in response.text
    assert 'loginUrl.searchParams.set("next", window.location.href)' in response.text
    assert "blade-sandbox-auth-token" in response.text
    assert 'Authorization: `Bearer ${sandboxToken}`' in response.text
    assert 'credentials: "omit"' in response.text


def test_sdk_authorization_store_consumes_once_across_threads(tmp_path: Path) -> None:
    db_path = tmp_path / "authorization.db"
    UserDB(db_path)
    store = SdkAuthorizationStore(db_path)
    token = store.create(
        kind=CONFIRMATION_KIND,
        user_id="user-1",
        client_origin=CLIENT_ORIGIN,
        state=STATE,
    )

    def consume():
        return store.consume(
            token,
            kind=CONFIRMATION_KIND,
            user_id="user-1",
            client_origin=CLIENT_ORIGIN,
            state=STATE,
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _: consume(), range(2)))

    assert sum(result is not None for result in results) == 1


def test_sdk_authorization_store_rejects_expired_and_wrong_binding(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "authorization.db"
    UserDB(db_path)
    store = SdkAuthorizationStore(db_path)
    expired = store.create(
        kind=AUTHORIZATION_CODE_KIND,
        user_id="user-1",
        client_origin=CLIENT_ORIGIN,
        state=STATE,
        ttl_seconds=-1,
    )
    assert (
        store.consume(
            expired,
            kind=AUTHORIZATION_CODE_KIND,
            client_origin=CLIENT_ORIGIN,
            state=STATE,
        )
        is None
    )

    bound = store.create(
        kind=AUTHORIZATION_CODE_KIND,
        user_id="user-1",
        client_origin=CLIENT_ORIGIN,
        state=STATE,
    )
    assert (
        store.consume(
            bound,
            kind=AUTHORIZATION_CODE_KIND,
            client_origin="https://other.example.com",
            state=STATE,
        )
        is None
    )


def test_sdk_authorization_supports_opaque_file_origin(
    sdk_client: TestClient,
) -> None:
    """file:// 打开的本地 HTML（origin 为 "null"）也能完成授权。

    展示层要向用户明确说明来源是本地文件；回传 code 的 postMessage 只能
    "*" 投递（无法定向到 opaque origin）；code 交换仍绑定 "null" + state。
    """
    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": "null", "state": STATE},
    )
    assert authorize.status_code == 200
    assert "本地文件页面" in authorize.text

    confirmation_token = _confirmation_token(authorize.text)
    approved = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": confirmation_token,
            "client_origin": "null",
            "state": STATE,
            "decision": "allow",
        },
    )
    assert approved.status_code == 200
    # 定向投递退化为 "*"，但绝不把 PAT 放进回传消息
    assert 'postMessage' in approved.text
    assert '"*"' in approved.text
    assert "sk-blade-" not in approved.text
    code = _authorization_code(approved.text)

    # code 绑定 opaque origin：换 token 必须同样声明 "null"
    mismatched = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert mismatched.status_code == 400

    exchanged = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": "null", "state": STATE},
    )
    assert exchanged.status_code == 200
    assert exchanged.json()["access_token"].startswith("sk-blade-v3-")
