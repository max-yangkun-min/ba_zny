from __future__ import annotations

import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Lock
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import HTTPException, status
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from blade_agent.server.api_key_middleware import SDK_PAT_COOKIE_NAME
from blade_agent.server import deps
from blade_agent.server.app import create_app
from blade_agent.server.auth import UserDB
from blade_agent.server.routes.extension_auth import DEFAULT_EXTENSION_REDIRECT_URI
from blade_agent.server.sdk_authorization import (
    AUTHORIZATION_CODE_KIND,
    CONFIRMATION_KIND,
    SdkAuthorizationStore,
)


pytestmark = pytest.mark.usefixtures("offline_app_runtime")

CLIENT_ORIGIN = "https://app.example.com"
STATE = "state-1234567890abcdef"


@pytest.fixture
def sdk_client(tmp_path: Path, auth_harness, offline_app_runtime):
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    app = create_app(workspace=workspace)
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


def _exchange_headers(origin: str = CLIENT_ORIGIN) -> dict[str, str]:
    return {"Origin": origin}


def _issue_sdk_pat(client: TestClient) -> str:
    authorize = client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    approved = client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": _confirmation_token(authorize.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "allow",
        },
    )
    exchanged = client.post(
        "/api/auth/sdk/token",
        json={
            "code": _authorization_code(approved.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
        },
        headers=_exchange_headers(),
    )
    assert exchanged.status_code == 200
    return str(exchanged.json()["access_token"])


@pytest.mark.parametrize("display_name", [None, "刘扬"])
def test_sdk_authorization_flow_issues_and_consumes_code(
    sdk_client: TestClient,
    display_name,
) -> None:
    deps.get_user_db().ensure_casdoor_user(
        "sdk-user", "SDK User", display_name=display_name
    )
    expected_name = display_name or "SDK User"
    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert authorize.status_code == 200
    assert CLIENT_ORIGIN in authorize.text
    assert expected_name in authorize.text
    assert "frame-ancestors 'none'" in authorize.headers["content-security-policy"]
    assert "connect-src 'self'" in authorize.headers["content-security-policy"]
    assert '<form method="post">' in authorize.text
    assert '<form method="post" action=' not in authorize.text
    assert "document.write" not in authorize.text
    assert "replaceDocument" not in authorize.text
    assert "localStorage" not in authorize.text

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
        headers=_exchange_headers(),
    )
    assert exchanged.status_code == 200
    payload = exchanged.json()
    assert payload["access_token"].startswith("ba-purpose-v1.backend.")
    assert payload["user"]["id"] == "sdk-user"
    assert payload["user"]["display_name"] == expected_name
    extension = sdk_client.post(
        "/api/auth/extension/refresh",
        headers={"Authorization": f"Bearer {payload['access_token']}"},
    )
    assert extension.status_code == 200
    assert extension.json()["user"]["display_name"] == expected_name

    repeated = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
        headers=_exchange_headers(),
    )
    assert repeated.status_code == 400
    assert repeated.json() == {"detail": "invalid_or_expired_authorization"}

    sdk_client.cookies.clear()
    bearer_headers = {"Authorization": f"Bearer {payload['access_token']}"}
    bearer_authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
        headers=bearer_headers,
    )
    assert bearer_authorize.status_code == 200
    assert expected_name in bearer_authorize.text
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


def test_sdk_token_exchange_uses_cached_pat_when_persistence_fails(
    sdk_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = deps.get_api_key_store()

    def fail_persistence(*_args, **_kwargs):
        raise RuntimeError("temporary database failure")

    monkeypatch.setattr(store, "sync_runtime_pat", fail_persistence)
    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    approved = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": _confirmation_token(authorize.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "allow",
        },
    )
    exchanged = sdk_client.post(
        "/api/auth/sdk/token",
        json={
            "code": _authorization_code(approved.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
        },
        headers=_exchange_headers(),
    )

    assert exchanged.status_code == 200
    from blade_agent.server.purpose_credentials import open_credential
    from blade_agent.server.service_auth import _load_or_create_key
    assert open_credential(_load_or_create_key(), exchanged.json()["access_token"]) == ("backend", deps.get_user_model_pat("sdk-user"))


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
    assert "localStorage" not in response.text
    assert "document.write" not in response.text


def test_authorization_pages_inline_script_matches_own_csp_nonce(
    sdk_client: TestClient,
) -> None:
    """每个页面的内联脚本 nonce 必须和它自己响应头里的 CSP nonce 对得上。

    这是上一版沙盒授权失效的根因：页面靠 fetch + document.write 塞进来时，服务端
    下发的 CSP 跟着响应头一起丢了，页面继承的是上一个文档的 CSP，于是内联脚本的
    nonce 对不上、被 script-src 静默拦掉。表现是完成页显示"连接成功"，但负责
    postMessage 和 window.close() 的那段脚本一行都没跑——窗口关不掉，发起方永远
    停在"连接中"直到超时。页面改回真实导航后两者必然同源，这里把它钉死。
    """

    def assert_nonce_matches(response, label: str) -> None:
        policy = response.headers["content-security-policy"]
        csp_nonce = re.search(r"'nonce-([^']+)'", policy)
        assert csp_nonce is not None, f"{label} 的 CSP 里没有 nonce"
        script_nonces = re.findall(r'<script nonce="([^"]+)"', response.text)
        assert script_nonces, f"{label} 里没有带 nonce 的内联脚本"
        for got in script_nonces:
            assert got == csp_nonce.group(1), (
                f"{label} 的脚本 nonce 与自己的 CSP 对不上，会被浏览器静默拦掉"
            )

    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert_nonce_matches(authorize, "授权页")
    assert authorize.headers.get_list("Referrer-Policy") == ["no-referrer"]
    assert authorize.headers.get_list("X-Content-Type-Options") == ["nosniff"]

    completion = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": _confirmation_token(authorize.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "allow",
        },
    )
    assert_nonce_matches(completion, "完成页")
    assert "window.opener.postMessage" in completion.text
    assert "window.close()" in completion.text


