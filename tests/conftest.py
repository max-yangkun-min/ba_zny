"""Pytest 公共 fixture 与认证测试桩。"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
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


class _TestProvisioner(BladeAgentProvisioner):
    """Keep test identity mapping real without inheriting request wall-clock budget."""

    _fixture_budget_seconds = 5.0

    async def provision_user(self, claims):
        return await asyncio.to_thread(
            self._provision_user_sync,
            claims,
            budget_seconds=self._fixture_budget_seconds,
        )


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
        self.revoke_calls: list[str] = []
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
        user_db.set_provision_budget_seconds(_TestProvisioner._fixture_budget_seconds)
        auth = BladeAuth(
            self.config,
            provisioner=_TestProvisioner(user_db),
            me_serializer=auth_setup_module._build_me_serializer(user_db),
        )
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
  mock: true
  mock_users:
    - sub: test-mock-user
      preferred_username: test-mock-user

cookie:
  name: blade_token
  secure: false
  same_site: lax

jwks_cache_ttl_seconds: 300
"""


# casdoor 登录重定向/回调流程测试用：非 mock 模式。SDK 0.4.13 起 mock 登录会
# short-circuit 直接 mint（不跳 Casdoor），所以「测真 authorize→callback 重定向」
# 必须走 mock:false，靠 build_auth 换入的 FakeVerifier / FakeOidcClient 离线兜底。
_AUTH_YAML_CONTENT_REALMODE = _AUTH_YAML_CONTENT.replace("mock: true", "mock: false")


@pytest.fixture
def auth_yaml(
    auth_test_configs: dict[bool, tuple[Path, AuthConfig]],
    request: pytest.FixtureRequest,
) -> Path:
    real_flow = request.node.get_closest_marker("casdoor_real_flow") is not None
    return auth_test_configs[real_flow][0]


@pytest.fixture(scope="session")
def auth_test_configs(
    tmp_path_factory: pytest.TempPathFactory,
) -> dict[bool, tuple[Path, AuthConfig]]:
    root = tmp_path_factory.mktemp("auth-config")
    configs: dict[bool, tuple[Path, AuthConfig]] = {}
    for real_flow, content in (
        (False, _AUTH_YAML_CONTENT),
        (True, _AUTH_YAML_CONTENT_REALMODE),
    ):
        path = root / ("real.yaml" if real_flow else "mock.yaml")
        path.write_text(content, encoding="utf-8")
        configs[real_flow] = (path, AuthConfig.from_yaml(path))
    return configs


@pytest.fixture
def auth_harness(
    auth_test_configs: dict[bool, tuple[Path, AuthConfig]],
    request: pytest.FixtureRequest,
) -> AuthHarness:
    real_flow = request.node.get_closest_marker("casdoor_real_flow") is not None
    config = auth_test_configs[real_flow][1].model_copy(deep=True)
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
def bypass_license_gate(request, monkeypatch: pytest.MonkeyPatch) -> None:
    """默认放行 license 门（spec 260707-license-fail-close）。

    改造后 license 门是 fail-close：未配置 / bo 不可达 → 拒。测试夹具默认不配
    license（也没有真 bo），若不 stub，`require_valid_license` 会把每个走鉴权的
    测试都拦成 403。这里把整机门 stub 成放行，让不关心 license 的测试维持原状。

    license 行为本身的测试用 ``@pytest.mark.real_license`` 标记，本 fixture 见到
    标记即不 stub，让它们直接验真实的 fail-close / 宽限逻辑。
    """
    if request.node.get_closest_marker("real_license") is not None:
        return

    from blade_agent.services import license_client as license_client_module

    async def _allow(self, token=None):  # noqa: ANN001
        return None

    monkeypatch.setattr(
        license_client_module.LicenseClient, "require_valid_license", _allow
    )
    license_client_module.reset_license_client()


@pytest.fixture(autouse=True)
def configure_test_memory_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    import blade_agent.host.engine as engine_module

    monkeypatch.setattr(
        engine_module,
        "create_mem0_client",
        lambda config: FakeMem0Client(),
    )


@pytest.fixture(autouse=True)
def isolated_session_message_queue(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """给每个用例一个独立的会话消息队列。

    ``register_handlers`` 会把队列服务接到 socket 层，``chat:stop`` 与运行收尾也
    都用它；不隔离的话用例会共用仓库工作区的 ``.sessions.db``，既互相干扰又会往
    仓库里写状态。连接是按需建立的，不用队列的用例不会因此变慢。
    """
    import blade_agent.server.deps as deps_module
    from blade_agent.server.session_message_queue import (
        SessionMessageQueueService,
        SessionMessageQueueStore,
    )

    service = SessionMessageQueueService(
        SessionMessageQueueStore(tmp_path / "session-message-queue.db")
    )
    monkeypatch.setattr(deps_module, "_session_message_queue", service)


@pytest.fixture
def user_db(tmp_path) -> UserDB:
    db_path = tmp_path / "test-oauth.db"
    db = UserDB(db_path)
    yield db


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

# Route-only suites opt in; production-wiring and process tests remain fail closed.
from tests._helpers.app_runtime import offline_app_runtime as offline_app_runtime  # noqa: E402

from tests._helpers.model_http import offline_model_http as offline_model_http  # noqa: E402
from tests._helpers.model_http import offline_model_metadata as offline_model_metadata  # noqa: E402


@pytest.fixture
def sandbox_tag_backing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> Callable[[str], list[tuple[str, list[str]]]]:
    """Back fake filesystem tag requests locally without changing virtual paths."""
    from blade_agent.host.tool_host import file_ops

    real_set_file_tags = file_ops.set_file_tags

    def install(display_root: str) -> list[tuple[str, list[str]]]:
        requests: list[tuple[str, list[str]]] = []

        def set_backed_tags(path: str, tags: list[str]) -> None:
            relative = Path(path).relative_to(display_root)
            assert ".." not in relative.parts
            backing = tmp_path / "tag-backing" / relative
            backing.parent.mkdir(parents=True, exist_ok=True)
            backing.touch()
            requests.append((path, tags))
            real_set_file_tags(backing, tags)

        monkeypatch.setattr(file_ops, "set_file_tags", set_backed_tags)
        return requests

    return install
