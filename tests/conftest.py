"""Pytest 公共 fixture 与认证测试桩。"""

from __future__ import annotations

import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from blade_auth_client import AuthConfig, create_auth_router, make_current_user_dep, make_require_auth_dep
from blade_auth_client.errors import CasdoorError, InvalidTokenError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.middleware.sessions import SessionMiddleware

sys.path.insert(0, str(Path(__file__).parent))
from auth_test_utils import set_current_auth_harness

from blade_agent.server import auth_setup as auth_setup_module  # noqa: E402
from blade_agent.server.auth import UserDB  # noqa: E402
from blade_agent.server.auth_setup import BladeAgentProvisioner, ServerAuthRuntime  # noqa: E402


class FakeTokenVerifier:
    def __init__(self) -> None:
        self.claims_by_token: dict[str, dict[str, Any]] = {}

    async def verify(self, token: str) -> dict[str, Any]:
        claims = self.claims_by_token.get(token)
        if claims is None:
            raise InvalidTokenError("Token is invalid")
        return dict(claims)


class FakeOidcClient:
    def __init__(self) -> None:
        self.exchange_calls: list[dict[str, str]] = []
        self.tokens_by_code: dict[str, str] = {}

    async def exchange_code(self, code: str, redirect_uri: str) -> str:
        self.exchange_calls.append({"code": code, "redirect_uri": redirect_uri})
        token = self.tokens_by_code.get(code)
        if token is None:
            raise CasdoorError("bad authorization code")
        return token


@dataclass
class AuthHarness:
    config: AuthConfig
    verifier: FakeTokenVerifier
    oidc_client: FakeOidcClient
    issued_tokens: dict[str, dict[str, Any]]
    _counter: int = 0

    def issue_token(
        self,
        *,
        sub: str,
        preferred_username: str | None = None,
        name: str | None = None,
        email: str | None = None,
        picture: str | None = None,
        extra_claims: dict[str, Any] | None = None,
    ) -> str:
        self._counter += 1
        token = f"token-{self._counter}"
        claims: dict[str, Any] = {
            "sub": sub,
            "iss": self.config.casdoor_endpoint,
            "aud": [self.config.casdoor_client_id],
        }
        if preferred_username is not None:
            claims["preferred_username"] = preferred_username
        if name is not None:
            claims["name"] = name
        if email is not None:
            claims["email"] = email
        if picture is not None:
            claims["picture"] = picture
        if extra_claims:
            claims.update(extra_claims)
        self.issued_tokens[token] = claims
        self.verifier.claims_by_token[token] = claims
        return token

    def register_code(self, code: str, token: str) -> None:
        self.oidc_client.tokens_by_code[code] = token

    def build_runtime(self, user_db: UserDB) -> ServerAuthRuntime:
        provisioner = BladeAgentProvisioner(user_db)
        optional_user_dep = make_current_user_dep(
            self.config,
            verifier=self.verifier,
            provisioner=provisioner,
        )
        required_user_dep = make_require_auth_dep(
            self.config,
            verifier=self.verifier,
            provisioner=provisioner,
        )
        auth_router = create_auth_router(
            self.config,
            verifier=self.verifier,
            provisioner=provisioner,
            oidc_client=self.oidc_client,
        )
        return ServerAuthRuntime(
            config=self.config,
            verifier=self.verifier,
            oidc_client=self.oidc_client,
            provisioner=provisioner,
            auth_router=auth_router,
            optional_user_dep=optional_user_dep,
            required_user_dep=required_user_dep,
            session_secret="test-session-secret",
        )


@pytest.fixture
def auth_harness() -> AuthHarness:
    config = AuthConfig(
        casdoor_endpoint="https://casdoor.example",
        casdoor_client_id="blade-agent",
        casdoor_client_secret="blade-secret",
        internal_casdoor_endpoint="http://127.0.0.1:19000",
        public_casdoor_port=19000,
        callback_base_url="http://localhost:8020/api/auth/oauth/casdoor/callback",
    )
    return AuthHarness(
        config=config,
        verifier=FakeTokenVerifier(),
        oidc_client=FakeOidcClient(),
        issued_tokens={},
    )


@pytest.fixture(autouse=True)
def configure_test_auth(
    monkeypatch: pytest.MonkeyPatch,
    auth_harness: AuthHarness,
) -> None:
    set_current_auth_harness(auth_harness)
    monkeypatch.setenv("BLADE_AUTH_CASDOOR_CLIENT_ID", auth_harness.config.casdoor_client_id)
    monkeypatch.setenv(
        "BLADE_AUTH_CASDOOR_CLIENT_SECRET",
        auth_harness.config.casdoor_client_secret,
    )
    monkeypatch.setenv(
        "BLADE_AUTH_INTERNAL_CASDOOR_ENDPOINT",
        auth_harness.config.internal_casdoor_endpoint,
    )
    monkeypatch.setenv(
        "BLADE_AUTH_PUBLIC_CASDOOR_PORT",
        str(auth_harness.config.public_casdoor_port),
    )
    monkeypatch.setenv("BLADE_AUTH_CASDOOR_ENDPOINT", auth_harness.config.casdoor_endpoint or "")
    monkeypatch.setenv("BLADE_AUTH_SESSION_SECRET", "test-session-secret")
    monkeypatch.setattr(
        auth_setup_module,
        "build_auth_runtime",
        lambda user_db: auth_harness.build_runtime(user_db),
    )
    monkeypatch.setattr(auth_setup_module, "_auth_runtime", None)


@pytest.fixture
def user_db() -> UserDB:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    db = UserDB(Path("/tmp/test-oauth.db"), conn=conn)
    try:
        yield db
    finally:
        conn.close()


@pytest.fixture
def app(user_db: UserDB) -> FastAPI:
    auth_setup_module.init_auth(user_db)
    app = FastAPI()
    app.add_middleware(SessionMiddleware, secret_key="test-session-secret")
    app.include_router(auth_setup_module.get_auth_runtime().auth_router, prefix="/api/auth")
    return app


@pytest.fixture
def client(app: FastAPI) -> TestClient:
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def make_auth_headers(auth_harness: AuthHarness):
    def _make_auth_headers(
        *,
        sub: str = "u1",
        username: str = "tester",
        picture: str | None = None,
    ) -> dict[str, str]:
        token = auth_harness.issue_token(
            sub=sub,
            preferred_username=username,
            picture=picture,
        )
        return {"Authorization": f"Bearer {token}"}

    return _make_auth_headers
