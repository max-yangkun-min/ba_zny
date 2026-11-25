"""多 worker 下平台级运行时配置的跨 worker 生效。

见 docs/specs/260914-cross-worker-platform-config/design.md 与 #1645。

这里覆盖的都是「不写测试就只会在多 worker 部署上静默出错」的东西：

- **开关与退化**：单 worker 部署一个字节都不该多发。
- **寻址**：按 entrypoint 的端口排布算出同伴，且不发给自己（会形成环路）。
- **尽力而为**：远端死了不影响管理员的保存请求，且不重试。
- **三个入口都得通知**：漏掉任何一个，那一类配置就退回本次修复前的行为。
  这是本仓库最高频的缺陷形态（改了一个入口漏了另一个），所以三个都各有一条。

真正的「两个 worker 分别持有各自 Engine」只有真多进程才验得出来，
单进程测试里两个 worker 其实是同一个对象，会假绿——那条在容器里手工跑。
"""

from __future__ import annotations

import itertools
import threading
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.llm.model_capabilities import (
    ExtractedModels,
    clear_model_capability_overrides,
    is_model_marked_text_only,
    mark_model_text_only,
)
from blade_agent.host.tool_host import WebAccessConfig
from blade_agent.server import deps, platform_config_fanout, service_auth
from blade_agent.server.http_admission import (
    PLATFORM_CONFIG_RELOAD_PATH,
    request_class,
)
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.model_catalog import ModelCatalogService
from blade_agent.server.platform_config_fanout import (
    PLATFORM_CONFIG_KINDS,
    RELOAD_PATH,
    VisionResetTarget,
    apply_reload,
    config_apply_lock,
    fanout_enabled,
    peer_service_urls,
    publish_reload,
)
from blade_agent.server.routes import (
    admin_model_config,
    admin_model_probe,
    admin_sandbox_limits,
    admin_web_access,
)
from blade_agent.server.routes.user_model_config import (
    USER_MODEL_CONFIG_PREFIX,
    build_user_app,
)
from blade_agent.server.runtime_model_config import RuntimeModelSettingsStore
from blade_agent.server.runtime_sandbox_limits import RuntimeSandboxLimitsStore
from blade_agent.server.web_access_config import WebAccessSettingsStore


@pytest.fixture(autouse=True)
def _clean_worker_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """worker 身份和启动配置不得继承前序应用夹具的进程全局状态。"""
    # These units inject their own Engine; _current_settings also reads the
    # process startup singleton, outside FastAPI's dependency overrides.
    monkeypatch.setattr(deps, "_runtime_model_config_store", None)
    monkeypatch.setattr(deps, "_startup_model_config", None)
    for name in (
        "BLADE_AGENT_PYTHON_WORKERS",
        "BLADE_AGENT_INTERNAL_PORT",
        "BLADE_AGENT_SERVICE_URL",
    ):
        monkeypatch.delenv(name, raising=False)


@pytest.fixture(autouse=True)
def _clean_capability_overrides() -> None:
    """text-only 标记是进程内全局状态，用例之间必须隔离。"""
    clear_model_capability_overrides()
    yield
    clear_model_capability_overrides()


class _Posted(list):
    """收集 publish_reload 发出去的请求，替掉真实的 httpx.Client。"""

    def __init__(self) -> None:
        super().__init__()
        self.lock = threading.Lock()
        self.client_kwargs: dict = {}
        self.gate: threading.Barrier | None = None

    def install(self, monkeypatch: pytest.MonkeyPatch, *, status: int = 200) -> None:
        posted = self

        class FakeClient:
            def __init__(self, **kwargs):  # noqa: ANN003, ANN204
                posted.client_kwargs = kwargs

            def __enter__(self):  # noqa: ANN204
                return self

            def __exit__(self, *args):  # noqa: ANN002, ANN204
                return False

            def post(self, url, json=None):  # noqa: ANN001, ANN202
                if posted.gate is not None:
                    posted.gate.wait(timeout=5)
                with posted.lock:
                    posted.append((url, json))
                return SimpleNamespace(status_code=status)

        monkeypatch.setattr(platform_config_fanout.httpx, "Client", FakeClient)


def test_fanout_is_off_for_a_single_worker() -> None:
    """不设 BLADE_AGENT_PYTHON_WORKERS 的部署行为完全不变。"""
    assert fanout_enabled() is False


def test_fanout_is_on_with_several_workers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")

    assert fanout_enabled() is True