def test_sandbox_pat_cookie_authorizes_navigation_only_under_sdk_path(
    sdk_client: TestClient,
) -> None:
    """沙盒浏览器靠 cookie 完成授权页导航，但这个 cookie 不该在别处生效。

    cookie 按域名共享、不区分端口，沙盒里智能体开发的应用页（另一个端口）发往 Server
    的请求也会带上它。路径限制是唯一拦着它被拿去调其它接口的东西，所以这里要钉死。
    """
    token = _issue_sdk_pat(sdk_client)
    sdk_client.cookies.clear()
    sdk_client.cookies.set(SDK_PAT_COOKIE_NAME, token)

    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert authorize.status_code == 200
    assert "SDK User" in authorize.text

    assert sdk_client.get("/api/sessions/with-skill-data").status_code == 401


def test_sandbox_pat_cookie_rejects_non_v3_value(sdk_client: TestClient) -> None:
    sdk_client.cookies.clear()
    sdk_client.cookies.set(SDK_PAT_COOKIE_NAME, "sk-blade-legacy-not-a-v3-pat")
    response = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
        follow_redirects=False,
    )
    assert response.status_code == 200
    assert "正在前往登录" in response.text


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
    sandbox_token = _issue_sdk_pat(sdk_client)
    sdk_client.cookies.clear()
    bearer_headers = {"Authorization": f"Bearer {sandbox_token}"}
    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": "null", "state": STATE},
        headers=bearer_headers,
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
        headers=bearer_headers,
    )
    assert approved.status_code == 200
    assert "postMessage" in approved.text
    assert '"*"' in approved.text
    assert "sk-blade-" not in approved.text
    code = _authorization_code(approved.text)

    mismatched = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
        headers=_exchange_headers(),
    )
    assert mismatched.status_code == 400

    exchanged = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": "null", "state": STATE},
        headers=_exchange_headers("null"),
    )
    assert exchanged.status_code == 200
    assert exchanged.json()["access_token"].startswith("ba-purpose-v1.backend.")


def test_sdk_token_exchange_requires_matching_browser_origin(
    sdk_client: TestClient,
) -> None:
    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    approved = sdk_client.post(
        "/api/auth/sdk/authorize",
        data={
            "confirmation_token": _confirmation_token(authorize.text),
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "decision": "allow",
        },
    )
    code = _authorization_code(approved.text)

    missing = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
    )
    assert missing.status_code == 400
    assert missing.json() == {"detail": "missing_request_origin"}

    mismatched = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
        headers=_exchange_headers("https://evil.example"),
    )
    assert mismatched.status_code == 400
    assert mismatched.json() == {"detail": "request_origin_mismatch"}

    exchanged = sdk_client.post(
        "/api/auth/sdk/token",
        json={"code": code, "client_origin": CLIENT_ORIGIN, "state": STATE},
        headers=_exchange_headers(),
    )
    assert exchanged.status_code == 200


def test_failed_authorization_page_keeps_window_open_and_explains_why(
    sdk_client: TestClient,
    monkeypatch,
) -> None:
    """授权失败时，页面是用户唯一能看到的线索。

    以前失败页 350ms 就自动关掉，只留下"连接未完成"四个字，用户不知道该做什么，
    也没法把原因告诉别人。成功和取消照旧自动关。
    """
    from blade_agent.server.routes import sdk_auth

    def no_pat(_auth):  # noqa: ANN001, ANN202
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="pat_unavailable",
        )

    monkeypatch.setattr(sdk_auth, "_sdk_token_for", no_pat)

    authorize = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={"client_origin": CLIENT_ORIGIN, "state": STATE},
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
    assert '"error": "pat_unavailable"' in failed.text
    assert "重新登录 Blade" in failed.text
    assert "window.close()" not in failed.text
    assert "window.opener.postMessage" in failed.text


