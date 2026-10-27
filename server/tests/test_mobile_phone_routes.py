"""手机接入的路由：账号级设备管理、会话级启用与画面信令、隧道接入口。

覆盖的是产品语义与守卫：跨用户 404、未启用 403、沙盒休眠时列表照常返回、
WHEP 是纯文本 SDP 而不是 JSON、隧道接入口不接受用户 token。
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from types import SimpleNamespace
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import _phone_tunnel, deps
from blade_agent.server.phone_connector_config import PhoneConnectorSettingsStore
from blade_agent.server.phone_device_store import PhoneDeviceStore
from blade_agent.server.routes import mobile_phone_repo


def _reset_db_cache() -> None:
    from blade_agent.server import db as db_module

    db_module.dispose_all()


@dataclass
class FakeSession:
    id: str
    user_id: str
    shared: bool = False


class FakeEngine:
    def __init__(self, sessions: dict[str, FakeSession]) -> None:
        self._sessions = sessions
        self.warmups: list[tuple[str, str]] = []

    def get_session(self, session_id: str):  # noqa: ANN201
        return self._sessions.get(session_id)

    async def warmup_user_sandbox(self, user_id: str, *, source: str = "", force: bool = False):  # noqa: ANN201
        self.warmups.append((user_id, source))
        return None


@dataclass
class Harness:
    client: TestClient
    store: PhoneDeviceStore
    engine: FakeEngine


def _auth(user_id: str):
    return SimpleNamespace(user_id=user_id)


def _harness(tmp_path: Path, *, user_id: str = "u1") -> Harness:
    _reset_db_cache()
    store = PhoneDeviceStore(tmp_path / "sessions.db")
    engine = FakeEngine({"s1": FakeSession("s1", "u1"), "s2": FakeSession("s2", "u2")})
    app = FastAPI()
    app.include_router(mobile_phone_repo.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_phone_device_store] = lambda: store
    # 连接器下载地址的存储：默认值即可，用例不断言它的内容。
    app.dependency_overrides[deps.get_phone_connector_store] = lambda: (
        PhoneConnectorSettingsStore(tmp_path / "sessions.db")
    )
    return Harness(TestClient(app), store, engine)


def _claim(harness: Harness, *, user_id: str = "u1", label: str = "Pixel 8") -> str:
    """用该用户的接入密钥登记一台手机——这是现在唯一的入口。"""
    key = harness.store.get_or_create_key(user_id)
    device = harness.store.claim_device(
        key, serial="SN-1", label=label, model=label, android_version="15"
    )
    assert device is not None
    return device.id


@pytest.fixture(autouse=True)
def _offline_tunnel(monkeypatch: pytest.MonkeyPatch) -> None:
    """默认让隧道服务"问不到"，这样列表用例不需要一台真的沙盒。"""

    async def unavailable(*args: Any, **kwargs: Any) -> Any:
        raise _phone_tunnel.TunnelUnavailable("沙盒已休眠", dormant=True)

    monkeypatch.setattr(_phone_tunnel, "mobiled_request", unavailable)


# ----------------------------------------------------------------- 账号级


def test_key_endpoint_returns_key_and_server_address(tmp_path: Path) -> None:
    """设置页只需要两样东西：密钥本身，和手机该填的服务器地址。

    ``hub_url`` 是**服务器地址本身**（origin），不带 `/api/mobile/hub`：用户
    看到的是一个能一眼认出的地址，隧道路径由 App 自己补。
    """
    harness = _harness(tmp_path)
    body = harness.client.get("/api/phone/key").json()

    assert body["key"].startswith("pk_")
    assert body["hub_url"] == "http://testserver"
    assert not body["hub_url"].endswith("/api/mobile/hub")


def test_key_endpoint_is_stable_across_calls(tmp_path: Path) -> None:
    """每次打开设置页都换钥匙，会让用户已经配好的手机集体掉线。"""
    harness = _harness(tmp_path)
    first = harness.client.get("/api/phone/key").json()["key"]
    assert harness.client.get("/api/phone/key").json()["key"] == first


def test_reset_rotates_the_key(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    old = harness.client.get("/api/phone/key").json()["key"]
    new = harness.client.post("/api/phone/key/reset").json()["key"]

    assert new != old
    assert harness.store.verify_key(old) is None
    assert harness.store.verify_key(new) == "u1"


def test_revoke_invalidates_the_key_but_keeps_devices(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    old = harness.client.get("/api/phone/key").json()["key"]
    phone_id = _claim(harness, user_id="u1")

    assert harness.client.delete("/api/phone/key").status_code == 200
    assert harness.store.verify_key(old) is None
    # 作废的是钥匙，不是设备记录：换钥匙重连应该复用同一行。
    assert harness.store.get_device(phone_id, "u1") is not None


def test_list_devices_reports_offline_when_sandbox_dormant(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    _claim(harness)

    body = harness.client.get("/api/phone/devices").json()
    assert len(body["phones"]) == 1
    assert body["phones"][0]["online"] is False
    assert body["phones"][0]["enabled"] is False


def test_list_devices_marks_online_from_the_live_connection(tmp_path: Path) -> None:
    """在线只看手机有没有连着 BA，不看沙盒里 adb 能不能用。

    这两件事混在一起时，用户的手机明明连着却显示离线，然后被引导去排查网络。
    """
    harness = _harness(tmp_path)
    _claim(harness)
    assert harness.client.get("/api/phone/devices").json()["phones"][0]["online"] is False

    mobile_phone_repo._phone_connections.add("u1", "SN-1")
    try:
        body = harness.client.get("/api/phone/devices").json()
        assert body["phones"][0]["online"] is True
    finally:
        mobile_phone_repo._phone_connections.remove("u1", "SN-1")
    assert harness.client.get("/api/phone/devices").json()["phones"][0]["online"] is False


def test_remove_device_is_scoped_to_owner(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    other = _harness(tmp_path, user_id="u2")

    assert other.client.delete(f"/api/phone/devices/{phone_id}").status_code == 404
    assert harness.client.delete(f"/api/phone/devices/{phone_id}").status_code == 200


# ----------------------------------------------------------------- 会话级


def test_session_list_requires_ownership(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    _claim(harness)
    # s2 belongs to u2; u1 must not read it at all. The shared helper answers
    # 403 for a session owned by somebody else and 404 when it does not exist,
    # and this endpoint deliberately reuses that same semantic.
    assert harness.client.get("/api/sessions/s2/phones").status_code == 403
    assert harness.client.get("/api/sessions/missing/phones").status_code == 404


def test_session_list_marks_enabled_only_for_this_session(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)

    harness.client.put(f"/api/sessions/s1/phones/{phone_id}/enabled", json={"enabled": True})
    body = harness.client.get("/api/sessions/s1/phones").json()
    assert body["phones"][0]["enabled"] is True


def test_enable_is_idempotent_and_reversible(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    url = f"/api/sessions/s1/phones/{phone_id}/enabled"

    first = harness.client.put(url, json={"enabled": True}).json()
    second = harness.client.put(url, json={"enabled": True}).json()
    assert (first["enabled"], second["enabled"]) == (True, True)

    off = harness.client.put(url, json={"enabled": False}).json()
    assert off["enabled"] is False


def test_enable_rejects_foreign_session(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    resp = harness.client.put(f"/api/sessions/s2/phones/{phone_id}/enabled", json={"enabled": True})
    assert resp.status_code == 403


def test_enable_rejects_foreign_phone(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    other_id = _claim(harness, user_id="u2", label="Other")
    resp = harness.client.put(f"/api/sessions/s1/phones/{other_id}/enabled", json={"enabled": True})
    assert resp.status_code == 404


def test_health_requires_enabled_phone(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    resp = harness.client.get(f"/api/sessions/s1/phones/{phone_id}/health")
    assert resp.status_code == 403


def test_health_reports_dormant_sandbox(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    harness.client.put(f"/api/sessions/s1/phones/{phone_id}/enabled", json={"enabled": True})

    body = harness.client.get(f"/api/sessions/s1/phones/{phone_id}/health").json()
    assert body["online"] is False
    assert body["dormant"] is True
    assert body["reason"]


def test_health_forwards_pipeline_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    harness.client.put(f"/api/sessions/s1/phones/{phone_id}/enabled", json={"enabled": True})

    async def status(*args: Any, **kwargs: Any) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "online": True,
                "pipeline": {
                    "running": True,
                    "last_frame_ago_ms": 120,
                    "viewers": 1,
                    "width": 1080,
                    "height": 2400,
                    "codec": "h264",
                },
            },
        )

    monkeypatch.setattr(_phone_tunnel, "mobiled_request", status)
    body = harness.client.get(f"/api/sessions/s1/phones/{phone_id}/health").json()
    assert body["online"] is True
    assert body["pipeline"]["width"] == 1080
    assert body["pipeline"]["last_frame_ago_ms"] == 120


def test_whep_returns_sdp_not_json(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    harness.client.put(f"/api/sessions/s1/phones/{phone_id}/enabled", json={"enabled": True})

    captured: dict[str, Any] = {}

    async def whep(engine: object, user_id: str, method: str, path: str, **kwargs: Any) -> httpx.Response:
        captured["path"] = path
        captured["content"] = kwargs.get("content")
        captured["headers"] = kwargs.get("headers")
        return httpx.Response(201, text="v=0 answer", headers={"content-type": "application/sdp"})

    monkeypatch.setattr(_phone_tunnel, "mobiled_request", whep)
    resp = harness.client.post(
        f"/api/sessions/s1/phones/{phone_id}/whep",
        content=b"v=0 offer",
        headers={"content-type": "application/sdp"},
    )

    assert resp.status_code == 201
    assert resp.text == "v=0 answer"
    assert resp.headers["content-type"].startswith("application/sdp")
    assert "device=SN-1" in captured["path"]
    assert captured["content"] == b"v=0 offer"


def test_whep_requires_offer_body(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    harness.client.put(f"/api/sessions/s1/phones/{phone_id}/enabled", json={"enabled": True})
    resp = harness.client.post(f"/api/sessions/s1/phones/{phone_id}/whep", content=b"")
    assert resp.status_code == 400


def test_wake_forgets_token_and_warmups(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    harness = _harness(tmp_path)
    phone_id = _claim(harness)
    harness.client.put(f"/api/sessions/s1/phones/{phone_id}/enabled", json={"enabled": True})

    forgotten: list[bool] = []
    from blade_agent.host.sandbox import _docker_mobiled as mobiled_module

    monkeypatch.setattr(mobiled_module, "forget_mobiled_token", lambda *a: forgotten.append(True))

    assert harness.client.post(f"/api/sessions/s1/phones/{phone_id}/wake").status_code == 200
    assert forgotten == [True]
    assert harness.engine.warmups == [("u1", "phone:wake")]


# ----------------------------------------------------------------- 隧道接入口


def test_hub_rejects_unknown_secret(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    with pytest.raises(Exception):
        with harness.client.websocket_connect(
            "/api/mobile/hub", headers={"authorization": "Bearer nope"}
        ):
            pass


def test_hub_requires_secret(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    with pytest.raises(Exception):
        with harness.client.websocket_connect("/api/mobile/hub"):
            pass


def test_hub_closes_with_reason_when_sandbox_dormant(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    key = harness.store.get_or_create_key("u1")
    hello = json.dumps({"secret": key, "serial": "SN-1", "name": "Pixel"}).encode() + b"\n"

    with pytest.raises(Exception):
        with harness.client.websocket_connect(
            "/api/mobile/hub", headers={"authorization": f"Bearer {key}"}
        ) as ws:
            ws.send_bytes(bytes([0]) + hello)
            ws.receive_bytes()


def test_tunnel_hello_matches_go_protocol() -> None:
    import json

    line = _phone_tunnel.tunnel_hello(
        "tok", serial="SN-1", name="Pixel", model="Pixel 8", android_version="15"
    )
    assert line.endswith(b"\n")
    payload = json.loads(line)
    assert payload == {
        "secret": "tok",
        "serial": "SN-1",
        "name": "Pixel",
        "model": "Pixel 8",
        "android_version": "15",
    }


def test_open_tunnel_sends_hello_first(monkeypatch: pytest.MonkeyPatch) -> None:
    sent: list[bytes] = []

    class FakeUpstream:
        def __init__(self) -> None:
            self.replies = [b'{"ok":true}\n']

        async def send(self, data: bytes) -> None:
            sent.append(bytes(data))

        async def recv(self) -> bytes:
            return self.replies.pop(0)

        async def close(self) -> None:
            return None

    async def endpoint(*args: Any, **kwargs: Any) -> _phone_tunnel.TunnelEndpoint:
        return _phone_tunnel.TunnelEndpoint(host_port=6410, token="svc")

    async def connect(*args: Any, **kwargs: Any) -> FakeUpstream:
        return FakeUpstream()

    monkeypatch.setattr(_phone_tunnel, "resolve_endpoint", endpoint)
    monkeypatch.setattr(_phone_tunnel, "internal_websocket", connect)

    upstream, verdict = asyncio.run(
        _phone_tunnel.open_tunnel(
            object(), "u1", serial="SN-1", name="Pixel", model="", android_version=""
        )
    )
    assert upstream is not None
    assert sent and sent[0].endswith(b"\n")
    # 用的是隧道服务自己的 token，不是手机的接入密钥：沙盒侧只用它确认
    # "这个连接来自被授权的 BA"，跟哪台手机无关。
    assert b"svc" in sent[0]
    assert verdict == b'\x00{"ok":true}\n' or verdict.endswith(b'{"ok":true}\n')


def test_open_tunnel_reports_rejection(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeUpstream:
        async def send(self, data: bytes) -> None:
            return None

        async def recv(self) -> bytes:
            return b'{"ok":false,"error":"bad token"}\n'

        async def close(self) -> None:
            return None

    async def endpoint(*args: Any, **kwargs: Any) -> _phone_tunnel.TunnelEndpoint:
        return _phone_tunnel.TunnelEndpoint(host_port=6410, token="svc")

    async def connect(*args: Any, **kwargs: Any) -> FakeUpstream:
        return FakeUpstream()

    monkeypatch.setattr(_phone_tunnel, "resolve_endpoint", endpoint)
    monkeypatch.setattr(_phone_tunnel, "internal_websocket", connect)

    # 手机上要看到的是能照着做的一句话，不是 "bad token" 这种运维细节——
    # 后者只进日志。
    with pytest.raises(_phone_tunnel.TunnelUnavailable, match="电脑端"):
        asyncio.run(
            _phone_tunnel.open_tunnel(
                object(), "u1", serial="SN-1", name="", model="", android_version=""
            )
        )


# ----------------------------------------------------------------- 隔离


def test_claim_is_scoped_to_the_key_owner(tmp_path: Path) -> None:
    """一台手机挂到哪个账号，完全由它用的是谁的密钥决定。

    跨用户隔离是平台安全不变量：手机一旦挂进别人的沙盒，就等于把用户真机上的
    adb 交给了别人。这里校验「密钥属于谁，设备就属于谁」。
    """
    harness = _harness(tmp_path)
    k1 = harness.store.get_or_create_key("u1")
    k2 = harness.store.get_or_create_key("u2")

    d1 = harness.store.claim_device(k1, serial="SN-1", label="P1", model=None, android_version=None)
    d2 = harness.store.claim_device(k2, serial="SN-1", label="P2", model=None, android_version=None)

    assert d1 is not None and d2 is not None
    assert d1.user_id == "u1"
    assert d2.user_id == "u2"
    assert d1.id != d2.id


def test_revoked_key_cannot_claim(tmp_path: Path) -> None:
    harness = _harness(tmp_path)
    key = harness.store.get_or_create_key("u1")
    harness.store.revoke_key("u1")

    assert harness.store.claim_device(key, serial="SN-1", label="P", model=None, android_version=None) is None
    assert harness.store.list_devices("u1") == []


def test_verify_key_returns_the_owner_not_the_caller(tmp_path: Path) -> None:
    """隧道接入口的 user_id 来自密钥，不是来自请求方。

    BA 用它去找"该用户正在跑的沙盒"——这是整条链路唯一的身份来源，认错人就
    等于把手机挂进别人的容器。
    """
    harness = _harness(tmp_path)
    key = harness.store.get_or_create_key("u1")

    assert harness.store.verify_key(key) == "u1"
    assert harness.store.verify_key("pk_deadbeef") is None


# ----------------------------------------------------------------- 连接器分发


def test_connector_url_defaults_to_the_built_in_endpoint(tmp_path: Path) -> None:
    """没配置时走服务端自带的下载端点——单机部署不需要额外步骤。"""
    harness = _harness(tmp_path)
    body = harness.client.get("/api/phone/key").json()
    assert body["connector_url"] == "/api/phone/connector.apk"


def test_connector_url_follows_admin_config(tmp_path: Path) -> None:
    """管理员配了静态地址就用它：部署方通常已经有自己的资源位置。"""
    from blade_agent.server.phone_connector_config import PhoneConnectorConfig

    harness = _harness(tmp_path)
    store = PhoneConnectorSettingsStore(tmp_path / "sessions.db")
    store.save(PhoneConnectorConfig(url="https://cdn.example.com/app.apk"))

    body = harness.client.get("/api/phone/key").json()
    assert body["connector_url"] == "https://cdn.example.com/app.apk"


def test_connector_config_rejects_unsafe_urls(tmp_path: Path) -> None:
    """地址会被放进二维码和 <a href>，伪协议必须在存储前挡掉。"""
    import pytest as _pytest

    from blade_agent.server.phone_connector_config import PhoneConnectorConfig

    with _pytest.raises(ValueError):
        PhoneConnectorConfig(url="javascript:alert(1)")
    with _pytest.raises(ValueError):
        PhoneConnectorConfig(url="file:///etc/passwd")


def test_connector_config_accepts_relative_and_absolute(tmp_path: Path) -> None:
    from blade_agent.server.phone_connector_config import PhoneConnectorConfig

    assert PhoneConnectorConfig(url="/static/app.apk").url == "/static/app.apk"
    assert PhoneConnectorConfig(url="http://10.0.0.5/app.apk").url == "http://10.0.0.5/app.apk"


def test_idle_phone_gets_a_reason_instead_of_a_silent_close() -> None:
    """沙盒没起来时，手机必须收到带原因的拒绝，而不是干等到超时。

    App 那边看到的是 "read reply: 连接被关闭（1000）"——一个看不出原因的失败，
    而真正的问题（沙盒没起、镜像太旧）明明就在手边。
    """
    import json

    from blade_agent.server.routes.mobile_phone_repo import _frame_data, _verdict

    payload = _frame_data(_verdict(False, "沙盒里的手机服务还没连上来"))
    assert payload[0] == 0, "带帧头，和 hub 的喇叭一致"
    body = json.loads(payload[1:].decode())
    assert body["ok"] is False
    assert "沙盒" in body["error"]