def test_publish_sends_nothing_when_disabled(monkeypatch: pytest.MonkeyPatch) -> None:
    posted = _Posted()
    posted.install(monkeypatch)

    publish_reload("model")

    assert posted == []


def test_peers_follow_the_entrypoint_port_layout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """HTTP worker 是 internal_port + 2 * i。"""
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "3")
    monkeypatch.setenv("BLADE_AGENT_INTERNAL_PORT", "18020")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18022")

    assert peer_service_urls() == [
        "http://127.0.0.1:18020",
        "http://127.0.0.1:18024",
    ]


def test_a_worker_does_not_notify_itself(monkeypatch: pytest.MonkeyPatch) -> None:
    """发给自己既浪费一次请求，也会把"收到后不再转发"的约定变得没意义。"""
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")

    assert "http://127.0.0.1:18020" not in peer_service_urls()


def test_publish_posts_the_kind_to_every_peer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """转发里只有类别，没有配置值——库才是真源。"""
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    posted = _Posted()
    posted.install(monkeypatch)

    publish_reload("web_access")

    assert posted == [
        ("http://127.0.0.1:18022/internal/platform-config/reload", {"kind": "web_access"})
    ]


def test_publish_never_raises_when_a_peer_is_dead(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """配置已经存库了，一个 worker 没收到不能让管理员看到保存失败。"""
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")

    class DeadClient:
        def __init__(self, **kwargs):  # noqa: ANN003, ANN204
            pass

        def __enter__(self):  # noqa: ANN204
            return self

        def __exit__(self, *args):  # noqa: ANN002, ANN204
            return False

        def post(self, url, json=None):  # noqa: ANN001, ANN202
            raise platform_config_fanout.httpx.ConnectError("connection refused")

    monkeypatch.setattr(platform_config_fanout.httpx, "Client", DeadClient)

    publish_reload("model")


def test_internal_client_ignores_environment_proxies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """目标是同容器的 loopback 端口。

    部署里配了 HTTP_PROXY / ALL_PROXY 而没把 127.0.0.1 写进 NO_PROXY 时，
    httpx 默认会把这些请求送进代理，代理够不着容器内部端口，于是每一次投递都
    静默失败，这个修复等于没做。
    """
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    posted = _Posted()
    posted.install(monkeypatch)

    publish_reload("model")

    assert posted.client_kwargs["trust_env"] is False


def test_publish_delivers_to_all_peers_concurrently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """串行投递的上限是"目标数 × 超时"。

    接收方要去模型服务拉一次目录，慢起来就是一整个超时；16 worker 时串行逼近
    80 秒，早就超过 nginx 的上游超时，管理员会看到保存报错——而配置其实已经
    存进库了。barrier 要求所有投递同时在飞，串行就会卡到超时。
    """
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "4")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    posted = _Posted()
    posted.install(monkeypatch)
    posted.gate = threading.Barrier(3)

    publish_reload("model")

    assert posted.gate.broken is False
    assert len(posted) == 3


def test_publish_does_not_retry_a_rejecting_peer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    posted = _Posted()
    posted.install(monkeypatch, status=500)

    publish_reload("model")

    assert len(posted) == 1