def _android_code(client, app="ba", verifier="a" * 43, origin=CLIENT_ORIGIN):
    import html
    from urllib.parse import parse_qs, urlsplit
    from blade_agent.server.routes.sdk_auth import _verifier_challenge

    values = {
        "client_origin": origin,
        "state": STATE,
        "android_app": app,
        "code_challenge": _verifier_challenge(verifier),
    }
    page = client.get("/api/auth/sdk/authorize", params=values)
    assert page.status_code == 200
    result = client.post(
        "/api/auth/sdk/authorize",
        data={
            **values,
            "confirmation_token": _confirmation_token(page.text),
            "decision": "allow",
        },
    )
    assert result.status_code == 200
    app_id = "cn.com.bladeai.agent" if app == "ba" else "cn.com.bladeai.personalagent"
    private_link = html.unescape(
        re.search(r'href="(cn\.com\.bladeai\.[^\"]+)"', result.text).group(1)
    )
    private_url = urlsplit(private_link)
    assert (private_url.scheme, private_url.netloc, private_url.path) == (
        app_id,
        "oauth",
        "/callback",
    )
    assert parse_qs(private_url.query)["state"] == [STATE]
    assert "intent://" not in result.text
    link = html.unescape(re.search(r'href="(https://dl[^\"]+)"', result.text).group(1))
    assert urlsplit(link).path == f"/auth/{app}/android"
    assert "access_token" not in link and verifier not in link
    assert parse_qs(private_url.query) == parse_qs(urlsplit(link).fragment)
    return parse_qs(private_url.query)["code"][0]


def test_android_pkce_cookie_session_and_replay(sdk_client):
    origin = str(sdk_client.base_url).rstrip("/")
    code = _android_code(sdk_client, origin=origin)
    body = {
        "code": code,
        "state": STATE,
        "client_origin": origin,
        "android_app": "ba",
        "code_verifier": "a" * 43,
    }
    # Wrong proof or product must not consume a legitimate code.
    for changed in [
        {"code_verifier": "b" * 43},
        {"android_app": "pa"},
        {"state": "other-state-123456789"},
    ]:
        rejected = sdk_client.post(
            "/api/auth/sdk/token",
            json={**body, **changed},
            headers=_exchange_headers(origin),
        )
        assert rejected.status_code == 400
    sdk_client.cookies.clear()
    completed = sdk_client.post(
        "/api/auth/sdk/android-session", json=body, headers=_exchange_headers(origin)
    )
    assert completed.status_code == 200, completed.text
    assert completed.json() == {"ok": True}
    assert "HttpOnly" in completed.headers["set-cookie"]
    profile = sdk_client.get("/api/auth/me")
    assert profile.status_code == 200, profile.text
    assert profile.json()["id"] == "sdk-user"
    assert (
        sdk_client.post(
            "/api/auth/sdk/android-session",
            json=body,
            headers=_exchange_headers(origin),
        ).status_code
        == 400
    )


def test_android_proof_cannot_be_removed_to_use_regular_sdk(sdk_client):
    code = _android_code(sdk_client, "pa")
    body = {"code": code, "state": STATE, "client_origin": CLIENT_ORIGIN}
    assert (
        sdk_client.post(
            "/api/auth/sdk/token", json=body, headers=_exchange_headers()
        ).status_code
        == 400
    )
    from blade_agent.server.routes.sdk_auth import _bound_state, _verifier_challenge

    # Public challenge/state cannot be repackaged into a regular SDK state to bypass PKCE.
    downgrade = {
        **body,
        "state": _bound_state(STATE, "pa", _verifier_challenge("a" * 43)),
    }
    assert (
        sdk_client.post(
            "/api/auth/sdk/token", json=downgrade, headers=_exchange_headers()
        ).status_code
        == 400
    )
    body.update(android_app="pa", code_verifier="a" * 43)
    assert (
        sdk_client.post(
            "/api/auth/sdk/android-session", json=body, headers=_exchange_headers()
        ).status_code
        == 400
    )
    assert (
        sdk_client.post(
            "/api/auth/sdk/token", json=body, headers=_exchange_headers()
        ).status_code
        == 200
    )


