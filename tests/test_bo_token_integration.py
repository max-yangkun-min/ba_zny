"""确认：从 blade-oauth(bo) 拿到的令牌，能直接走 blade-agent 的 SDK。

用 blade-agent 自己的非 mock 配置（configs/oauth_config.v2.yaml +
BLADE_SERVICE_OAUTH_URL），从 bo client_credentials 现签一个 service token，再走
blade-agent 业务实际调用的 `BladeAuth.verify()`（= api_key_middleware / socketio
里的 get_auth().verify()）做验签。bo 不可达时自动 skip。

跑：
    .venv/bin/python -m pytest tests/test_bo_token_integration.py -v -s
"""

from __future__ import annotations

from pathlib import Path

import httpx
import pytest

from blade_auth_client import BladeAuth
from blade_agent.server.auth_setup import load_auth_config

pytestmark = pytest.mark.e2e

BO_URL = "http://127.0.0.1:19000"
CONFIG = Path(__file__).resolve().parents[1] / "configs" / "oauth_config.v2.yaml"
# bo 里已注册的 client（conf/blade_oauth_init.json）
CLIENT_ID = "blade-agent"
CLIENT_SECRET = "blade-agent-secret"
SCOPE = "agent.run"


class _DummyProvisioner:
    """verify() 不会触发 provision，仅为构造 BladeAuth。"""

    async def provision_user(self, claims):  # noqa: D401, ANN001
        raise NotImplementedError


def _bo_up() -> bool:
    try:
        httpx.get(f"{BO_URL}/.well-known/openid-configuration", timeout=2.0).raise_for_status()
        return True
    except Exception:
        return False


@pytest.mark.asyncio
async def test_bo_token_is_accepted_by_blade_agent_sdk(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if not _bo_up():
        pytest.skip(f"bo 未运行({BO_URL})，跳过 token 互通集成测试")

    # 1) 从 bo 现签一个 service token（模拟 blade-agent 自身/上游签发的真令牌）
    resp = httpx.post(
        f"{BO_URL}/oauth/token",
        data={
            "grant_type": "client_credentials",
            "client_id": CLIENT_ID,
            "client_secret": CLIENT_SECRET,
            "scope": SCOPE,
        },
        timeout=5.0,
    )
    resp.raise_for_status()
    token = resp.json()["access_token"]
    assert token

    # 2) 用 blade-agent 自己的非 mock 配置构造 SDK 门面
    monkeypatch.setenv("OAUTH_CONFIG_YAML_PATH", str(CONFIG))
    monkeypatch.setenv("BLADE_SERVICE_OAUTH_URL", BO_URL)
    config = load_auth_config()
    assert config.oauth.mock is False
    auth = BladeAuth(config, provisioner=_DummyProvisioner())

    # 3) 走 blade-agent 业务实际的验签入口
    claims = await auth.verify(token)

    print(
        f"\n[bo→blade-agent SDK] ✅ 认: sub={claims.sub} "
        f"typ={getattr(claims, 'typ', None)} scope={getattr(claims, 'scope', None)}"
    )
    assert claims.sub == f"client:{CLIENT_ID}"
    assert getattr(claims, "typ", None) == "service"