def test_reload_reads_the_database_rather_than_the_payload(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    """收到通知的 worker 自己回库里读，走的是和启动时同一段代码。"""
    store = WebAccessSettingsStore(user_db)
    store.save(WebAccessConfig(api_key="exa-key").normalized())
    applied: list[WebAccessConfig] = []
    monkeypatch.setattr(deps, "get_web_access_store", lambda: store)
    monkeypatch.setattr(
        deps,
        "get_engine",
        lambda: SimpleNamespace(apply_web_access_config=applied.append),
    )

    apply_reload("web_access")

    assert [item.api_key for item in applied] == ["exa-key"]


def test_concurrent_reloads_never_apply_a_stale_snapshot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """两次重载并发时，"读库 + 装进 Engine"必须是一个整体。

    否则：先开始的那次读到旧快照后卡在慢 IO 上，后开始的那次读到新快照并先装好，
    等前一次回来它把**旧**快照装在了新的后面——这个 worker 从此停在旧配置上，
    库里明明是新的也不会再有人来纠正。
    """
    current = {"value": "old"}
    loads = itertools.count()
    entered_first_load = threading.Event()
    entered_second_load = threading.Event()
    release_first_load = threading.Event()
    applied: list[WebAccessConfig] = []

    class SlowStore:
        def load(self) -> WebAccessConfig:
            index = next(loads)
            snapshot = current["value"]
            if index == 0:
                entered_first_load.set()
                assert release_first_load.wait(timeout=5)
            else:
                entered_second_load.set()
            return WebAccessConfig(api_key=snapshot).normalized()

    monkeypatch.setattr(deps, "get_web_access_store", SlowStore)
    monkeypatch.setattr(
        deps,
        "get_engine",
        lambda: SimpleNamespace(apply_web_access_config=applied.append),
    )

    first = threading.Thread(target=apply_reload, args=("web_access",))
    first.start()
    assert entered_first_load.wait(timeout=5)
    current["value"] = "new"
    second = threading.Thread(target=apply_reload, args=("web_access",))
    second.start()
    assert entered_second_load.wait(timeout=0.5) is False

    release_first_load.set()
    first.join(timeout=5)
    second.join(timeout=5)

    assert [item.api_key for item in applied] == ["old", "new"]


def test_reload_rejects_an_unlisted_kind() -> None:
    """handler 照着类别去调 Engine 的 apply_*，不设白名单就成了任意配置重放入口。"""
    assert PLATFORM_CONFIG_KINDS == {"model", "sandbox_limits", "web_access", "vision"}
    with pytest.raises(ValueError):
        apply_reload("anything_else")  # type: ignore[arg-type]


def test_reload_is_not_charged_to_the_user_request_budget() -> None:
    """同容器另一个 worker 发来的通知不是用户流量。

    落进 ordinary 池的话，高负载下它会先被 429 掉，而发送方只记日志、不重试，
    那个 worker 就一直停在旧配置上——恰恰是这套扇出要解决的问题。
    """
    assert PLATFORM_CONFIG_RELOAD_PATH == RELOAD_PATH
    scope = {"type": "http", "path": RELOAD_PATH, "method": "POST"}

    assert request_class(scope) is None


def test_model_reload_clears_the_stale_text_only_mark(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    """模型被运行期拒图后会在进程内留一个 text-only 标记。

    管理员改完配置只清掉了处理请求那个 worker 的；其余 worker 不在重载时一并
    清掉的话会继续按旧结论拒图，而重新装 profile 不会顺带清除它
    （apply_discovered_model_capabilities 只清"由无到有"的能力跃迁）。
    """
    mark_model_text_only("https://gateway.example/v1", "gateway/a")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    monkeypatch.setattr(
        deps, "get_runtime_model_config_store", lambda: RuntimeModelSettingsStore(user_db)
    )
    monkeypatch.setattr(deps, "get_startup_model_config", lambda: startup)
    monkeypatch.setattr(
        deps, "get_model_catalog_service", lambda: ModelCatalogService(refresh_seconds=0)
    )
    monkeypatch.setattr(deps, "get_engine", lambda: SimpleNamespace())
    monkeypatch.setattr(
        "blade_agent.server.model_runtime.apply_runtime_model_settings",
        lambda *args, **kwargs: "",
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a"]),
    )

    apply_reload("model")

    assert is_model_marked_text_only("https://gateway.example/v1", "gateway/a") is False


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def test_sandbox_limits_save_notifies_the_other_workers(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    posted = _Posted()
    posted.install(monkeypatch)
    user_db.grant_admin("admin")
    app = FastAPI()
    app.include_router(admin_sandbox_limits.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_runtime_sandbox_limits_store] = (
        lambda: RuntimeSandboxLimitsStore(user_db)
    )

    with TestClient(app) as client:
        response = client.put(
            "/api/admin/sandbox-limits",
            json={"max_active_sessions_per_user": 3},
        )

    assert response.status_code == 200
    assert [body for _, body in posted] == [{"kind": "sandbox_limits"}]


def test_web_access_save_notifies_the_other_workers(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    posted = _Posted()
    posted.install(monkeypatch)
    user_db.grant_admin("admin")
    app = FastAPI()
    app.include_router(admin_web_access.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: SimpleNamespace(
        apply_web_access_config=lambda _config: None
    )
    app.dependency_overrides[deps.get_web_access_store] = lambda: WebAccessSettingsStore(
        user_db
    )

    with TestClient(app) as client:
        response = client.put("/api/admin/web-access", json={"api_key": "exa-key"})

    assert response.status_code == 200
    assert [body for _, body in posted] == [{"kind": "web_access"}]


def test_save_without_any_usable_model_still_notifies_peers(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    """判据是"库变没变"，不是"本 worker 的 Engine 换没换"。

    停用最后一个可聊天模型时，本 worker 装不上新 profile，但 _save_and_apply
    开头已经清掉了本进程的 text-only 标记；不通知的话其余 worker 的旧结论
    还留着，几个 worker 就此可观测地不一致。
    """
    monkeypatch.delenv("API_KEY", raising=False)
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a:batch"]),
    )
    posted = _Posted()
    posted.install(monkeypatch)
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    engine = SimpleNamespace(
        _config=startup,
        apply_model_configs=lambda *args, **kwargs: None,
        apply_discovered_model_capabilities=lambda *args: None,
    )
    app = FastAPI()
    app.include_router(admin_model_config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_model_config_store] = (
        lambda: RuntimeModelSettingsStore(user_db)
    )
    app.dependency_overrides[deps.get_model_catalog_service] = lambda: (
        ModelCatalogService(refresh_seconds=0)
    )
    app.dependency_overrides[deps.get_startup_model_config] = lambda: startup

    with TestClient(app) as client:
        response = client.put(
            "/api/admin/model-config/service",
            json={
                "base_url": startup.base_url,
                "auth_mode": "none",
                "thinking_request_format": "auto",
            },
        )

    assert response.status_code == 200
    assert [body for _, body in posted] == [{"kind": "model"}]


@pytest.mark.parametrize(
    ("applied_default", "expect_warning"),
    [("", True), ("gateway/a", False)],
    ids=["nothing-applied", "applied"],
)
def test_model_reload_that_applies_nothing_is_not_silent(
    monkeypatch: pytest.MonkeyPatch,
    user_db: UserDB,
    caplog: pytest.LogCaptureFixture,
    applied_default: str,
    expect_warning: bool,
) -> None:
    """匿名重载拿不到可用目录时，profile 原样保留——但不能一声不吭。

    这个 worker 此刻可能和保存那台不一致，而且不会自愈。常见原因是模型服务
    暂时不可达，或者 Provider 的清单要带用户令牌才读得到，而重载是匿名的
    （凭据不跨进程传，那种 Provider 的目录本来也按凭据指纹隔离）。
    """
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    monkeypatch.setattr(
        deps, "get_runtime_model_config_store", lambda: RuntimeModelSettingsStore(user_db)
    )
    monkeypatch.setattr(deps, "get_startup_model_config", lambda: startup)
    monkeypatch.setattr(
        deps, "get_model_catalog_service", lambda: ModelCatalogService(refresh_seconds=0)
    )
    monkeypatch.setattr(deps, "get_engine", lambda: SimpleNamespace())
    monkeypatch.setattr(
        "blade_agent.server.model_runtime.apply_runtime_model_settings",
        lambda *args, **kwargs: applied_default,
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a"]),
    )

    with caplog.at_level("WARNING"):
        apply_reload("model")

    assert ("applied no model profile" in caplog.text) is expect_warning


def test_local_save_waits_for_an_in_flight_reload(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    """管理员落在本 worker 上的保存，和本 worker 收到的重载共用一把锁。

    不共用的话：重载读到旧快照后卡在目录刷新上，其间这次保存把新的装好并存库，
    重载回来又把**旧**的装了上去——而那次保存的扇出不发给本 worker 自己，
    于是它一直停在旧配置上，库里明明是新的也没人来纠正。
    """
    monkeypatch.delenv("API_KEY", raising=False)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a"]),
    )
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    applied = threading.Event()
    engine = SimpleNamespace(
        _config=startup,
        apply_model_configs=lambda *args, **kwargs: applied.set(),
        apply_discovered_model_capabilities=lambda *args: None,
    )
    app = FastAPI()
    app.include_router(admin_model_config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_model_config_store] = (
        lambda: RuntimeModelSettingsStore(user_db)
    )
    app.dependency_overrides[deps.get_model_catalog_service] = lambda: (
        ModelCatalogService(refresh_seconds=0)
    )
    app.dependency_overrides[deps.get_startup_model_config] = lambda: startup
    saved: list[int] = []

    def save() -> None:
        with TestClient(app) as client:
            saved.append(
                client.put(
                    "/api/admin/model-config/default", json={"model_id": "gateway/a"}
                ).status_code
            )

    with config_apply_lock("model"):
        request = threading.Thread(target=save)
        request.start()
        assert applied.wait(timeout=0.5) is False

    request.join(timeout=5)
    assert saved == [200]
    assert applied.is_set()


def test_model_config_save_notifies_the_other_workers(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    """新加的 Provider 在别的 worker 上不存在时，用户会拿到 404 model_not_found。"""
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.delenv("API_KEY", raising=False)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a"]),
    )
    posted = _Posted()
    posted.install(monkeypatch)
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    engine = SimpleNamespace(
        _config=startup,
        apply_model_configs=lambda *args, **kwargs: None,
        apply_discovered_model_capabilities=lambda *args: None,
    )
    app = FastAPI()
    app.include_router(admin_model_config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_model_config_store] = (
        lambda: RuntimeModelSettingsStore(user_db)
    )
    app.dependency_overrides[deps.get_model_catalog_service] = lambda: (
        ModelCatalogService(refresh_seconds=0)
    )
    app.dependency_overrides[deps.get_startup_model_config] = lambda: startup

    with TestClient(app) as client:
        response = client.put(
            "/api/admin/model-config/default", json={"model_id": "gateway/a"}
        )

    assert response.status_code == 200
    assert [body for _, body in posted] == [{"kind": "model"}]


def test_publish_vision_resets_carries_only_the_affected_pairs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """用户保存后，其余 worker 要清掉同一对 epoch，否则旧结论继续生效。"""
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    posted = _Posted()
    posted.install(monkeypatch)

    publish_reload(
        "vision",
        vision_targets=[
            VisionResetTarget(base_url="https://provider.example/v1", model="vision-chat")
        ],
    )

    assert posted == [
        (
            "http://127.0.0.1:18022/internal/platform-config/reload",
            {
                "kind": "vision",
                "vision_targets": [
                    {"base_url": "https://provider.example/v1", "model": "vision-chat"}
                ],
            },
        )
    ]


def test_vision_reload_clears_only_the_listed_pairs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    mark_model_text_only("https://provider.example/v1", "vision-chat")
    mark_model_text_only("https://provider.example/v1", "other-chat")

    apply_reload(
        "vision",
        vision_targets=[
            VisionResetTarget(base_url="https://provider.example/v1", model="vision-chat")
        ],
    )

    assert is_model_marked_text_only("https://provider.example/v1", "vision-chat") is False
    assert is_model_marked_text_only("https://provider.example/v1", "other-chat") is True


def test_user_model_save_notifies_peers_about_cleared_vision_marks(
    monkeypatch: pytest.MonkeyPatch, user_db: UserDB
) -> None:
    """用户改图片策略后，其他 worker 的旧 epoch 也必须失效。"""
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
    monkeypatch.setattr(service_auth, "_load_or_create_key", lambda: b"s" * 32)
    posted = _Posted()
    posted.install(monkeypatch)
    startup = EngineConfig(model="startup-model", base_url="")
    store = RuntimeModelSettingsStore(user_db)
    sub = build_user_app(admin_model_config.router, admin_model_probe.router)
    sub.dependency_overrides[deps.get_current_auth] = lambda: _auth("alice")
    sub.dependency_overrides[deps.get_user_db] = lambda: user_db
    sub.dependency_overrides[deps.get_engine] = lambda: SimpleNamespace(_config=startup)
    sub.dependency_overrides[deps.get_runtime_model_config_store] = lambda: store
    sub.dependency_overrides[deps.get_model_catalog_service] = lambda: ModelCatalogService()
    sub.dependency_overrides[deps.get_startup_model_config] = lambda: startup
    app = FastAPI()
    app.mount(USER_MODEL_CONFIG_PREFIX, sub)
    client = TestClient(app)
    base_url = "https://provider.example/v1"

    created = client.post(
        f"{USER_MODEL_CONFIG_PREFIX}/providers",
        json={
            "name": "alice-service",
            "headers": {},
            "enabled": True,
            "service": {
                "base_url": base_url,
                "api_key": "sk-personal",
                "thinking_request_format": "auto",
                "auth_mode": "fixed_key",
            },
            "models": [
                {
                    "id": "vision-chat",
                    "display_name": "vision-chat",
                    "enabled": True,
                    "context_window": 32000,
                    "supports_vision": True,
                }
            ],
        },
    )
    assert created.status_code == 200
    model = next(
        item for item in created.json()["items"] if item["model"]["id"] == "vision-chat"
    )
    posted.clear()

    saved = client.put(
        f"{USER_MODEL_CONFIG_PREFIX}/models/{model['id']}",
        json={
            "model": {
                "id": "vision-chat",
                "provider_id": model["provider_id"],
                "display_name": "vision-chat",
                "enabled": True,
                "context_window": 32000,
                "supports_vision": False,
            }
        },
    )

    assert saved.status_code == 200
    assert [body for _, body in posted] == [
        {
            "kind": "vision",
            "vision_targets": [{"base_url": base_url, "model": "vision-chat"}],
        }
    ]