def test_android_session_rejects_other_origin_without_consuming_code(sdk_client):
    origin = str(sdk_client.base_url).rstrip("/")
    code = _android_code(sdk_client, origin=origin)
    body = {
        "code": code,
        "state": STATE,
        "client_origin": origin,
        "android_app": "ba",
        "code_verifier": "a" * 43,
    }
    response = sdk_client.post(
        "/api/auth/sdk/android-session", json=body, headers=_exchange_headers()
    )
    assert response.status_code == 403
    assert "set-cookie" not in response.headers
    # A foreign Origin must not consume the dedicated native grant.
    assert sdk_client.post(
        "/api/auth/sdk/android-session", json=body, headers=_exchange_headers(origin)
    ).status_code == 200


def _desktop_code(client, app="ba", origin=CLIENT_ORIGIN):
    import json
    from urllib.parse import parse_qs, urlsplit
    from blade_agent.server.routes.sdk_auth import _verifier_challenge

    values = {
        "client_origin": origin,
        "state": STATE,
        "desktop_app": app,
        "callback_uri": "http://127.0.0.1:23456/auth/callback",
        "code_challenge": _verifier_challenge("a" * 43),
    }
    page = client.get("/api/auth/sdk/authorize", params=values)
    assert page.status_code == 200, page.text
    approved = client.post(
        "/api/auth/sdk/authorize",
        data={
            **values,
            "confirmation_token": _confirmation_token(page.text),
            "decision": "allow",
        },
    )
    assert approved.status_code == 200, approved.text
    assert "postMessage" not in approved.text
    callback = json.loads(
        re.search(r'window.location.replace\((".*?")\)', approved.text).group(1)
    )
    return parse_qs(urlsplit(callback).query)["code"][0]


@pytest.mark.parametrize("app", ["ba", "pa"])
def test_desktop_grant_binds_all_proof_and_rejects_downgrade(sdk_client, app):
    code = _desktop_code(sdk_client, app)
    body = {
        "code": code,
        "state": STATE,
        "client_origin": CLIENT_ORIGIN,
        "desktop_app": app,
        "code_verifier": "a" * 43,
        "callback_uri": "http://127.0.0.1:23456/auth/callback",
    }
    for changed in [
        {"code_verifier": "b" * 43},
        {"state": "wrong-state-123456789"},
        {"desktop_app": "pa" if app == "ba" else "ba"},
        {"callback_uri": "http://127.0.0.1:23457/auth/callback"},
        {"android_app": app},
        {"code_verifier": None},
        {"desktop_app": None, "callback_uri": None, "code_verifier": None},
        {"desktop_app": None, "callback_uri": None, "android_app": app},
    ]:
        result = sdk_client.post(
            "/api/auth/sdk/token", json={**body, **changed}, headers=_exchange_headers()
        )
        assert result.status_code == 400, result.text
    # Desktop grants cannot install an Android cookie, nor a cross-origin BA cookie.
    assert (
        sdk_client.post(
            "/api/auth/sdk/android-session", json=body, headers=_exchange_headers()
        ).status_code
        == 400
    )
    assert sdk_client.post(
        "/api/auth/sdk/desktop-session", json=body, headers=_exchange_headers()
    ).status_code in {400, 403}
    accepted = sdk_client.post(
        "/api/auth/sdk/token", json=body, headers=_exchange_headers()
    )
    assert accepted.status_code == (400 if app == "ba" else 200), accepted.text
    assert (
        sdk_client.post(
            "/api/auth/sdk/token", json=body, headers=_exchange_headers()
        ).status_code
        == 400
    )


@pytest.mark.parametrize(
    "callback",
    [
        "http://0.0.0.0:23456/auth/callback",
        "http://localhost:23456/auth/callback",
        "http://127.0.0.1/auth/callback",
        "https://127.0.0.1:23456/auth/callback",
        "http://127.0.0.1:23456/auth/callback?next=evil",
        "http://127.0.0.1:23456/other",
        "http://user@127.0.0.1:23456/auth/callback",
        "http://127.0.0.1:0/auth/callback",
        "http://127.0.0.1:23456/auth/callback#fragment",
    ],
)
def test_desktop_rejects_noncanonical_callbacks_before_login(sdk_client, callback):
    sdk_client.cookies.clear()
    response = sdk_client.get(
        "/api/auth/sdk/authorize",
        params={
            "client_origin": CLIENT_ORIGIN,
            "state": STATE,
            "desktop_app": "ba",
            "callback_uri": callback,
            "code_challenge": "a" * 43,
        },
    )
    assert response.status_code == 400


