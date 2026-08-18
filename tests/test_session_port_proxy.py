from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import session_port_proxy


def _auth(user_id: str = "user-1") -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def test_target_url_strips_platform_token_and_keeps_other_query() -> None:
    url = session_port_proxy._target_url(
        3000,
        "assets/app.js",
        "token=secret&debug=1&empty=&debug=2",
    )

    assert url == "http://127.0.0.1:3000/assets/app.js?debug=1&empty=&debug=2"


def test_target_url_supports_root_path() -> None:
    assert session_port_proxy._target_url(3000, "", "") == "http://127.0.0.1:3000/"


def test_require_owned_sandbox_port_accepts_user_block(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(
            id=session_id,
            user_id="user-1",
        )
    )
    pool = SimpleNamespace(
        list_user_block=lambda user_id: [
            SimpleNamespace(host_port=3000),
            SimpleNamespace(host_port=3001),
        ]
    )

    monkeypatch.setattr(session_port_proxy, "get_engine", lambda: engine)
    monkeypatch.setattr(session_port_proxy, "get_sandbox_port_pool", lambda: pool)
    monkeypatch.setattr(session_port_proxy, "_is_daemon_session", lambda _sid: False)

    session_port_proxy._require_owned_sandbox_port("session-1", 3000, _auth())


def test_require_owned_sandbox_port_rejects_other_user(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(
            id=session_id,
            user_id="user-2",
        )
    )

    monkeypatch.setattr(session_port_proxy, "get_engine", lambda: engine)
    monkeypatch.setattr(session_port_proxy, "_is_daemon_session", lambda _sid: False)

    with pytest.raises(HTTPException) as exc_info:
        session_port_proxy._require_owned_sandbox_port("session-1", 3000, _auth())

    assert exc_info.value.status_code == 403


def test_require_owned_sandbox_port_rejects_port_outside_user_block(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(
            id=session_id,
            user_id="user-1",
        )
    )
    pool = SimpleNamespace(
        list_user_block=lambda user_id: [SimpleNamespace(host_port=3001)]
    )

    monkeypatch.setattr(session_port_proxy, "get_engine", lambda: engine)
    monkeypatch.setattr(session_port_proxy, "get_sandbox_port_pool", lambda: pool)
    monkeypatch.setattr(session_port_proxy, "_is_daemon_session", lambda _sid: False)

    with pytest.raises(HTTPException) as exc_info:
        session_port_proxy._require_owned_sandbox_port("session-1", 3000, _auth())

    assert exc_info.value.status_code == 403
