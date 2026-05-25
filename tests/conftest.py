"""Pytest 公共 fixture 与认证测试桩。"""

from __future__ import annotations

import sqlite3
import sys

from blade_agent.host.asyncio_windows import configure_windows_subprocess_asyncio

configure_windows_subprocess_asyncio()
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from blade_auth_client import AuthConfig, BladeAuth
from blade_auth_client.casdoor.client import TokenSet
from blade_auth_client.errors import CasdoorError, InvalidTokenError
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.middleware.sessions import SessionMiddleware

sys.path.insert(0, str(Path(__file__).parent))
from auth_test_utils import set_current_auth_harness

from blade_agent.server import auth_setup as auth_setup_module  # noqa: E402
from blade_agent.server.auth import UserDB  # noqa: E402
from blade_agent.server.auth_setup import BladeAgentProvisioner  # noqa: E402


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
        self.refresh_calls: list[str] = []
        self.tokens_by_code: dict[str, str] = {}
        self.tokens_by_refresh: dict[str, str] = {}

    async def exchange_code(self, code: str, redirect_uri: str) -> TokenSet:
        self.exchange_calls.append({"code": code, "redirect_uri": redirect_uri})
        token = self.tokens_by_code.get(code)
        if token is None:
            raise CasdoorError("bad authorization code")
        refresh_token = f"refresh-for-{code}"
        # 同步登记到 refresh 表，让走 callback → /refresh 完整链路的测试不至于
        # 在 refresh() 那一步必然抛 invalid refresh token。测试想模拟 "refresh
        # 也失败" 的话直接 register_code 之后手动 pop tokens_by_refresh。
        self.tokens_by_refresh[refresh_token] = token
        return TokenSet(
            access_token=token,
            refresh_token=refresh_token,
            expires_in=604800,
        )

    async def refresh(self, refresh_token: str) -> TokenSet:
        self.refresh_calls.append(refresh_token)
        token = self.tokens_by_refresh.get(refresh_token)
        if token is None:
            raise CasdoorError("invalid refresh token")
        return TokenSet(
            access_token=token,
            refresh_token=refresh_token,
            expires_in=604800,
        )


class FakeMem0Client:
    def __init__(self) -> None:
        self.add_calls: list[dict[str, Any]] = []
        self.search_calls: list[dict[str, Any]] = []
        self.update_calls: list[dict[str, Any]] = []
        self.delete_calls: list[str] = []

    def add(self, messages, *, user_id=None, metadata=None, infer=True):
        self.add_calls.append(
            {"messages": messages, "user_id": user_id, "metadata": metadata, "infer": infer}
        )
        return {"id": f"mem0-{len(self.add_calls)}"}

    def search(self, query, *, user_id=None, filters=None, limit=None, top_k=None):
        self.search_calls.append(
            {"query": query, "user_id": user_id, "filters": filters, "limit": limit, "top_k": top_k}
        )
        return []

    def update(self, memory_id, data):
        self.update_calls.append({"memory_id": memory_id, "data": data})
        return {"id": memory_id, "memory": data}

    def delete(self, memory_id):
        self.delete_calls.append(memory_id)
        return {"id": memory_id}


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
            "iss": "https://casdoor.example",
            "aud": [self.config.oauth.client_id],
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

    def build_auth(self, user_db: UserDB) -> BladeAuth[Any]:
        """构造一个 BladeAuth，并把 HTTP 边界的 verifier / OidcClient 换成 fake。

        BladeAuth 内部 lazy 构造 router / require / current，它们 build 时会读
        ``self._verifier`` / ``self._oidc``，所以覆盖放在构造之后、任何业务调用
        之前即可。
        """
        auth = BladeAuth(self.config, provisioner=BladeAgentProvisioner(user_db))
        auth._verifier = self.verifier  # type: ignore[attr-defined]
        auth._oidc = self.oidc_client  # type: ignore[attr-defined]
        return auth


_AUTH_YAML_CONTENT = """\
oauth:
  client_id: blade-agent
  client_secret: blade-secret
  internal_endpoint: http://127.0.0.1:19000
  deploy_mode: box
  public_port: 19000
  fallback_endpoint: https://casdoor.example

cookie:
  name: blade_token
  secure: false
  same_site: lax

pat:
  signing_secret: test-pat-signing-secret-32-bytes

jwks_cache_ttl_seconds: 300
"""


@pytest.fixture
def auth_yaml(tmp_path: Path) -> Path:
    path = tmp_path / "oauth_config.yaml"
    path.write_text(_AUTH_YAML_CONTENT, encoding="utf-8")
    return path


@pytest.fixture
def auth_harness(auth_yaml: Path) -> AuthHarness:
    config = AuthConfig.from_yaml(auth_yaml)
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
    auth_yaml: Path,
) -> None:
    set_current_auth_harness(auth_harness)
    monkeypatch.setenv("OAUTH_CONFIG_YAML_PATH", str(auth_yaml))
    monkeypatch.setenv("BLADE_AUTH_SESSION_SECRET", "test-session-secret")
    monkeypatch.setattr(
        auth_setup_module,
        "_build_auth",
        lambda user_db: auth_harness.build_auth(user_db),
    )
    monkeypatch.setattr(auth_setup_module, "_auth", None)


@pytest.fixture(autouse=True)
def configure_test_memory_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    import blade_agent.host.engine as engine_module

    monkeypatch.setattr(
        engine_module,
        "create_mem0_client",
        lambda config: FakeMem0Client(),
    )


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
    app.include_router(auth_setup_module.get_auth().router, prefix="/api/auth")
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


@pytest.fixture(autouse=True)
def _bypass_skill_list_gate(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """默认关闭 RunSkillTool 的「先 list 再 run」前置校验。

    生产逻辑要求 LLM 必须先调 ListSkillTools 才能调 RunSkillTool；多数测试
    并不关心这条链路，会直接构造 RunSkillTool 调用。给 conftest 加一个 autouse
    旁路，避免每个测试都得手工 prelist。

    要测试这个 gate 本身的用例，给函数加 @pytest.mark.skill_list_gate。
    """
    if request.node.get_closest_marker("skill_list_gate"):
        return
    from blade_agent.host.tool_host.skill import SkillToolProvider

    monkeypatch.setattr(
        SkillToolProvider,
        "_has_listed_tools",
        lambda self, context, skill_id: True,
    )