def test_desktop_session_installs_own_cookie_and_expired_grant_fails(sdk_client):
    from blade_agent.server.routes.sdk_auth import (
        _authorization_binding,
        _verifier_challenge,
    )
    from blade_agent.server.sdk_authorization import DESKTOP_CODE_KIND

    origin = str(sdk_client.base_url).rstrip("/")
    body = {
        "code": _desktop_code(sdk_client, origin=origin),
        "state": STATE,
        "client_origin": origin,
        "desktop_app": "ba",
        "code_verifier": "a" * 43,
        "callback_uri": "http://127.0.0.1:23456/auth/callback",
    }
    sdk_client.cookies.clear()
    response = sdk_client.post(
        "/api/auth/sdk/desktop-session", json=body, headers=_exchange_headers(origin)
    )
    assert response.status_code == 200, response.text
    assert "HttpOnly" in response.headers["set-cookie"]
    assert sdk_client.get("/api/auth/me").json()["id"] == "sdk-user"
    expired = deps.get_sdk_authorization_store().create(
        kind=DESKTOP_CODE_KIND,
        user_id="sdk-user",
        client_origin=origin,
        state=_authorization_binding(
            STATE, None, _verifier_challenge("a" * 43), "ba", body["callback_uri"]
        ),
        ttl_seconds=-1,
    )
    assert (
        sdk_client.post(
            "/api/auth/sdk/desktop-session",
            json={**body, "code": expired},
            headers=_exchange_headers(origin),
        ).status_code
        == 400
    )


def test_sandbox_runtime_and_old_shared_pat_can_only_exchange_runtime_grants(sdk_client):
    from blade_agent.server.purpose_credentials import open_credential, seal
    from blade_agent.server.service_auth import _load_or_create_key

    _issue_sdk_pat(sdk_client)
    raw = deps.get_user_model_pat("sdk-user")
    sdk_client.cookies.clear()
    key = _load_or_create_key()
    for presented in (raw, seal(key, "runtime", raw)):
        headers = {"Authorization": "Bearer " + presented}
        page = sdk_client.get("/api/auth/sdk/authorize", params={"client_origin": CLIENT_ORIGIN, "state": STATE}, headers=headers)
        assert page.status_code == 200
        approval = sdk_client.post("/api/auth/sdk/authorize", data={"confirmation_token": _confirmation_token(page.text), "client_origin": CLIENT_ORIGIN, "state": STATE, "decision": "allow"}, headers=headers)
        exchanged = sdk_client.post("/api/auth/sdk/token", json={"code": _authorization_code(approval.text), "client_origin": CLIENT_ORIGIN, "state": STATE}, headers=_exchange_headers())
        assert exchanged.status_code == 200
        assert open_credential(key, exchanged.json()["access_token"]) == ("runtime", raw)
    denied = sdk_client.get("/api/user/api-keys/", headers={"Authorization": "Bearer " + seal(key, "runtime", raw)})
    assert denied.status_code == 403


@pytest.mark.parametrize("claims", [{"act": {"sub": "parent"}}, {"typ": "service"}])
def test_sdk_delegated_or_service_identity_never_upgrades_approval_purpose(sdk_client, auth_harness, claims):
    from blade_agent.server.purpose_credentials import open_credential
    from blade_agent.server.service_auth import _load_or_create_key
    _issue_sdk_pat(sdk_client)
    token = auth_harness.issue_token(sub="sdk-user", preferred_username="SDK User", extra_claims=claims)
    sdk_client.cookies.clear()
    headers = {"Authorization": "Bearer " + token}
    page = sdk_client.get("/api/auth/sdk/authorize", params={"client_origin": CLIENT_ORIGIN, "state": STATE}, headers=headers)
    assert page.status_code == 200
    allowed = sdk_client.post("/api/auth/sdk/authorize", data={"confirmation_token": _confirmation_token(page.text), "client_origin": CLIENT_ORIGIN, "state": STATE, "decision": "allow"}, headers=headers)
    exchanged = sdk_client.post("/api/auth/sdk/token", json={"code": _authorization_code(allowed.text), "client_origin": CLIENT_ORIGIN, "state": STATE}, headers=_exchange_headers())
    assert exchanged.status_code == 200
    assert open_credential(_load_or_create_key(), exchanged.json()["access_token"])[0] == "runtime"


@pytest.fixture
def extension_redis(sdk_client, monkeypatch):
    records = {}
    lock = Lock()

    class RedisClient:
        async def set(self, key, value, *, ex):
            assert ex == 300
            with lock:
                records[key] = (time.monotonic() + ex, value)

        async def getdel(self, key):
            with lock:
                expires, value = records.pop(key, (0, None))
            return value if expires > time.monotonic() else None

    issuer, consumer = RedisClient(), RedisClient()
    with monkeypatch.context() as patch:
        patch.setattr(deps, "get_runner_redis", lambda: issuer)
        yield consumer, records


def _extension_confirmation(client, headers=None, query_token=None):
    params = {
        "redirect_uri": DEFAULT_EXTENSION_REDIRECT_URI,
        "client_id": "blade-browser-extension",
        "state": STATE,
    }
    if query_token:
        params["token"] = query_token
    page = client.get("/api/auth/extension/authorize", params=params, headers=headers)
    assert page.status_code == 200
    match = re.search(r"confirmation_code=([A-Za-z0-9_-]+)", page.text)
    assert match
    return {**params, "approve": "1", "confirmation_code": match.group(1)}


def _approve_extension(client, params, headers=None):
    return client.get(
        "/api/auth/extension/authorize", params=params, headers=headers, follow_redirects=False
    )


def _extension_exchange_body(approved, params):
    assert approved.status_code == 307
    query = parse_qs(urlsplit(approved.headers["location"]).query)
    assert query["state"] == [params["state"]]
    return {"client_id": params["client_id"], "code": query["code"][0]}


def _extension_login(client, headers=None, query_token=None):
    params = _extension_confirmation(client, headers, query_token)
    body = _extension_exchange_body(_approve_extension(client, params, headers), params)
    exchanged = client.post("/api/auth/extension/token", json=body)
    assert exchanged.status_code == 200
    assert client.post("/api/auth/extension/token", json=body).status_code == 400
    return exchanged.json()


def test_extension_shared_state_accepts_one_concurrent_exchange(sdk_client, extension_redis, monkeypatch):
    consumer, _ = extension_redis
    params = _extension_confirmation(sdk_client)
    with monkeypatch.context() as patch:
        patch.setattr(deps, "get_runner_redis", lambda: consumer)
        body = _extension_exchange_body(_approve_extension(sdk_client, params), params)
    assert _approve_extension(sdk_client, params).status_code == 400

    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(sdk_client.post, "/api/auth/extension/token", json=body)
        second = pool.submit(sdk_client.post, "/api/auth/extension/token", json=body)
        responses = [first.result(), second.result()]
    assert sorted(response.status_code for response in responses) == [200, 400]
    payload = next(response.json() for response in responses if response.status_code == 200)
    assert payload["user"]["id"] == "sdk-user"
    assert payload["access_token"] == payload["refresh_token"]
    assert payload["expires_in"] == 30 * 24 * 60 * 60
    assert payload["token_type"] == "Bearer"


@pytest.mark.parametrize("kind", ["confirmation", "code"])
def test_extension_rejects_expired_state(sdk_client, extension_redis, kind):
    _, records = extension_redis
    params = _extension_confirmation(sdk_client)
    if kind == "code":
        body = _extension_exchange_body(_approve_extension(sdk_client, params), params)
    [(key, (_, value))] = records.items()
    records[key] = (0, value)

    if kind == "confirmation":
        response = _approve_extension(sdk_client, params)
    else:
        response = sdk_client.post("/api/auth/extension/token", json=body)
    assert response.status_code == 400


@pytest.mark.parametrize("field", ["user_id", "client_id", "redirect_uri", "state"])
def test_extension_rejects_confirmation_binding_mismatch(
    sdk_client, extension_redis, auth_harness, monkeypatch, field
):
    alternate_uri = "https://another-extension.chromiumapp.org/ba"
    monkeypatch.setenv(
        "BROWSER_EXTENSION_OAUTH_REDIRECT_URI", f"{DEFAULT_EXTENSION_REDIRECT_URI},{alternate_uri}"
    )
    params = _extension_confirmation(sdk_client)
    if field == "user_id":
        sdk_client.cookies.set(auth_harness.config.cookie.name, auth_harness.issue_token(sub="other"))
    elif field == "client_id":
        monkeypatch.setenv("BROWSER_EXTENSION_OAUTH_CLIENT_ID", "other-client")
        params[field] = "other-client"
    elif field == "redirect_uri":
        params[field] = alternate_uri
    else:
        params[field] = "other-state"
    assert _approve_extension(sdk_client, params).json() == {
        "detail": "Authorization confirmation is required"
    }


@pytest.mark.parametrize("endpoint", ["authorize", "token"])
@pytest.mark.parametrize("error,status_code", [(RedisConnectionError, 503), (RedisTimeoutError, 504)])
def test_extension_maps_redis_errors(sdk_client, monkeypatch, endpoint, error, status_code):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    fail = AsyncMock(side_effect=error)
    with monkeypatch.context() as patch:
        patch.setattr(deps, "get_runner_redis", lambda: SimpleNamespace(set=fail, getdel=fail))
        if endpoint == "authorize":
            response = sdk_client.get(
                "/api/auth/extension/authorize", params={"redirect_uri": DEFAULT_EXTENSION_REDIRECT_URI}
            )
        else:
            response = sdk_client.post(
                "/api/auth/extension/token", json={"client_id": "blade-browser-extension", "code": "code"}
            )
    assert response.status_code == status_code


@pytest.mark.usefixtures("extension_redis")
def test_extension_verified_login_and_refresh_keep_owner_scope(sdk_client, auth_harness):
    from blade_agent.server.purpose_credentials import open_credential
    from blade_agent.server.service_auth import _load_or_create_key
    payload = _extension_login(sdk_client)
    key = _load_or_create_key()
    assert open_credential(key, payload["access_token"])[0] == "owner"
    assert open_credential(key, payload["refresh_token"])[0] == "owner"
    sdk_client.cookies.clear()
    sdk_client.cookies.set(auth_harness.config.cookie.name, "unverified-login-cookie")
    refreshed = sdk_client.post("/api/auth/extension/refresh", headers={"Authorization": "Bearer " + payload["refresh_token"]})
    assert refreshed.status_code == 200
    assert open_credential(key, refreshed.json()["access_token"])[0] == "owner"
    from blade_agent.server.purpose_credentials import seal
    runtime = seal(key, "runtime", open_credential(key, payload["access_token"])[1])
    assert sdk_client.post("/api/auth/extension/refresh", headers={"Authorization": "Bearer " + runtime}).status_code == 403
    assert sdk_client.post("/api/auth/extension/refresh", headers={"Authorization": "Bearer " + runtime.replace("runtime", "owner", 1)}).status_code == 401
    sdk_client.cookies.set(SDK_PAT_COOKIE_NAME, refreshed.json()["access_token"])
    assert open_credential(key, _issue_sdk_pat(sdk_client))[0] == "backend"


@pytest.mark.parametrize("kind", ["raw", "query_raw", "backend", "delegated", "service"])
@pytest.mark.usefixtures("extension_redis")
def test_extension_never_promotes_noninteractive_credentials_to_owner(sdk_client, auth_harness, kind):
    from blade_agent.server.purpose_credentials import open_credential, seal
    from blade_agent.server.service_auth import _load_or_create_key
    _issue_sdk_pat(sdk_client)
    raw = deps.get_user_model_pat("sdk-user")
    key = _load_or_create_key()
    expected = "runtime"
    if kind == "backend":
        token, expected = seal(key, "backend", raw), "backend"
    elif kind in ("raw", "query_raw"):
        token = raw
    else:
        extra = {"act": {"sub": "parent"}} if kind == "delegated" else {"typ": "service"}
        token = auth_harness.issue_token(sub="sdk-user", preferred_username="SDK User", extra_claims=extra)
    sdk_client.cookies.clear()
    payload = _extension_login(sdk_client, query_token=token) if kind == "query_raw" else _extension_login(sdk_client, {"Authorization": "Bearer " + token})
    assert open_credential(key, payload["access_token"])[0] == expected
    if kind in ("raw", "backend"):
        refreshed = sdk_client.post("/api/auth/extension/refresh", headers={"Authorization": "Bearer " + token})
        assert refreshed.status_code == 200
        assert open_credential(key, refreshed.json()["access_token"])[0] == expected


@pytest.mark.parametrize("transport", ["query", "bearer"])
@pytest.mark.usefixtures("extension_redis")
def test_extension_raw_pat_with_invalid_cookie_never_gains_owner(
    sdk_client, auth_harness, transport,
):
    from blade_agent.server.purpose_credentials import open_credential
    from blade_agent.server.service_auth import _load_or_create_key

    _issue_sdk_pat(sdk_client)
    raw = deps.get_user_model_pat("sdk-user")
    sdk_client.cookies.clear()
    sdk_client.cookies.set(auth_harness.config.cookie.name, "unverified-login-cookie")
    headers = {"Authorization": "Bearer " + raw}
    payload = (_extension_login(sdk_client, query_token=raw) if transport == "query"
               else _extension_login(sdk_client, headers))
    key = _load_or_create_key()
    assert open_credential(key, payload["access_token"]) == ("runtime", raw)
    for endpoint in ("session-token", "refresh"):
        response = sdk_client.post("/api/auth/extension/" + endpoint, headers=headers)
        assert response.status_code == 200
        assert open_credential(key, response.json()["access_token"]) == ("runtime", raw)


@pytest.mark.parametrize("platform", ["android", "desktop"])
@pytest.mark.parametrize("source", ["owner", "backend", "runtime", "pat"])
def test_native_session_retains_verified_purpose_through_me(sdk_client, platform, source):
    from blade_agent.server.purpose_credentials import open_credential, seal
    from blade_agent.server.service_auth import _load_or_create_key

    if source != "owner":
        backend = _issue_sdk_pat(sdk_client)
        _, raw = open_credential(_load_or_create_key(), backend)
        sdk_client.cookies.clear()
        sdk_client.cookies.set(
            SDK_PAT_COOKIE_NAME,
            raw if source == "pat" else seal(_load_or_create_key(), source, raw),
        )
    origin = str(sdk_client.base_url).rstrip("/")
    code = (_android_code if platform == "android" else _desktop_code)(sdk_client, origin=origin)
    body = {
        "code": code, "state": STATE, "client_origin": origin,
        platform + "_app": "ba", "code_verifier": "a" * 43,
    }
    if platform == "desktop":
        body["callback_uri"] = "http://127.0.0.1:23456/auth/callback"
    if source == "owner":
        # The interactive proof belongs exclusively to the BA native session endpoint.
        assert sdk_client.post("/api/auth/sdk/token", json=body, headers=_exchange_headers(origin)).status_code == 400
    sdk_client.cookies.clear()
    response = sdk_client.post("/api/auth/sdk/" + platform + "-session", json=body, headers=_exchange_headers(origin))
    assert response.status_code == 200, response.text
    wire = next(iter(sdk_client.cookies.values()))
    expected = "runtime" if source == "pat" else source
    assert open_credential(_load_or_create_key(), wire)[0] == expected
    profile = sdk_client.get("/api/auth/me")
    if expected == "runtime":
        assert profile.status_code == 403
    else:
        assert profile.status_code == 200
        assert profile.json()["token"] == wire


def test_me_preserves_connection_credentials(sdk_client):
    owner_cookie = next(iter(sdk_client.cookies.values()))
    assert sdk_client.get("/api/auth/me").json()["token"] == owner_cookie
    from blade_agent.server.purpose_credentials import open_credential, seal
    from blade_agent.server.service_auth import _load_or_create_key

    backend = _issue_sdk_pat(sdk_client)
    _, raw = open_credential(_load_or_create_key(), backend)
    extension = sdk_client.post("/api/auth/extension/refresh", headers={
        "Authorization": "Bearer " + seal(_load_or_create_key(), "owner", raw),
    })
    assert extension.status_code == 200, extension.text
    owner = extension.json()["access_token"]
    sdk_client.cookies.clear()
    for wire in (owner, backend):
        response = sdk_client.get("/api/auth/me", headers={"Authorization": "Bearer " + wire})
        assert response.status_code == 200, response.text
        assert response.json()["token"] == wire


def test_native_socket_credential_fixture(sdk_client, monkeypatch):
    """Export actual HTTP credentials to the opt-in Go Socket.IO regression."""
    import json
    import os
    from blade_agent.server import service_auth
    from blade_agent.server.purpose_credentials import open_credential

    destination = os.environ.get("NATIVE_CREDENTIAL_FIXTURE")
    if not destination:
        pytest.skip("called by Go native credential integration")
    monkeypatch.setattr(service_auth, "_cached_key", b"k" * 32)
    login_name, login_cookie = next(iter(sdk_client.cookies.items()))
    records = []
    for platform in ("android", "desktop"):
        sdk_client.cookies.clear()
        sdk_client.cookies.set(login_name, login_cookie)
        origin = str(sdk_client.base_url).rstrip("/")
        code = (_android_code if platform == "android" else _desktop_code)(sdk_client, origin=origin)
        body = {"code": code, "state": STATE, "client_origin": origin, platform + "_app": "ba", "code_verifier": "a" * 43}
        if platform == "desktop":
            body["callback_uri"] = "http://127.0.0.1:23456/auth/callback"
        sdk_client.cookies.clear()
        result = sdk_client.post("/api/auth/sdk/" + platform + "-session", json=body, headers=_exchange_headers(origin))
        assert result.status_code == 200, result.text
        profile = sdk_client.get("/api/auth/me")
        assert profile.status_code == 200, profile.text
        records.append({"name": platform, "token": profile.json()["token"], "owner": True})
    sdk_client.cookies.clear()
    sdk_client.cookies.set(login_name, login_cookie)
    backend = _issue_sdk_pat(sdk_client)
    sdk_client.cookies.clear()
    sdk_client.cookies.set(login_name, backend)
    profile = sdk_client.get("/api/auth/me")
    assert profile.status_code == 200, profile.text
    records.append({"name": "sdk", "token": profile.json()["token"], "owner": False})
    _, raw = open_credential(service_auth._load_or_create_key(), backend)
    sdk_client.cookies.clear()
    profile = sdk_client.get("/api/auth/me", headers={"Authorization": "Bearer " + raw})
    assert profile.status_code == 200, profile.text
    records.append({"name": "pat", "token": profile.json()["token"] or raw, "owner": False})
    Path(destination).touch(mode=0o600)
    Path(destination).write_text(json.dumps(records))


@pytest.mark.parametrize("kind", [CONFIRMATION_KIND, AUTHORIZATION_CODE_KIND])
def test_owner_proof_cannot_be_stored_as_generic_sdk_grant(tmp_path, kind):
    with pytest.raises(ValueError, match="native authorization"):
        SdkAuthorizationStore(tmp_path / "auth.db").create(
            kind="owner:" + kind, user_id="owner", client_origin=CLIENT_ORIGIN, state=STATE,
        )
