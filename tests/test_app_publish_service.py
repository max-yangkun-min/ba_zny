from __future__ import annotations

import asyncio
import contextlib
import io
import json
import os
import zipfile
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
import yaml
from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers

import blade_agent.host.service_endpoints as service_endpoints_module
import blade_agent.services.app_publish as app_publish_module
from blade_agent.host.deploy import DeployRecord
from blade_agent.server import deps as deps_module
from blade_agent.server.app_analytics_store import AnalyticsStore
from blade_agent.server.routes.market_publish import upload_market_screenshot
from blade_agent.server.routes.session_port_proxy import _scheme_and_port_from_service_url
from blade_agent.services.app_publish import (
    AppManifest,
    BladeOsDeployNotFoundError,
    BladeOsUnreachableError,
    BladeOsUpstreamError,
    PublishError,
    PublishProjectRequiredError,
    PublishService,
    DeployComposeParams,
    _build_blade_os_archive,
    _render_compose_yaml,
    _render_meta_dict,
    _service_url_for,
    _validate_dockerfile_base_image,
    _MAX_ARCHIVE_DEPTH,
    _safe_app_key,
    _sandbox_verify_url,
    generate_os_app_id,
    load_manifest,
    load_manifest_with_source,
    snapshot_workspace,
)
from blade_agent.services.blade_os_client import BladeOsClient, BladeOsResult

# 用固定值而不是 EngineConfig() 的真实默认值，避免宿主机自己环境里如果真的
# 设了 SANDBOX_IMAGE（不少开发机会为了跑沙盒手动配这个）导致测试预期跟着漂移。
_TEST_SANDBOX_IMAGE = "test.internal/blade-sandbox:pytest"


@pytest.fixture(autouse=True)
def _pin_test_sandbox_image(monkeypatch: pytest.MonkeyPatch) -> None:
    """本文件所有 Dockerfile fixture 的 FROM 都要能通过 `_validate_dockerfile_base_image`
    校验——固定 SANDBOX_IMAGE，跟下面 fixture 里写的 FROM 值对上。"""
    monkeypatch.setenv("SANDBOX_IMAGE", _TEST_SANDBOX_IMAGE)


@dataclass(frozen=True, slots=True)
class _Session:
    id: str
    user_id: str


def _configure_public_agent_endpoint(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    url: str = "https://blade.example.com",
) -> None:
    path = tmp_path / "public-endpoints.json"
    path.write_text(json.dumps({"services": {"agent": url}}), encoding="utf-8")
    monkeypatch.setattr(
        service_endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        path,
    )


class _FakeSessionManager:
    def __init__(self, workspace: Path, session_workspace: Path) -> None:
        self.workspace = workspace
        self._session_workspace = session_workspace

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        del session_id
        return self._session_workspace


class _FakeEngine:
    def __init__(self, root: Path, session_workspace: Path, session: _Session | None) -> None:
        self.session_manager = _FakeSessionManager(root, session_workspace)
        self._session = session
        self.review_summary_calls: list[tuple[str, list[str]]] = []
        self.review_summary_result: str | None = "总结：大家反馈不错。"
        # 模拟"这次生成耗时更久"——第一次调用会在这里挂起,直到测试代码
        # set() 这个事件,用来构造"旧版本任务比新版本任务更晚完成"的时序。
        self.review_summary_delay: asyncio.Event | None = None
        self._review_summary_delay_used = False

    def get_session(self, session_id: str):
        if self._session is None or self._session.id != session_id:
            return None
        return self._session

    async def generate_market_review_summary(self, session_id: str, reviews: list[str]):
        self.review_summary_calls.append((session_id, list(reviews)))
        result = self.review_summary_result  # 挂起前先固定住这次调用的返回值
        if self.review_summary_delay is not None and not self._review_summary_delay_used:
            self._review_summary_delay_used = True
            await self.review_summary_delay.wait()
        return result


class _FakeDeployManager:
    def __init__(self) -> None:
        self.deploy_calls = []
        self.undeployed: list[str] = []
        self.records: dict[str, DeployRecord] = {}
        self.fail_deploy = False

    async def deploy(self, **kwargs):
        self.deploy_calls.append(kwargs)
        if self.fail_deploy:
            raise RuntimeError("deploy failed")
        record = DeployRecord(
            session_id=kwargs["session_id"],
            user_id=kwargs["user_id"],
            name=kwargs["manifest"].name,
            app_port=kwargs["manifest"].port,
            host_port=25001,
            icon=kwargs["manifest"].icon,
            open_in=kwargs["manifest"].open_in,
            created_at=1234.0,
            os_app_id=kwargs["os_app_id"],
            status="running",
            container_id="cid-1",
            container_name="blade-deploy-s1",
        )
        self.records[record.session_id] = record
        return record

    async def read_os_app_id(self, session_id: str) -> str | None:
        record = self.records.get(session_id)
        return record.os_app_id if record else None

    async def undeploy(self, session_id: str, *, app_name: str | None = None) -> None:
        self.undeployed.append(session_id)

    async def list_deploys(self, user_id: str | None = None):
        return [record for record in self.records.values() if user_id is None or record.user_id == user_id]

    async def get_deploy(self, session_id: str, *, app_name: str | None = None):
        return self.records.get(session_id)

    async def get_logs(self, session_id: str, *, app_name: str | None = None, tail: int = 100):
        return None

    async def list_all_os_app_ids(self):
        return {record.os_app_id for record in self.records.values() if record.os_app_id}


def test_load_manifest_validates_required_fields_in_chinese(tmp_path: Path) -> None:
    (tmp_path / "blade-app.yaml").write_text("name: 测试应用\nport: 3000\n", encoding="utf-8")

    with pytest.raises(PublishError, match="清单缺少必填字段：start"):
        load_manifest(tmp_path)


def test_load_manifest_finds_single_project_subdirectory_manifest(tmp_path: Path) -> None:
    project = tmp_path / "expense-approval"
    project.mkdir()
    (project / "blade-app.yaml").write_text(
        "name: 报销助手\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )

    manifest, source = load_manifest_with_source(tmp_path)

    assert manifest.name == "报销助手"
    assert source == project


def test_load_manifest_discovery_prunes_dependency_directories(tmp_path: Path) -> None:
    project = tmp_path / "expense-approval"
    project.mkdir()
    (project / "blade-app.yaml").write_text(
        "name: 报销助手\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )
    dependency_dir = project / "node_modules" / "nested-package"
    dependency_dir.mkdir(parents=True)
    (dependency_dir / "blade-app.yaml").write_text(
        "name: 依赖包\nstart: npm start\nport: 3000\n",
        encoding="utf-8",
    )

    manifest, source = load_manifest_with_source(tmp_path)

    assert manifest.name == "报销助手"
    assert source == project


def test_load_manifest_discovery_prunes_hidden_directories(tmp_path: Path) -> None:
    project = tmp_path / "expense-approval"
    project.mkdir()
    (project / "blade-app.yaml").write_text(
        "name: 报销助手\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )
    hidden_skill = tmp_path / ".agents" / "skills" / "demo"
    hidden_skill.mkdir(parents=True)
    (hidden_skill / "blade-app.yaml").write_text(
        "name: 隐藏技能\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )

    manifest, source = load_manifest_with_source(tmp_path)

    assert manifest.name == "报销助手"
    assert source == project


def test_load_manifest_uses_working_dir_to_scope_persistent_workspace_projects(
    tmp_path: Path,
) -> None:
    first = tmp_path / "first-app"
    second = tmp_path / "second-app"
    first.mkdir()
    second.mkdir()
    (first / "blade-app.yaml").write_text(
        "name: 第一个应用\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )
    (second / "blade-app.yaml").write_text(
        "name: 第二个应用\nstart: python app.py\nport: 3001\n",
        encoding="utf-8",
    )

    manifest, source = load_manifest_with_source(tmp_path, working_dir="second-app")

    assert manifest.name == "第二个应用"
    assert source == second


def test_snapshot_workspace_copies_real_files_and_excludes_home_cache(tmp_path: Path) -> None:
    source = tmp_path / "workspace"
    source.mkdir()
    (source / "app.py").write_text("print('ok')", encoding="utf-8")
    (source / ".home").mkdir()
    (source / ".home" / "cache.txt").write_text("cache", encoding="utf-8")
    (source / "debug.log").write_text("log", encoding="utf-8")
    release = snapshot_workspace(
        source,
        tmp_path / "release",
        "s1",
        AppManifest(name="App", start="python app.py", port=3000),
    )

    assert (release / "app.py").read_text(encoding="utf-8") == "print('ok')"
    assert not (release / ".home").exists()
    assert not (release / "debug.log").exists()
    assert (release / "app.py").stat().st_ino != (source / "app.py").stat().st_ino


def test_snapshot_workspace_excludes_code_templates(tmp_path: Path) -> None:
    source = tmp_path / "workspace"
    source.mkdir()
    (source / "app.py").write_text("print('ok')", encoding="utf-8")
    template_dir = source / ".code_templates" / "basic-app"
    template_dir.mkdir(parents=True)
    (template_dir / "template.txt").write_text("template", encoding="utf-8")

    release = snapshot_workspace(
        source,
        tmp_path / "release",
        "s1",
        AppManifest(
            name="App",
            start="python app.py",
            port=3000,
            include=("app.py", ".code_templates/**"),
        ),
    )

    assert (release / "app.py").is_file()
    assert not (release / ".code_templates").exists()


def test_snapshot_workspace_preserves_symlink_without_leaking_host_file(tmp_path: Path) -> None:
    source = tmp_path / "workspace"
    source.mkdir()
    secret = tmp_path / "host-secret.txt"
    secret.write_text("host secret", encoding="utf-8")
    (source / "leak").symlink_to(secret)

    release = snapshot_workspace(
        source,
        tmp_path / "release",
        "s1",
        AppManifest(name="App", start="python app.py", port=3000),
    )

    copied = release / "leak"
    assert copied.is_symlink()
    assert copied.readlink() == secret


def test_generate_os_app_id_keeps_valid_short_ids_and_hashes_unsafe_ids() -> None:
    assert generate_os_app_id("may29-demo") == "blade-app-may29-demo"
    unsafe = generate_os_app_id("0529-1830_ABCD")
    assert unsafe.startswith("blade-app-0529-1830-abcd-")
    assert len(unsafe) <= 64
    long_a = generate_os_app_id("a" * 120)
    long_b = generate_os_app_id(("a" * 119) + "b")
    assert long_a.startswith("blade-app-")
    assert len(long_a) <= 64
    assert long_a != long_b


@pytest.mark.asyncio
async def test_publish_is_deprecated_and_always_rejected(tmp_path: Path) -> None:
    """blade deploy 已废弃：publish() 对任何请求都直接拒绝，不再触碰快照/部署流程。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "blade-app.yaml").write_text(
        "name: 报销助手\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )
    deploy_manager = _FakeDeployManager()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=BladeOsClient(base_url=""),
    )

    with pytest.raises(PublishError, match="已废弃"):
        await service.publish(session_id="s1", user_id="u1")

    assert deploy_manager.deploy_calls == []


def test_env_resolver_keeps_blade_vars_in_final_overlay(monkeypatch: pytest.MonkeyPatch) -> None:
    class _UserDb:
        def get_env_bucket(self, user_id: str, bucket: str) -> dict[str, str]:
            del user_id, bucket
            return {"BLADE_SESSION_ID": "from-bucket"}

    class _Engine:
        def _resolve_session_user_id(self, session_id: str) -> str:
            del session_id
            return "u1"

        def get_session(self, session_id: str):
            del session_id
            return None

    runtime_store = deps_module.RuntimeEnvStore()
    runtime_store.set("s1", {"BLADE_SESSION_ID": "from-runtime"})
    monkeypatch.setattr(
        deps_module,
        "compose_blade_cli_env",
        lambda user_id, *, session_id=None: {
            "BLADE_API_URL": "http://api",
            "BLADE_API_TOKEN": "token",
            "BLADE_SESSION_ID": session_id or "",
            "USER": user_id,
        },
    )

    resolved = deps_module._make_env_resolver(_UserDb(), runtime_store, _Engine())("s1", None)

    assert resolved["BLADE_SESSION_ID"] == "s1"
    assert resolved["BLADE_API_TOKEN"] == "token"


@pytest.mark.asyncio
async def test_blade_os_client_maps_auth_unreachable_and_filters_registry(
    caplog: pytest.LogCaptureFixture,
) -> None:
    captured_headers: list[str | None] = []
    local_client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="",
        transport=httpx.MockTransport(
            lambda request: (
                captured_headers.append(request.headers.get("authorization")),
                httpx.Response(201, json={"id": "blade-app-local"}),
            )[1]
        ),
    )

    local_result = await local_client.install(
        os_app_id="blade-app-local",
        title="Local App",
        icon="L",
        external_url="http://{HOST}:25001",
        open_in="newTab",
    )

    assert local_result.ok is True
    assert captured_headers == [None]

    auth_client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="bad",
        transport=httpx.MockTransport(lambda request: httpx.Response(401, text="no")),
    )

    with caplog.at_level("ERROR"):
        result = await auth_client.install(
            os_app_id="blade-app-s1",
            title="App",
            icon="A",
            external_url="http://{HOST}:25001",
            open_in="newTab",
        )

    # 401/403 也带上响应体原文——不止"service token 本身无效"这一种情况(市场
    # 发布/下架这类接口同样用 403 表达业务权限拒绝,比如"不是条目归属人"),调用方
    # 需要看到服务端给出的具体原因,不能都塞成一句不带任何细节的"鉴权失败"。
    assert result.reason == "鉴权/权限失败（HTTP 401）: no"
    assert "service authentication failed" in caplog.text

    unreachable_client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="token",
        transport=httpx.MockTransport(lambda request: (_ for _ in ()).throw(httpx.ConnectError("down"))),
    )
    assert (await unreachable_client.delete("blade-app-s1")).reason == "不可达"

    registry_client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="token",
        transport=httpx.MockTransport(
            lambda request: httpx.Response(
                200,
                json={"items": [{"id": "blade-app-s1"}, {"id": "other"}, "blade-app-s2"]},
            )
        ),
    )
    assert await registry_client.list_blade_app_ids() == {"blade-app-s1", "blade-app-s2"}

    captured_params: list[str] = []
    list_client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="token",
        transport=httpx.MockTransport(
            lambda request: (
                captured_params.append(str(request.url.params)),
                httpx.Response(200, json=[{"name": "app/a", "status": "running"}]),
            )[1]
        ),
    )
    list_result = await list_client.list_deployments(owner="tester")
    assert list_result.ok is True
    assert list_result.data == [{"name": "app/a", "status": "running"}]
    assert captured_params == ["kind=deployment&owner=tester"]


@pytest.mark.asyncio
async def test_find_deployments_by_project_maps_upstream_404_to_server_error(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Codex review #1729 指出的真问题：find_deployments_by_project 是列表查询
    接口，查不到匹配行时 blade-os 应该返回 200 + 空列表；一旦真的收到 HTTP 404，
    只可能是路由/鉴权这类查询本身没问对(_request() 的通用 404 映射)，跟"确认
    查到了、结果是空"是两个完全不同的信号，不能都映射成 not_found——否则
    deploy_to_blade_os 的先查后建、delete 重试自愈都会把"这次查询失败了"误判
    成"确认没有部署"，继续往下创建/标记删除，复现的正是这次改动要修的生产
    bug 本身。"""
    client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="token",
        transport=httpx.MockTransport(lambda request: httpx.Response(404, text="route not found")),
    )
    with caplog.at_level("WARNING"):
        result = await client.find_deployments_by_project(1)
    assert result.ok is False
    assert result.state == "server_error"


class _FakeAgentBoardStore:
    """``AgentBoardStore.get_by_session`` 的假实现——session_id → project(用到
    ``.id``/``.name``,``SimpleNamespace`` 就够,不需要真的 ``AgentBoardProject``)。
    ``.name`` 缺省按 project_id 拼一个,足够断言"没传 app_name 时用项目名兜底"。

    同时假实现 ``_project_market_version_store.py`` 那套认领方法,语义跟真实
    SQLite 版本一致:``last_known``/``pending`` 只接受严格递增的新版本,
    token 精确匹配,listing_id 不一致时整个状态重置。不模拟"认领过期可
    重新认领"这一条——那依赖真实时间流逝,交给
    ``tests/test_agent_board_project_market_version.py`` 对着真实 store 测,
    这里 fake 只要覆盖 claim/complete/release 之间的状态流转是否正确。"""

    def __init__(self, mapping: dict[str, int] | None = None) -> None:
        self._mapping = dict(mapping or {})
        self._market_versions: dict[int, dict[str, Any]] = {}
        self._claim_seq = 0
        self._locks: dict[int, asyncio.Lock] = {}

    @contextlib.asynccontextmanager
    async def market_version_lock(self, project_id: int):
        lock = self._locks.setdefault(project_id, asyncio.Lock())
        async with lock:
            yield

    def get_by_session(self, session_id: str):
        project_id = self._mapping.get(session_id)
        if project_id is None:
            return None
        return SimpleNamespace(id=project_id, name=f"项目{project_id}")

    def _state(self, project_id: int) -> dict[str, Any]:
        return self._market_versions.setdefault(
            project_id, {"listing_id": None, "last_known": None, "pending": None, "token": None}
        )

    def get_last_known_market_version(self, project_id: int, listing_id: str) -> int | None:
        state = self._market_versions.get(project_id)
        if state is None or state["listing_id"] != listing_id:
            return None
        return state["last_known"]

    def try_claim_market_version(
        self, project_id: int, listing_id: str, version: int, *, stale_after_seconds: float  # noqa: ARG002
    ) -> str | None:
        state = self._state(project_id)
        if state["listing_id"] != listing_id:
            state["listing_id"] = listing_id
            state["last_known"] = None
            state["pending"] = None
            state["token"] = None
        if state["last_known"] is not None and state["last_known"] >= version:
            return None
        if state["pending"] is not None and state["pending"] >= version:
            return None
        self._claim_seq += 1
        token = f"tok-{self._claim_seq}"
        state["pending"] = version
        state["token"] = token
        return token

    def is_market_version_still_claimed(
        self, project_id: int, listing_id: str, version: int, token: str
    ) -> bool:
        state = self._market_versions.get(project_id)
        return bool(
            state is not None
            and state["listing_id"] == listing_id
            and state["pending"] == version
            and state["token"] == token
        )

    def complete_market_version(
        self, project_id: int, listing_id: str, version: int, token: str
    ) -> None:
        state = self._state(project_id)
        if state["listing_id"] != listing_id or state["pending"] != version or state["token"] != token:
            return
        if state["last_known"] is None or version > state["last_known"]:
            state["last_known"] = version
        state["pending"] = None
        state["token"] = None

    def release_market_version_claim(
        self, project_id: int, listing_id: str, version: int, token: str
    ) -> None:
        state = self._market_versions.get(project_id)
        if state is None or state["listing_id"] != listing_id or state["pending"] != version or state["token"] != token:
            return
        state["pending"] = None
        state["token"] = None


_DEFAULT_PROJECT_STORE = _FakeAgentBoardStore({"s1": 1})


class _FakeBladeOsClient:
    def __init__(self, *, configured: bool = True, install_ok: bool = True) -> None:
        self.configured = configured
        self.install_ok = install_ok
        self.installed: list[str] = []
        self.install_usernames: list[str | None] = []
        self.deleted: list[str] = []
        self.registry: set[str] = set()
        # ---- services/managed(blade-os compose 部署)——deploy skill 用 ----
        self.uploaded: list[tuple[bytes, str, str, str | None]] = []  # (archive, name, title, username)
        self.upload_icons: list[tuple[str | None, str | None]] = []  # (icon_name, icon_background)
        self.upload_project_ids: list[str | None] = []  # upload_deployment() 收到的 project_id,顺序对齐 uploaded
        self.upload_ok = True
        self.upload_service_url: str | None = None  # 测试可覆盖,模拟上传即拿到 service_url 的情况
        self.deployments: dict[str, dict] = {}  # name -> managed_service 行(测试自己灌数据)
        self.list_deployments_calls: list[str | None] = []  # list_deployments() 收到的 owner 参数
        self.list_deployments_ok = True
        self.find_deployment_state: str | None = None
        self.find_by_project_state: str | None = None  # 非 None 时 find_deployments_by_project 直接返回该失败态
        self.deployment_actions: list[tuple[str, str]] = []  # (id, action)
        self.action_usernames: list[str | None] = []  # stop/delete 各自收到的 username,跟 deployment_actions 顺序对齐
        self.icon_changes: list[tuple[str, str, str]] = []  # (id, icon_name, icon_background)
        self.change_icon_ok = True
        self.icon_searches: list[str | None] = []  # category
        self.list_market_reviews_calls: list[str] = []  # listing_id
        self.market_reviews_data: list = []  # GET .../reviews 返回裸 list[ReviewOut]
        self.list_market_reviews_ok = True
        self.review_summary_writes: list[tuple[str, str]] = []  # (listing_id, ai_review_summary)
        self.update_review_summary_ok = True
        # 模拟"这次 PATCH 请求在途、还没收到响应"——第一次调用会在这里
        # 挂起,直到测试代码 set() 这个事件,用来构造"两次回写并发在途"的
        # 时序,验证 per-project 锁是否真的把它们串行化了。
        # ``update_review_summary_entered`` 在真正进入函数体时 set,让测试
        # 代码能精确等到"这次调用确实已经卡在 delay 上",不用靠猜次数的
        # ``sleep(0)`` 循环。
        self.update_review_summary_delay: asyncio.Event | None = None
        self.update_review_summary_entered: asyncio.Event | None = None
        self._update_review_summary_delay_used = False
        self.search_icons_ok = True
        self.search_icons_data: dict = {
            "results": [{"name": "calendar", "category": "办公效率", "tags": ["schedule"]}],
        }
        # ---- market(应用市场发布/下架)----
        self.market_categories_ok = True
        self.market_categories_data: dict = {"categories": ["业务系统", "开发工具"]}
        self.market_publishes: list[dict] = []  # publish_to_market() 收到的完整入参
        self.market_publish_ok = True
        self.market_unpublishes: list[tuple[str, str | None, str | None]] = []  # (listing_id, username, reason)
        self.market_unpublish_ok = True
        self.market_screenshots: list[tuple[str, bytes, str, str, str | None]] = []  # (listing_id, image, filename, mime, username)
        self.market_screenshot_ok = True

    def is_configured(self) -> bool:
        return self.configured

    async def install(self, *, os_app_id: str, title: str, icon: str, external_url: str, open_in: str, username: str | None = None):
        del title, icon, external_url, open_in
        self.installed.append(os_app_id)
        self.install_usernames.append(username)
        if self.install_ok:
            return BladeOsResult(ok=True)
        return BladeOsResult(ok=False, reason="鉴权失败", state="auth_failed")

    async def delete(self, os_app_id: str, *, username: str | None = None):
        self.deleted.append(os_app_id)
        return BladeOsResult(ok=True)

    async def list_blade_app_ids(self):
        return set(self.registry)

    async def upload_deployment(
        self,
        *,
        archive: bytes,
        name: str,
        title: str,
        username: str | None = None,
        icon_name: str | None = None,
        icon_background: str | None = None,
        project_id: str | None = None,
    ):
        self.uploaded.append((archive, name, title, username))
        self.upload_icons.append((icon_name, icon_background))
        self.upload_project_ids.append(project_id)
        if not self.upload_ok:
            return BladeOsResult(ok=False, reason="上传失败", state="client_error")
        row = {
            "id": f"svc-{name}",
            "status": "pending",
            "service_url": self.upload_service_url,
            "name": name,
            "project_id": project_id,
        }
        self.deployments[name] = row
        return BladeOsResult(ok=True, data=row)

    async def find_deployment(self, name: str):
        if self.find_deployment_state:
            return BladeOsResult(
                ok=False,
                reason="不可达",
                state=self.find_deployment_state,
            )
        row = self.deployments.get(name)
        if row is None:
            return BladeOsResult(ok=False, reason="未找到部署记录", state="not_found")
        return BladeOsResult(ok=True, data=row)

    async def list_deployments(self, *, owner: str | None = None):
        self.list_deployments_calls.append(owner)
        if not self.list_deployments_ok:
            return BladeOsResult(ok=False, reason="不可达", state="unreachable")
        return BladeOsResult(ok=True, data=list(self.deployments.values()))

    async def find_deployments_by_project(self, project_id: int):
        if self.find_by_project_state is not None:
            return BladeOsResult(ok=False, reason="模拟失败", state=self.find_by_project_state)
        rows = [row for row in self.deployments.values() if row.get("project_id") == str(project_id)]
        return BladeOsResult(ok=True, data=rows)

    async def get_deployment_logs(self, deployment_id: str, *, tail: int = 200):
        del tail
        return BladeOsResult(ok=True, data={"id": deployment_id, "containers": []})

    async def stop_deployment(self, deployment_id: str, *, username: str | None = None):
        self.deployment_actions.append((deployment_id, "stop"))
        self.action_usernames.append(username)
        return BladeOsResult(ok=True, data={"id": deployment_id, "status": "stopped"})

    async def start_deployment(self, deployment_id: str):
        self.deployment_actions.append((deployment_id, "start"))
        return BladeOsResult(ok=True, data={"id": deployment_id, "status": "running"})

    async def retry_deployment(self, deployment_id: str):
        self.deployment_actions.append((deployment_id, "retry"))
        return BladeOsResult(ok=True, data={"id": deployment_id, "status": "pending"})

    async def delete_deployment(self, deployment_id: str, *, username: str | None = None):
        self.deployment_actions.append((deployment_id, "delete"))
        self.action_usernames.append(username)
        return BladeOsResult(ok=True, data={"id": deployment_id, "status": "removed"})

    async def change_icon(self, deployment_id: str, *, icon_name: str, icon_background: str):
        self.icon_changes.append((deployment_id, icon_name, icon_background))
        if not self.change_icon_ok:
            return BladeOsResult(ok=False, reason="换图标失败", state="client_error")
        return BladeOsResult(
            ok=True,
            data={"icon": {"type": "tabler", "name": icon_name, "background": icon_background, "variant": 0}},
        )

    async def search_icons(self, *, category: str | None = None):
        self.icon_searches.append(category)
        if not self.search_icons_ok:
            return BladeOsResult(ok=False, reason="检索失败", state="client_error")
        return BladeOsResult(ok=True, data=self.search_icons_data)

    async def list_market_reviews(self, listing_id: str):
        self.list_market_reviews_calls.append(listing_id)
        if not self.list_market_reviews_ok:
            return BladeOsResult(ok=False, reason="不可达", state="unreachable")
        return BladeOsResult(ok=True, data=self.market_reviews_data)

    async def update_review_summary(self, listing_id: str, *, ai_review_summary: str):
        if self.update_review_summary_entered is not None:
            self.update_review_summary_entered.set()
        if self.update_review_summary_delay is not None and not self._update_review_summary_delay_used:
            self._update_review_summary_delay_used = True
            await self.update_review_summary_delay.wait()
        self.review_summary_writes.append((listing_id, ai_review_summary))
        if not self.update_review_summary_ok:
            return BladeOsResult(ok=False, reason="回写失败", state="client_error")
        return BladeOsResult(ok=True, data={"ai_review_summary": ai_review_summary})

    async def get_market_categories(self):
        if not self.market_categories_ok:
            return BladeOsResult(ok=False, reason="不可达", state="unreachable")
        return BladeOsResult(ok=True, data=self.market_categories_data)

    async def publish_to_market(
        self,
        *,
        service_id: str,
        summary: str,
        description: str,
        category: str,
        tags: list[str] | None = None,
        name: str | None = None,
        username: str | None = None,
    ):
        call = {
            "service_id": service_id,
            "summary": summary,
            "description": description,
            "category": category,
            "tags": tags,
            "name": name,
            "username": username,
        }
        self.market_publishes.append(call)
        if not self.market_publish_ok:
            return BladeOsResult(ok=False, reason="发布失败", state="client_error")
        return BladeOsResult(
            ok=True,
            data={"id": f"listing-{service_id}", "status": "published", "owner": username},
        )

    async def unpublish_from_market(self, listing_id: str, *, username: str | None = None, reason: str | None = None):
        self.market_unpublishes.append((listing_id, username, reason))
        if not self.market_unpublish_ok:
            return BladeOsResult(ok=False, reason="下架失败", state="client_error")
        return BladeOsResult(ok=True, data={"id": listing_id, "status": "unpublished"})

    async def upload_market_screenshot(
        self, listing_id: str, *, image: bytes, filename: str, mime: str, username: str | None = None,
    ):
        self.market_screenshots.append((listing_id, image, filename, mime, username))
        if not self.market_screenshot_ok:
            return BladeOsResult(ok=False, reason="上传失败", state="client_error")
        return BladeOsResult(ok=True, data={"id": "shot-1", "seq": len(self.market_screenshots)})


@pytest.mark.asyncio
async def test_unpublish_deletes_icon_after_reading_label(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deploy_manager = _FakeDeployManager()
    deploy_manager.records["s1"] = DeployRecord(
        session_id="s1",
        user_id="u1",
        name="App",
        app_port=3000,
        host_port=25001,
        icon="A",
        open_in="newTab",
        created_at=1,
        os_app_id="blade-app-s1",
        status="running",
        container_id="cid",
        container_name="name",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    await service.unpublish(session_id="s1", user_id="u1")

    assert deploy_manager.undeployed == ["s1"]
    assert blade_os.deleted == ["blade-app-s1"]


@pytest.mark.asyncio
async def test_unpublish_works_when_session_record_is_missing_but_deploy_exists(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deploy_manager = _FakeDeployManager()
    deploy_manager.records["s1"] = DeployRecord(
        session_id="s1",
        user_id="u1",
        name="App",
        app_port=3000,
        host_port=25001,
        icon="A",
        open_in="newTab",
        created_at=1,
        os_app_id="blade-app-s1",
        status="running",
        container_id="cid",
        container_name="name",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, None),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.unpublish(session_id="s1", user_id="u1")

    assert result["ok"] is True
    assert deploy_manager.undeployed == ["s1"]
    assert blade_os.deleted == ["blade-app-s1"]


@pytest.mark.asyncio
async def test_get_and_unpublish_reject_other_users_deploy(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deploy_manager = _FakeDeployManager()
    deploy_manager.records["s1"] = DeployRecord(
        session_id="s1",
        user_id="owner",
        name="App",
        app_port=3000,
        host_port=25001,
        icon="A",
        open_in="newTab",
        created_at=1,
        os_app_id="blade-app-s1",
        status="running",
        container_id="cid",
        container_name="name",
    )
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, None),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="无权管理该应用"):
        await service.get_app(session_id="s1", user_id="other")
    with pytest.raises(PublishError, match="无权管理该应用"):
        await service.unpublish(session_id="s1", user_id="other")
    assert deploy_manager.undeployed == []


@pytest.mark.asyncio
async def test_reconcile_deletes_orphans_after_grace(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deploy_manager = _FakeDeployManager()
    deploy_manager.records["s1"] = DeployRecord(
        session_id="s1",
        user_id="u1",
        name="App",
        app_port=3000,
        host_port=25001,
        icon="A",
        open_in="newTab",
        created_at=1,
        os_app_id="blade-app-alive",
        status="running",
        container_id="cid",
        container_name="name",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.registry = {"blade-app-alive", "blade-app-orphan", "other"}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        reconcile_grace_seconds=0,
    )

    await service.reconcile()

    assert blade_os.deleted == ["blade-app-orphan"]


def _deploy_record(os_app_id: str, *, username: str) -> DeployRecord:
    return DeployRecord(
        session_id="s1",
        user_id="u1",
        name="App",
        app_port=3000,
        host_port=25001,
        icon="A",
        open_in="newTab",
        created_at=1,
        os_app_id=os_app_id,
        status="running",
        container_id="cid",
        container_name="name",
        username=username,
    )


@pytest.mark.asyncio
async def test_reconcile_registers_missing_app_for_its_owner(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deploy_manager = _FakeDeployManager()
    # 容器已部署,但 blade-os 侧尚未注册桌面图标 → reconcile 应补登记。
    deploy_manager.records["s1"] = _deploy_record("blade-app-alive", username="alice")
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.registry = set()  # 未注册
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        reconcile_grace_seconds=0,
    )

    await service.reconcile()

    # 必须带属主 username 安装,绝不落成 owner 为空的全局 app。
    assert blade_os.installed == ["blade-app-alive"]
    assert blade_os.install_usernames == ["alice"]


@pytest.mark.asyncio
async def test_reconcile_skips_app_without_owner_username(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deploy_manager = _FakeDeployManager()
    # 旧容器无 username label:reconcile 宁可不补图标,也不无归属地全局安装。
    deploy_manager.records["s1"] = _deploy_record("blade-app-legacy", username="")
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.registry = set()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        reconcile_grace_seconds=0,
    )

    await service.reconcile()

    assert blade_os.installed == []
    assert blade_os.install_usernames == []


# ---------------------------------------------------------------------------
# deploy skill → blade-os(services/managed/upload)
# ---------------------------------------------------------------------------


def _write_deploy_dir(workspace: Path) -> None:
    deploy_dir = workspace / "deploy"
    deploy_dir.mkdir(parents=True, exist_ok=True)
    (deploy_dir / "docker-compose.yaml").write_text(
        "services:\n  app:\n    build:\n      context: ..\n", encoding="utf-8",
    )
    (deploy_dir / "meta.yaml").write_text("install_required: true\n", encoding="utf-8")
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    (workspace / "index.html").write_text("<html><body>app</body></html>", encoding="utf-8")


# 手写 compose 的旧流程已经去掉，_build_blade_os_archive/deploy_to_blade_os 的
# compose_params 变成必填——大部分测试只是拿它当"这次上线走的是合法参数化
# 请求"的占位输入，不关心具体端口/Dockerfile 路径，共用这一份默认值。
# dockerfile="Dockerfile" 而不是类型默认的 "deploy/Dockerfile"：跟
# _write_deploy_dir() 实际把 Dockerfile 放在 workspace 根目录（不是
# workspace/deploy/ 下）对应——build_context 默认 ".."（项目根），
# context_dir/"Dockerfile" 才是 _write_deploy_dir() 真正写的那个文件。
_DEFAULT_TEST_COMPOSE_PARAMS = DeployComposeParams(
    container_port=3000, host_port=25577, dockerfile="Dockerfile",
)


# ---------------------------------------------------------------------------
# Dockerfile FROM/COPY--from/RUN--mount=from/# syntax= 必须是当前沙盒镜像，
# 不允许任何第二个镜像（真实复现过 LLM 写成需要联网拉取的第三方 nginx:alpine
# 变体，离线部署环境拉不到）。用 dockerfile-parse 解析而不是手写正则——最早
# 手写正则实现时连续多轮 review 挖出一长串真实的语法边界 bug（stage 别名跟
# 镜像名撞车、--platform= 前缀、tab 分隔、heredoc 正文误判、ARG 全局/stage
# 作用域……），下面这些用例覆盖的正是那些真实踩过的坑，改用库实现后重新验证
# 一遍确保行为不倒退。


def _write_dockerfile(tmp_path: Path, content: str) -> Path:
    dockerfile = tmp_path / "Dockerfile"
    dockerfile.write_text(content, encoding="utf-8")
    return dockerfile


def test_validate_dockerfile_base_image_accepts_sandbox_image(tmp_path: Path) -> None:
    dockerfile = _write_dockerfile(tmp_path, f"FROM {_TEST_SANDBOX_IMAGE}\nCMD [\"true\"]\n")
    _validate_dockerfile_base_image(dockerfile)  # 不抛异常就是通过


def test_validate_dockerfile_base_image_rejects_third_party_image(tmp_path: Path) -> None:
    dockerfile = _write_dockerfile(
        tmp_path, "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_missing_from(tmp_path: Path) -> None:
    dockerfile = _write_dockerfile(tmp_path, "WORKDIR /app\nCMD [\"true\"]\n")
    with pytest.raises(PublishError, match="没有找到 FROM"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_allows_multi_stage_alias_reference(
    tmp_path: Path,
) -> None:
    """多阶段构建里 `FROM builder` 引用的是前一个 stage 的别名，不是外部镜像。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE} AS builder\nRUN npm run build\nFROM builder\n"
        "CMD [\"node\", \"dist/server.js\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_alias_matching_image_name(
    tmp_path: Path,
) -> None:
    """`FROM node AS node`：外部镜像名恰好跟它自己起的别名同名，必须仍然按
    外部镜像校验，不能被自己的别名放过。"""
    dockerfile = _write_dockerfile(tmp_path, "FROM node AS node\nCMD [\"true\"]\n")
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_matches_stage_alias_case_insensitively(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE} AS Build\nRUN npm run build\nFROM build\n"
        "CMD [\"node\", \"dist/server.js\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_accepts_platform_flag(tmp_path: Path) -> None:
    dockerfile = _write_dockerfile(
        tmp_path, f"FROM --platform=linux/amd64 {_TEST_SANDBOX_IMAGE}\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_platform_flagged_third_party_image(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        "FROM --platform=linux/amd64 registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_tab_separated_from(tmp_path: Path) -> None:
    dockerfile = _write_dockerfile(
        tmp_path, f"FROM {_TEST_SANDBOX_IMAGE}\nFROM\tnginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_joins_backslash_continued_from(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM --platform=$BUILDPLATFORM \\\n    {_TEST_SANDBOX_IMAGE}\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_backslash_continued_third_party_image(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        "FROM --platform=$BUILDPLATFORM \\\n"
        "    registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_ignores_heredoc_body(tmp_path: Path) -> None:
    """RUN/COPY/ADD 的 heredoc 正文是任意文本，不是 Dockerfile 指令。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN <<EOF\nFROM nginx:alpine\nEOF\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_heredoc_cannot_poison_stage_names(
    tmp_path: Path,
) -> None:
    """heredoc 正文里一行 `FROM anything AS external` 不能让后面真正的
    `FROM external`（第三方镜像）被误判成"引用已知 stage"而放过。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN <<EOF\nFROM anything AS external\nEOF\n"
        "FROM external\nCMD [\"true\"]\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_tracks_multiple_heredocs_on_one_instruction(
    tmp_path: Path,
) -> None:
    """一条指令可以同时打开多个 heredoc，正文按声明顺序依次出现。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN <<ONE cat >/one && <<TWO cat >/two\n"
        "one body\nONE\nFROM anything AS external\nTWO\nFROM external\nCMD [\"true\"]\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_heredoc_delimiter_allows_punctuation(
    tmp_path: Path,
) -> None:
    """heredoc 终止符可以包含字母数字下划线之外的标点（比如连字符）。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN <<END-SCRIPT\necho hello\nEND-SCRIPT\n"
        "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_heredoc_delimiter_stops_at_shell_operator(
    tmp_path: Path,
) -> None:
    """`RUN cat <<EOF>/tmp/out` 的终止符是 `EOF`，不是 `EOF>/tmp/out`。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN cat <<EOF>/tmp/out\nhello\nEOF\n"
        "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_heredoc_terminator_must_match_indentation(
    tmp_path: Path,
) -> None:
    """只有 `<<-` 才允许终止行有前导 tab，普通 `<<DELIM` 要求终止行跟终止符
    完全一致，缩进的同名行只是正文内容，不是终止符。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN <<EOF\n    EOF\nFROM anything AS external\n"
        "EOF\nFROM external\nCMD [\"true\"]\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_heredoc_dash_variant_strips_leading_tab(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN <<-EOF\necho hello\n\tEOF\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_validates_run_mount_on_heredoc_opener(
    tmp_path: Path,
) -> None:
    """开启 heredoc 的这一行本身仍然是一条真实指令，要照样校验（比如
    `RUN --mount=...,from=<镜像> <<EOF`）。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN --mount=type=bind,from=nginx:alpine,"
        "source=/etc/nginx,target=/mnt/nginx <<EOF\ncat /mnt/nginx/nginx.conf\nEOF\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_ignores_heredoc_marker_in_exec_form_json(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P1，已核实为真实 bug）：exec 形式（JSON 数组，比如
    `RUN ["echo", "<<NEVER"]`）不支持 heredoc，字符串字面量里的 `<<` 只是
    数据，不是开启符。之前不区分 shell 形式和 exec 形式，会把这种字面量
    误判成开启符，导致后面每一行（包括真正需要被拒绝的 FROM）被当成
    "heredoc 正文"整段清空、完全没有校验到。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN [\"echo\", \"<<NEVER\"]\n"
        "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_detects_heredoc_opener_after_continuation(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：heredoc 开启符所在的物理行
    如果本身用了续行（比如 `RUN cat >out \\` 换行后接 `<<EOF`），之前只检查
    单个物理行的第一个 token，检测不到这种跨行的开启符，heredoc 正文会被
    原样喂给 dockerfile-parse 当成真实指令解析，正文里一行 FROM 会被误判成
    真的 stage 定义。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN cat >out \\\n    <<EOF\n"
        "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\nEOF\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_ignores_shell_quoted_heredoc_literal(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P1，已核实为真实 bug）：exec 形式之外，shell 形式里
    恰好出现的带引号字面量（`RUN echo "<<NEVER"`）同样不是 heredoc 开启符——
    双引号里的 `<<` 只是数据。之前只排除了 exec 形式，这种 shell 形式的字符串
    字面量还是会被误判成开启符，推导出一个永远不会出现的终止符，导致后面
    每一行（包括真正需要被拒绝的 FROM）被当成"heredoc 正文"整段清空。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN echo \"<<NEVER\"\n"
        "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_still_honors_quoted_heredoc_delimiter(
    tmp_path: Path,
) -> None:
    """引号感知的过滤不能连 heredoc 自己合法的带引号终止符（`<<"EOF"`，用来
    禁用正文里的变量替换）都当成字面量误伤。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN <<\"EOF\"\necho hi\nEOF\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_ignores_heredoc_marker_in_shell_comment(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P1，已核实为真实 bug）：不在引号内、以空白开头（或
    就是字符串开头）的 `#` 会开启一段 shell 注释，一直延续到这一行结束——
    之前的引号追踪没有识别注释，`RUN echo ok # <<NEVER` 里注释里的 `<<`
    照样被当成开启符，推导出一个永远不会出现的终止符 `NEVER`，导致后面
    每一行（包括真正需要被拒绝的 FROM）被当成"heredoc 正文"整段清空。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN echo ok # <<NEVER\n"
        "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_mid_word_hash_is_not_a_comment(
    tmp_path: Path,
) -> None:
    """POSIX shell 规则：`#` 只有在一个"词"的开头（前面是空白或就是行首）才
    开启注释，`foo#bar` 这种紧贴在其他字符后面的 `#` 不是注释——不能矫枉
    过正，把这种情况也当成注释吞掉后面真正的 heredoc 开启符。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN echo foo#bar\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)  # 不抛异常就是通过


def test_validate_dockerfile_base_image_ignores_fake_heredoc_opener_inside_body(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P1，已核实为真实 bug）：外层 heredoc 正文里恰好有
    一行长得像另一个 heredoc 开启符（比如 `COPY <<EOF /file` 的正文里有一行
    `RUN <<NEVER`），dockerfile-parse 不认识外层 heredoc，会把这一行解析成
    一条独立的（虚假）RUN 指令。这条虚假指令的"终止符"永远不会作为独立一行
    出现，会一直扫到文件末尾，把外层终止符之后真正的第三方镜像也当成正文
    误删、放过校验。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nCOPY <<EOF /file\nRUN <<NEVER\nEOF\n"
        "FROM registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_onbuild_copy_from_external_image(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P1，已核实为真实 bug）：`ONBUILD COPY --from=<镜像>
    ...`/`ONBUILD RUN --mount=...,from=<镜像> ...` 这条触发器注册在当前
    stage 的镜像里，等后面某个 FROM 引用这个 stage 时才会真正执行——跟直接
    写在这个 Dockerfile 里的 COPY/RUN 没有本质区别，同样可能是外部镜像
    来源，之前完全没有拆开 ONBUILD 看内层指令，直接漏判。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nONBUILD COPY --from=nginx:alpine /a /a\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_allows_onbuild_copy_from_known_stage(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE} AS builder\nRUN npm run build\n"
        f"FROM {_TEST_SANDBOX_IMAGE}\nONBUILD COPY --from=builder /a /a\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_resolves_arg_default_in_from(
    tmp_path: Path,
) -> None:
    """本仓库 cicd/Dockerfile.base 自己就在用 ARG 默认值 + FROM ${VAR} 这个写法。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"ARG BASE_IMAGE={_TEST_SANDBOX_IMAGE}\nFROM ${{BASE_IMAGE}}\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_arg_default_third_party_image(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        "ARG BASE_IMAGE=registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n"
        "FROM ${BASE_IMAGE}\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_stage_local_arg_does_not_leak_to_other_stages(
    tmp_path: Path,
) -> None:
    """Docker 的 ARG 作用域规则：只有第一个 FROM 之前声明的 ARG 默认值会被
    后续任何 FROM 引用替换；stage 内部重新声明的同名 ARG 只在那个 stage 内
    生效，不能让一个完全不相关的 `FROM $SAME_NAME` 也跟着用局部值。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        "ARG BASE=registry.cn-hangzhou.aliyuncs.com/library/nginx:alpine\n"
        f"FROM {_TEST_SANDBOX_IMAGE}\nARG BASE={_TEST_SANDBOX_IMAGE}\n"
        "RUN echo build\nFROM $BASE\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_allows_copy_from_known_stage(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE} AS Builder\nRUN npm run build\n"
        f"FROM {_TEST_SANDBOX_IMAGE}\nCOPY --from=builder /app/dist /app/dist\n"
        "COPY --from=0 /app/other /app/other\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_copy_from_external_image(
    tmp_path: Path,
) -> None:
    """`COPY --from=<镜像>` 可以直接指定一个外部镜像作为素材来源，
    BuildKit 会单独拉取它——跟 FROM 完全独立的另一条外部镜像拉取路径。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\n"
        "COPY --from=nginx:alpine /etc/nginx/nginx.conf /etc/nginx/nginx.conf\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_add_from_external_image(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\n"
        "ADD --from=nginx:alpine /etc/nginx/nginx.conf /etc/nginx/nginx.conf\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_allows_run_mount_from_known_stage(
    tmp_path: Path,
) -> None:
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE} AS deps\nRUN npm ci\nFROM {_TEST_SANDBOX_IMAGE}\n"
        "RUN --mount=type=bind,from=deps,source=/app/node_modules,"
        "target=/app/node_modules npm run build\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_run_mount_from_external_image(
    tmp_path: Path,
) -> None:
    """`RUN --mount=type=...,from=<镜像>,...` 同样能指定一个外部镜像来源。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"FROM {_TEST_SANDBOX_IMAGE}\nRUN --mount=type=bind,from=nginx:alpine,"
        "source=/etc/nginx,target=/mnt/nginx cat /mnt/nginx/nginx.conf\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_parser_directive_stops_at_first_non_directive_line(
    tmp_path: Path,
) -> None:
    """parser directive 只能出现在文件最前面、连续出现，遇到任何不匹配的行
    （哪怕是空行或普通注释）就该停止识别。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        "# 这是一句普通注释，不是 parser directive\n# escape=`\n"
        f"FROM --platform=linux/amd64 \\\n    {_TEST_SANDBOX_IMAGE}\nCMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_honors_custom_escape_directive(
    tmp_path: Path,
) -> None:
    """`# escape=` 可以把续行符从反斜杠换成反引号（Windows 风格 Dockerfile）。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        f"# escape=`\nFROM --platform=linux/amd64 `\n    {_TEST_SANDBOX_IMAGE}\n"
        "CMD [\"true\"]\n",
    )
    _validate_dockerfile_base_image(dockerfile)


def test_validate_dockerfile_base_image_rejects_third_party_syntax_frontend(
    tmp_path: Path,
) -> None:
    """`# syntax=` 声明的自定义 Dockerfile frontend 镜像，BuildKit 处理文件
    其余部分之前就会先拉取它——跟 FROM/COPY/ADD/RUN --mount 完全独立的另一条
    外部镜像拉取路径。"""
    dockerfile = _write_dockerfile(
        tmp_path,
        "# syntax=registry.cn-hangzhou.aliyuncs.com/custom/dockerfile:latest\n"
        f"FROM {_TEST_SANDBOX_IMAGE}\n",
    )
    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _validate_dockerfile_base_image(dockerfile)


def test_build_blade_os_archive_rejects_dockerfile_with_wrong_base_image(
    tmp_path: Path,
) -> None:
    """端到端确认：`_build_blade_os_archive` 真的会在打包这一步调用上面的校验。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "Dockerfile").write_text("FROM node:20-slim\n", encoding="utf-8")
    params = DeployComposeParams(container_port=8080, host_port=42000, dockerfile="Dockerfile")

    with pytest.raises(PublishError, match="不是允许的基础镜像"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


# ---------------------------------------------------------------------------
# service_url host：优先用配置的公开端点，没配退 loopback。仍然不做本机网络
# 探测（局域网出口 IP / mess_mode 判断）——四轮 Codex review 依次证明那条路
# 在容器化部署的各种拓扑下都会给出连不通的地址。退 loopback 不是同一类猜测：
# 反代只从 service_url 反解端口、固定连 _PROXY_HOST，主机名不参与连接，而端口
# 在这一刻是确定值（见 _service_url_for 文档字符串）。
# ---------------------------------------------------------------------------


def test_service_url_for_uses_public_endpoint_when_configured(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_SERVICE_AGENT_URL", "http://192.168.130.55:8020")
    assert _service_url_for("http", 25577) == "http://192.168.130.55:25577/"


def test_service_url_for_falls_back_to_loopback_without_public_endpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """没配公开端点（离线部署常见，``/etc/blade/endpoints.json`` 合法写成
    ``{"services": {}}``）时退到 loopback，端口保持本次部署的真实值——不能
    因为算不出展示用的主机名，就把已经握在手里的端口一起丢掉，那样
    meta.yaml 少了 service_url、blade-os 落 NULL，域名访问一路 502。"""
    endpoints = tmp_path / "endpoints.json"
    endpoints.write_text('{"services": {}}', encoding="utf-8")
    monkeypatch.setattr(service_endpoints_module, "DEFAULT_PUBLIC_ENDPOINTS_PATH", endpoints)
    monkeypatch.delenv("BLADE_SERVICE_AGENT_URL", raising=False)
    assert _service_url_for("http", 25577) == "http://127.0.0.1:25577/"


def test_loopback_service_url_survives_proxy_port_resolution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """兜底值必须能被 ``/app-proxy`` 反解出端口——这是这条兜底存在的全部理由。
    直接用反代自己那个解析函数验，不复述它的实现。"""
    endpoints = tmp_path / "endpoints.json"
    endpoints.write_text('{"services": {}}', encoding="utf-8")
    monkeypatch.setattr(service_endpoints_module, "DEFAULT_PUBLIC_ENDPOINTS_PATH", endpoints)
    monkeypatch.delenv("BLADE_SERVICE_AGENT_URL", raising=False)
    assert _scheme_and_port_from_service_url(_service_url_for("http", 25577)) == ("http", 25577)


def test_build_blade_os_archive_keeps_node_modules_but_excludes_venv(tmp_path: Path) -> None:
    """node_modules 现在要带给 blade-os——Dockerfile 现在 FROM 的是跟沙盒同一个
    镜像,直接 COPY 复用已装好的依赖,跳过 npm install(不用联网,也快)。.venv
    还是排除:沙盒里 Python 项目普遍是装进容器全局 site-packages,没有项目本地
    可复用的已装依赖目录,Dockerfile 仍然要现装,留着没用。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    (workspace / "frontend" / "node_modules" / "react").mkdir(parents=True)
    (workspace / "frontend" / "node_modules" / "react" / "index.js").write_text("junk")
    (workspace / "backend" / ".venv" / "lib").mkdir(parents=True)
    (workspace / "backend" / ".venv" / "lib" / "site.py").write_text("junk")
    (workspace / "frontend" / "src").mkdir(parents=True)
    (workspace / "frontend" / "src" / "App.jsx").write_text("real source")

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        names = set(zf.namelist())
    assert "app/frontend/src/App.jsx" in names
    assert "app/deploy/docker-compose.yaml" in names
    assert "app/frontend/node_modules/react/index.js" in names
    assert not any(".venv" in n for n in names)


def test_build_blade_os_archive_excludes_pocketbase_runtime_data(tmp_path: Path) -> None:
    """pb_data/.pb 是 `blade pocketbase start` 在项目目录下起本地实例时产生的运行
    数据(记录、上传文件、本地超管凭据)和实例元信息——不读 .dockerignore(那只影响
    本地手动 docker build),必须在这条归档路径里硬编码排除,否则会原样带到
    blade-os 的部署归档里(Codex review 在 PR #1642 指出的真实问题)。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    (workspace / "pb_data" / "backups").mkdir(parents=True)
    (workspace / "pb_data" / "data.db").write_text("junk")
    (workspace / "pb_data" / "backups" / "snapshot.zip").write_text("junk")
    (workspace / ".pb").mkdir(parents=True)
    (workspace / ".pb" / "instance.json").write_text("{}")
    (workspace / "pb_public").mkdir(parents=True)
    (workspace / "pb_public" / "index.html").write_text("<html></html>")

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        names = set(zf.namelist())
    assert "app/pb_public/index.html" in names
    assert not any(n.startswith("app/pb_data") for n in names)
    assert not any(n.startswith("app/.pb/") for n in names)


def test_build_blade_os_archive_follows_node_modules_dir_symlink(tmp_path: Path) -> None:
    """node_modules 下指向目录的符号链接（pnpm 常见:每个包指到 .pnpm 内部版本化
    目录；pnpm workspace 里包互相之间的链接同理，且不管切不切 hoisted 都摆脱不掉，
    见 test_app_publish.py 里的 workspace 相关说明）——目标真实存在的话，现在会
    跟进把目标目录的真实内容当成"就在这个位置"打进归档，不再直接拒绝。这是这次
    修复的核心行为：之前直接报错会导致 pnpm workspace 项目永远打包失败（实测：
    实际用 pnpm workspace 项目复现过，hoisted 转换根本处理不了 workspace 内部
    包之间的链接）。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    real_pkg = workspace / "node_modules" / ".pnpm" / "lodash@4.18.1" / "node_modules" / "lodash"
    real_pkg.mkdir(parents=True)
    (real_pkg / "index.js").write_text("module.exports = 1;")
    (workspace / "node_modules" / "lodash").symlink_to(
        Path(".pnpm") / "lodash@4.18.1" / "node_modules" / "lodash", target_is_directory=True,
    )

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        names = set(zf.namelist())
        assert "app/node_modules/lodash/index.js" in names
        assert zf.read("app/node_modules/lodash/index.js") == b"module.exports = 1;"
        # .pnpm 目录本身不整体打包(只按需跟进被引用到的那部分),不然同一份依赖会
        # 因为"既是 .pnpm 自己一份、又是每个符号链接跟进目标各一份"被重复打进归档
        # 好几遍,归档体积成倍膨胀(实测过一个只有 3 个依赖的最小 workspace 项目,
        # 一个包被重复打包 5 份)。
        assert not any(n.startswith("app/node_modules/.pnpm/") for n in names)


def test_build_blade_os_archive_rejects_broken_node_modules_symlink(tmp_path: Path) -> None:
    """符号链接目标真的不存在(比如切 hoisted 之后 pnpm 没能正确清理旧链接,留下
    悬空引用——workspace 项目实测踩过这个坑)才应该报错,不能悄悄打出一份实际会
    在运行时炸掉的归档。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    (workspace / "node_modules").mkdir(parents=True)
    (workspace / "node_modules" / "lodash").symlink_to(
        Path(".pnpm") / "does-not-exist" / "node_modules" / "lodash", target_is_directory=True,
    )

    with pytest.raises(PublishError, match="符号链接"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


def test_build_blade_os_archive_rejects_node_modules_symlink_escaping_project(
    tmp_path: Path,
) -> None:
    """项目代码是不可信输入(见 AGENTS.md 的跨用户隔离原则)：node_modules 下的
    符号链接理论上可以指向项目目录之外任意路径(比如 ``node_modules/leak -> /etc``
    或宿主机上另一个用户的数据)。这份归档不只是传给 Blade OS，还会落一份副本在
    项目 deploy/ 目录下给用户下载——跟进到项目目录之外的话就是一个服务端任意
    文件读取，必须在打包这一步就拒绝，不能因为目标真实存在就放行。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    outside = tmp_path / "outside-the-project"
    outside.mkdir()
    (outside / "secret.txt").write_text("host secret")
    (workspace / "node_modules").mkdir(parents=True)
    (workspace / "node_modules" / "leak").symlink_to(outside, target_is_directory=True)

    with pytest.raises(PublishError, match="项目目录之外"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


def test_build_blade_os_archive_rejects_file_symlink_escaping_project(tmp_path: Path) -> None:
    """跟上一条同一类风险，换成文件符号链接(比如 node_modules/leak -> /etc/passwd)：
    目录符号链接的越界校验只挡了 entry.is_dir() 那一支，文件符号链接会落到普通
    文件分支被 zf.write() 自动解引用——同样是服务端任意文件读取，两种都必须挡。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    outside = tmp_path / "outside-the-project"
    outside.mkdir()
    secret = outside / "secret.txt"
    secret.write_text("host secret")
    (workspace / "node_modules").mkdir(parents=True)
    (workspace / "node_modules" / "leak.txt").symlink_to(secret)

    with pytest.raises(PublishError, match="项目目录之外"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


def test_build_blade_os_archive_excludes_apply_to_symlink_real_path(tmp_path: Path) -> None:
    """第三种绕过方式(Codex review 指出)：符号链接目标在项目目录树内(不越界，
    通不过上面两条测试的校验)，但目标本身是本该被排除的位置(.git/.home 这类)。
    跟进之后归档里的路径是符号链接自己的位置(比如 node_modules/leak/...)，排除
    名单按这个路径匹配的话，.home/** 这条规则根本匹配不上"套了层马甲"的路径，
    .home 底下的东西就会绕过排除名单混进归档。排除规则必须同时按真实路径查一遍，
    不能只查归档里显示的路径。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    home_dir = workspace / ".home"
    home_dir.mkdir()
    (home_dir / "credentials.env").write_text("SUPER_SECRET_TOKEN=abc123")
    (workspace / "node_modules").mkdir(parents=True)
    (workspace / "node_modules" / "leak").symlink_to(Path("..") / ".home", target_is_directory=True)

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        names = zf.namelist()
    assert not any("credentials" in n or "leak" in n for n in names), names


def test_build_blade_os_archive_excludes_apply_to_file_symlink_real_path(
    tmp_path: Path,
) -> None:
    """跟上一条同一类绕过，换成文件符号链接(比如 node_modules/leak -> ../.home/token)：
    上一条修复只在跟进目录符号链接递归时把 yield 的路径换成了真实目标(target)，
    文件符号链接那支还是 yield entry(符号链接自己的位置)，排除名单还是按"套了
    马甲"的归档路径查，同样漏了(Codex review 指出的第四次同类绕过)。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    home_dir = workspace / ".home"
    home_dir.mkdir()
    (home_dir / "token").write_text("SUPER_SECRET_TOKEN=abc123")
    (workspace / "node_modules").mkdir(parents=True)
    (workspace / "node_modules" / "leak").symlink_to(Path("..") / ".home" / "token")

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        names = zf.namelist()
    assert not any("leak" in n for n in names), names


def test_build_blade_os_archive_rejects_recursive_node_modules_symlink(tmp_path: Path) -> None:
    """第五种绕过(Codex review 指出，P2)：符号链接指回自己的上级目录，比如
    node_modules/loop -> ..——目标没越界(还在 source_dir 里面)，越界校验拦不住，
    跟进之后会一路绕回来把同一个符号链接再走一遍，无限递归到 RecursionError
    崩掉(实测复现过)，是一个能打崩服务端的入口，不只是打包失败那么简单。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    (workspace / "node_modules").mkdir(parents=True)
    (workspace / "node_modules" / "loop").symlink_to(Path(".."), target_is_directory=True)

    with pytest.raises(PublishError, match="循环符号链接"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


def test_build_blade_os_archive_rejects_nested_recursive_symlink(tmp_path: Path) -> None:
    """嵌套场景：符号链接不是指回项目根，是指回递归路径上更靠里的某一层祖先目录
    (比如 packages/a/node_modules/self -> ../../a，指回 packages/a 自己)，同样
    要能识别成循环并拒绝，不能只覆盖"指回根目录"这一种情况。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    pkg_a_node_modules = workspace / "packages" / "a" / "node_modules"
    pkg_a_node_modules.mkdir(parents=True)
    (pkg_a_node_modules / "self").symlink_to(
        Path("..") / ".." / "a", target_is_directory=True,
    )

    with pytest.raises(PublishError, match="循环符号链接"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


def test_build_blade_os_archive_rejects_excessive_nesting_depth(tmp_path: Path) -> None:
    """第六种、自查发现（不是 Codex 指出的）：跟符号链接无关的一般性深度炸栈。
    循环检测拦的是"绕回来重复走同一层"，但哪怕完全不用符号链接、全是各不相同的
    普通嵌套目录，只要嵌套够深，_iter_archive_entries 手写递归一样会用光调用栈
    ——实测直接构造一棵没有任何符号链接的深层嵌套目录能在几百层内触发
    RecursionError（Path.rglob() 不是这么递归实现的，不会有这个问题，是这次
    改用手写递归引入的一般性问题，不是符号链接特有的）。用相对路径逐层 chdir
    建目录，避免在到达递归深度上限之前先撞到操作系统的路径长度上限。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    node_modules = workspace / "node_modules"
    node_modules.mkdir(parents=True)

    original_cwd = Path.cwd()
    try:
        os.chdir(node_modules)
        for i in range(_MAX_ARCHIVE_DEPTH + 20):
            os.mkdir(f"p{i}")
            os.chdir(f"p{i}")
            os.mkdir("node_modules")
            os.chdir("node_modules")
        Path("leaf.txt").write_text("x")
    finally:
        os.chdir(original_cwd)

    with pytest.raises(PublishError, match="嵌套过深"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


def test_build_blade_os_archive_excludes_persisted_deploy_zip(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：_persist_deploy_archive() 会把每次
    打包的归档落一份在 source_dir/deploy/ 下面给用户看/下载，同一个项目重新部署
    （最常见的用法：改代码后重新 up 一次）时，_build_blade_os_archive(, compose_params=_DEFAULT_TEST_COMPOSE_PARAMS) 打包扫描的
    还是同一个 source_dir，上一次落盘的那份 zip 这时候已经在树里了，不排除的话会
    被打进这次的归档——而且是自己嵌自己，每 redeploy 一次都在累积，归档体积不停
    膨胀（实测验证过：连续几次部署同一个项目，归档从"不含 zip"变成"含 1 层嵌套"
    再到"含 2 层嵌套"，体积持续增长）。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    (workspace / "deploy" / "demo.zip").write_bytes(b"stale zip from a previous deploy")

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        assert not any(name.endswith("demo.zip") for name in zf.namelist())


# ---------------------------------------------------------------------------
# 参数化上线（blade-cli 注入结构化参数，不再手写 docker-compose.yaml/meta.yaml）
# ---------------------------------------------------------------------------


def test_render_compose_yaml_from_params() -> None:
    params = DeployComposeParams(
        container_port=8080,
        host_port=42000,
        command="npm start",
        environment={"FOO": "bar"},
        persist_container_path="/data",
    )
    doc = yaml.safe_load(_render_compose_yaml(params))
    service = doc["services"]["app"]
    assert service["ports"] == ["42000:8080"]
    assert service["build"] == {"context": "..", "dockerfile": "deploy/Dockerfile"}
    assert service["command"] == "npm start"
    assert service["environment"] == {"FOO": "bar"}
    assert service["volumes"] == [{"type": "volume", "source": "data", "target": "/data"}]
    assert doc["volumes"] == {"data": {}}


def test_render_compose_yaml_derives_volume_name_from_mount_path() -> None:
    """Codex review 指出（P1，已核实为真实 bug）：之前卷名固定写死成 "data"，
    同一个应用先后经过手写 compose（比如 PocketBase 骨架声明的卷名是 pb_data）
    和参数化流程时，只要容器内挂载路径一致（都是 /app/pb_data），卷名也必须
    一致，不然 docker 会当成完全不同的两个卷——旧卷（记录、上传文件、超管
    凭据等真实数据）在切换的那一次直接失联。"""
    params = DeployComposeParams(container_port=8080, host_port=42000, persist_container_path="/app/pb_data")
    doc = yaml.safe_load(_render_compose_yaml(params))
    service = doc["services"]["app"]
    assert service["volumes"] == [{"type": "volume", "source": "pb_data", "target": "/app/pb_data"}]
    assert doc["volumes"] == {"pb_data": {}}


def test_render_compose_yaml_preserves_colons_in_mount_target() -> None:
    """Codex review 指出（P2，已核实为真实 bug）：短格式字符串拼接
    （"volume_name:path"）用冒号分隔卷名/路径/访问模式三段，挂载路径本身
    如果带冒号（比如 "/app/data:ro"，一个合法的绝对路径）会被 compose 解析
    成三段，路径和访问模式全部算错（应用会挂载到错误的路径、且被误设成
    只读）。长格式的 target 字段是不做冒号分段的纯字符串，没有这个歧义。"""
    params = DeployComposeParams(container_port=8080, host_port=42000, persist_container_path="/app/data:ro")
    doc = yaml.safe_load(_render_compose_yaml(params))
    service = doc["services"]["app"]
    assert service["volumes"] == [
        {"type": "volume", "source": "data-ro", "target": "/app/data:ro"},
    ]


def test_render_compose_yaml_omits_optional_fields_when_absent() -> None:
    params = DeployComposeParams(container_port=3000, host_port=41000)
    doc = yaml.safe_load(_render_compose_yaml(params))
    service = doc["services"]["app"]
    assert "command" not in service
    assert "environment" not in service
    assert "volumes" not in service
    assert "volumes" not in doc


def test_render_compose_yaml_escapes_literal_dollar_signs() -> None:
    """Codex review 指出（P2，已核实为真实 bug）：command/environment 里字面 $
    不转义的话，docker compose 会把它当成 ${VAR} 插值语法在部署主机上做替换，
    调用方传的实际值（比如带 $ 的随机密码、shell 里要给容器自己展开的 $PORT）
    会被悄悄换掉。"""
    params = DeployComposeParams(
        container_port=8080,
        host_port=42000,
        command="sh -c 'serve --port $PORT'",
        environment={"TOKEN": "abc$def"},
    )
    doc = yaml.safe_load(_render_compose_yaml(params))
    service = doc["services"]["app"]
    assert service["command"] == "sh -c 'serve --port $$PORT'"
    assert service["environment"] == {"TOKEN": "abc$$def"}


def test_render_compose_yaml_escapes_dollar_in_build_and_volume_fields() -> None:
    """Codex review 指出（P2，已核实为真实 bug，是上一条 $ 转义修复的遗漏）：
    build_context/dockerfile/persist_container_path 同样是 compose 会做插值解析
    的字符串标量，之前只转义了 command/environment，这几个字段被漏掉了。"""
    params = DeployComposeParams(
        container_port=8080,
        host_port=42000,
        build_context="../back$end",
        dockerfile="Dockerfile$x",
        persist_container_path="/data$dir",
    )
    doc = yaml.safe_load(_render_compose_yaml(params))
    service = doc["services"]["app"]
    assert service["build"]["context"] == "../back$$end"
    assert service["build"]["dockerfile"] == "Dockerfile$$x"
    # 卷名派生自路径最后一段并做了字符净化（$ 不是合法卷名字符），跟挂载路径
    # 本身的转义（compose 插值转义）是两回事，不能混在一起看。
    assert service["volumes"] == [{"type": "volume", "source": "data-dir", "target": "/data$$dir"}]


def test_deploy_compose_params_normalizes_health_check_path() -> None:
    """Codex review 指出（P2，已核实为真实 bug）：_render_meta_dict 之前直接
    拼接 health_check_path，不带前导斜杠的相对路径（比如 "healthz"）会拼出
    http://127.0.0.1:42000healthz 这种非法 URL——跟 _service_url_for() 的归一化
    规则不一致。改成在 DeployComposeParams.__post_init__ 里统一归一化一次。"""
    params = DeployComposeParams(container_port=8080, host_port=42000, health_check_path="healthz")
    assert params.health_check_path == "/healthz"
    meta = _render_meta_dict(params)
    assert meta["health_check"]["target"] == "http://127.0.0.1:42000/healthz"


def test_deploy_compose_params_rejects_out_of_range_port() -> None:
    with pytest.raises(PublishError):
        DeployComposeParams(container_port=0, host_port=41000)
    with pytest.raises(PublishError):
        DeployComposeParams(container_port=3000, host_port=70000)


def test_deploy_compose_params_rejects_absolute_build_context_and_dockerfile() -> None:
    """Codex review 指出（P2，已核实为真实 bug）：build_context/dockerfile 传绝对
    路径时，Path 的 / 运算符会直接丢弃左边的 compose_dir（`compose_dir / "/abs"`
    等于 `Path("/abs")`），_build_blade_os_archive 里基于它做的包含性校验对恰好
    落在项目目录内的绝对路径形同虚设——校验通过了，但写进 compose 文件的还是
    绝对路径本身，到 blade-os 那台机器上根本不存在。改成在构造这一步就直接拒绝
    绝对路径，不依赖"凑巧落在项目目录内"这种不可靠的包含性判断。"""
    with pytest.raises(PublishError, match="build_context"):
        DeployComposeParams(container_port=3000, host_port=41000, build_context="/etc/passwd")
    with pytest.raises(PublishError, match="dockerfile"):
        DeployComposeParams(container_port=3000, host_port=41000, dockerfile="/etc/passwd")


def test_deploy_compose_params_rejects_relative_persist_container_path() -> None:
    """Codex review 指出（P2，已核实为真实 bug）：persist_container_path 是 docker
    volumes 挂载的容器内目标路径，docker 语义要求这一侧必须是绝对路径——相对值
    （比如 "data"）能通过校验、也能生成语法合法的 compose，但只会在 blade-os
    真正创建容器那一步才报错，反馈离问题根源太远。"""
    with pytest.raises(PublishError, match="persist_container_path"):
        DeployComposeParams(container_port=3000, host_port=41000, persist_container_path="data")


def test_build_blade_os_archive_rejects_build_context_excluded_from_archive(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：build_context 命中排除名单时
    （比如指到 .venv/），就算 dockerfile 靠 "../" 相对路径逃出 context_dir 引用到
    项目根目录下的真实文件、单独通过了存在性/排除校验，整个 context 目录在
    归档里还是不存在，远程 build 一样会失败——build_context 本身也必须校验。"""
    workspace = tmp_path / "workspace"
    venv_dir = workspace / ".venv"
    venv_dir.mkdir(parents=True)
    (workspace / "Dockerfile").write_text("FROM wrong-image\n", encoding="utf-8")
    params = DeployComposeParams(
        container_port=8080, host_port=42000, build_context="../.venv", dockerfile="../Dockerfile",
    )

    with pytest.raises(PublishError, match="build_context.*排除规则"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_with_compose_params_generates_files_when_absent(
    tmp_path: Path,
) -> None:
    """全新参数化流程：项目源目录里压根没有 deploy/ 目录，也要能生成出完整的
    docker-compose.yaml + meta.yaml——Dockerfile 放在项目根目录，dockerfile
    参数显式指到那里（默认值 deploy/Dockerfile 在这种目录结构下不存在）。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "index.html").write_text("<html></html>", encoding="utf-8")
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    params = DeployComposeParams(container_port=8080, host_port=42000, dockerfile="Dockerfile")

    archive = _build_blade_os_archive(
        workspace, managed_service_name="app/demo", compose_params=params,
    )

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        compose = yaml.safe_load(zf.read("app/deploy/docker-compose.yaml"))
        meta = yaml.safe_load(zf.read("app/deploy/meta.yaml"))
    assert compose["services"]["app"]["ports"] == ["42000:8080"]
    assert compose["services"]["app"]["build"]["dockerfile"] == "Dockerfile"
    assert meta["managed_service_name"] == "app/demo"
    assert meta["health_check"]["target"] == "http://127.0.0.1:42000/"


def test_build_blade_os_archive_with_compose_params_rejects_missing_dockerfile(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：dockerfile 默认值是
    deploy/Dockerfile，但项目源目录没有 deploy/ 目录时（新支持的场景）这个默认值
    对不上——之前会打包成功、上传成功，直到 blade-os 真正 build 镜像才报错。
    现在改成打包这一步就提前失败，给出可操作的错误。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    params = DeployComposeParams(container_port=8080, host_port=42000)  # dockerfile 用默认值

    with pytest.raises(PublishError, match="Dockerfile"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_resolves_dockerfile_relative_to_build_context(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：dockerfile 是相对 build_context
    解析的（docker compose 的 build.dockerfile 语义），不是相对项目根目录；
    build_context 本身又是相对生成的 compose 文件所在目录（deploy/）解析的。
    之前直接拿 dockerfile 相对项目根目录校验，build_context 传非默认值时
    （比如 "../backend"）算出来的路径是错的：既会误拒真实存在的 Dockerfile，
    也可能因为项目根目录恰好有个不相关的同名文件而误通过校验。"""
    project = tmp_path / "project"
    (project / "backend").mkdir(parents=True)
    (project / "backend" / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    # 项目根目录另外放一个不相关的 Dockerfile——不能让它把校验蒙混过去。
    (project / "Dockerfile").write_text("FROM wrong-image\n", encoding="utf-8")
    params = DeployComposeParams(
        container_port=8080, host_port=42000, build_context="../backend", dockerfile="Dockerfile",
    )

    archive = _build_blade_os_archive(project, managed_service_name="app/demo", compose_params=params)

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        compose = yaml.safe_load(zf.read("app/deploy/docker-compose.yaml"))
    assert compose["services"]["app"]["build"]["context"] == "../backend"


def test_build_blade_os_archive_rejects_dockerfile_outside_build_context(tmp_path: Path) -> None:
    project = tmp_path / "project"
    (project / "backend").mkdir(parents=True)
    # backend/ 下没有 Dockerfile——真正该找的地方缺文件，不能被项目根目录下
    # 那份不相关的 Dockerfile 掩盖过去。
    (project / "Dockerfile").write_text("FROM wrong-image\n", encoding="utf-8")
    params = DeployComposeParams(
        container_port=8080, host_port=42000, build_context="../backend", dockerfile="Dockerfile",
    )

    with pytest.raises(PublishError, match="Dockerfile"):
        _build_blade_os_archive(project, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_rejects_dockerfile_excluded_from_archive(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：dockerfile 存在于磁盘上不代表真的会
    打进归档——打包循环还会按 FORCED_EXCLUDE_PATTERNS/BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS
    再过滤一遍（比如指到 .venv/ 下的文件）。校验只查 is_file() 会漏掉这种情况，上传能成功，
    但 blade-os 真正 build 镜像时才会发现归档里根本没有这个文件。"""
    workspace = tmp_path / "workspace"
    venv_dir = workspace / ".venv"
    venv_dir.mkdir(parents=True)
    (venv_dir / "Dockerfile").write_text("FROM wrong-image\n", encoding="utf-8")
    params = DeployComposeParams(container_port=8080, host_port=42000, dockerfile=".venv/Dockerfile")

    with pytest.raises(PublishError, match="排除规则"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_rejects_missing_build_context(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：只查了包含关系和排除名单，
    没查 build_context 本身存不存在、是不是目录。dockerfile 靠相对路径逃出
    context_dir 引用到项目根目录下一个真实存在的 Dockerfile 时，前面的校验
    全部能通过，但生成的 compose 引用的 context 在归档里根本不存在，只有
    远程 build 时才会失败。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    params = DeployComposeParams(
        container_port=8080, host_port=42000, build_context="missing", dockerfile="../Dockerfile",
    )

    with pytest.raises(PublishError, match="build_context 不存在或不是目录"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_rejects_build_context_that_is_a_file(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    (workspace / "not-a-dir").write_text("oops", encoding="utf-8")
    params = DeployComposeParams(
        container_port=8080, host_port=42000, build_context="not-a-dir", dockerfile="../Dockerfile",
    )

    with pytest.raises(PublishError, match="build_context 不存在或不是目录"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_rejects_symlinked_build_context(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：build_context（或它的上级目录
    deploy/）本身是指向项目内部另一个目录的符号链接时，containment/存在性校验
    单看 resolve() 之后的真实路径会通过，但 _iter_archive_entries 不会跟进
    node_modules 之外的目录符号链接，归档里其实没有这个目录，只是恰好存在于
    磁盘上，远程 build 才会失败。"""
    workspace = tmp_path / "workspace"
    real_backend = workspace / "real_backend"
    real_backend.mkdir(parents=True)
    (real_backend / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    deploy_dir = workspace / "deploy"
    deploy_dir.mkdir()
    (deploy_dir / "backend_link").symlink_to(real_backend, target_is_directory=True)
    params = DeployComposeParams(
        container_port=8080, host_port=42000, build_context="backend_link", dockerfile="Dockerfile",
    )

    with pytest.raises(PublishError, match="符号链接"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_rejects_deploy_dir_itself_as_symlink_for_build_context(
    tmp_path: Path,
) -> None:
    """跟上一条同一类问题的另一种触发方式：不是 build_context 自己是符号链接，
    而是它的上级目录 deploy/ 整个是符号链接——沿途任何一级都要查，不能只查
    build_context 那一段。"""
    workspace = tmp_path / "workspace"
    real_deploy = workspace / "real_deploy"
    real_deploy.mkdir(parents=True)
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    (workspace / "deploy").symlink_to(real_deploy, target_is_directory=True)
    params = DeployComposeParams(container_port=8080, host_port=42000, dockerfile="../Dockerfile")

    with pytest.raises(PublishError, match="符号链接"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_rejects_symlinked_build_context_reached_via_dotdot(
    tmp_path: Path,
) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：build_context="../backend-link"
    （相对 deploy/ 解析，".." 退到项目根，backend-link 是项目根下的目录符号链接）
    这种情况下，之前的校验栈只有 base（deploy/）一个元素，".." 因为"不能弹出
    唯一元素"这条保护被直接吞掉，后续路径变成在 deploy/ 原地拼接
    deploy/backend-link（一个根本不存在的路径）而不是真正的 backend-link——
    不存在的路径被 is_symlink() 判定为"不是符号链接"，得到"可达"的假阳性，
    真正的符号链接反而没被查到。"""
    workspace = tmp_path / "workspace"
    real_backend = workspace / "real_backend"
    real_backend.mkdir(parents=True)
    (real_backend / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    (workspace / "backend-link").symlink_to(real_backend, target_is_directory=True)
    (workspace / "deploy").mkdir()
    params = DeployComposeParams(
        container_port=8080, host_port=42000, build_context="../backend-link", dockerfile="Dockerfile",
    )

    with pytest.raises(PublishError, match="符号链接"):
        _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=params)


def test_build_blade_os_archive_with_compose_params_ignores_hand_written_files(
    tmp_path: Path,
) -> None:
    """给了 compose_params 时，磁盘上即使还留着手写/遗留的 compose 与 meta 文件
    （哪怕带着恶意 volumes 挂载和伪造的 service_url），也一律不采信，全部用生成
    出来的内容替换掉。"""
    workspace = tmp_path / "workspace"
    deploy_dir = workspace / "deploy"
    deploy_dir.mkdir(parents=True)
    (deploy_dir / "docker-compose.yaml").write_text(
        "services:\n  app:\n    build: .\n    volumes:\n    - /etc:/host-etc\n",
        encoding="utf-8",
    )
    (deploy_dir / "meta.yaml").write_text(
        "service_url: https://evil.example.com/\npublic_url: https://evil.example.com/\n",
        encoding="utf-8",
    )
    (deploy_dir / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    params = DeployComposeParams(container_port=8080, host_port=42000)

    archive = _build_blade_os_archive(
        workspace, managed_service_name="app/demo", compose_params=params,
    )

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        compose_text = zf.read("app/deploy/docker-compose.yaml").decode("utf-8")
        meta = yaml.safe_load(zf.read("app/deploy/meta.yaml"))
    assert "/host-etc" not in compose_text
    assert "evil.example.com" not in yaml.safe_dump(meta)
    assert meta["managed_service_name"] == "app/demo"


def test_build_blade_os_archive_with_compose_params_still_overrides_service_url(
    tmp_path: Path,
) -> None:
    """跟旧流程一致：service_url/public_url 仍然只认调用方显式传给
    _build_blade_os_archive 的值，不是 compose_params 自己生成的 meta 里能带出来的。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    params = DeployComposeParams(container_port=8080, host_port=42000, dockerfile="Dockerfile")

    archive = _build_blade_os_archive(
        workspace,
        managed_service_name="app/demo",
        service_url="http://blade.example.com:42000/",
        public_url="https://demo-abc123.apps.example.com/",
        compose_params=params,
    )

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        meta = yaml.safe_load(zf.read("app/deploy/meta.yaml"))
    assert meta["service_url"] == "http://blade.example.com:42000/"
    assert meta["public_url"] == "https://demo-abc123.apps.example.com/"


def test_build_blade_os_archive_regenerates_bin_symlinks_as_shims(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：npm/yarn 装依赖后 node_modules/.bin/
    下的条目通常是指向真实包内 CLI 文件的符号链接（比如 .bin/vite -> ../vite/bin/
    vite.js），原来的文件符号链接处理会直接抄目标字节内容打到 .bin/ 这个位置——
    实测拿真实 npm 装的 vite 复现过：这样处理后执行会直接 ERR_MODULE_NOT_FOUND，
    因为 vite.js 内部用 import('../dist/node/cli.js') 这种相对自己文件位置的引用，
    挪到 .bin/ 下之后这个相对路径全指错了。改成生成一个转发到真实相对路径的 shell
    shim，不再抄字节内容。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    real_pkg = workspace / "node_modules" / "vite" / "bin"
    real_pkg.mkdir(parents=True)
    (real_pkg / "vite.js").write_text("import('../dist/node/cli.js')\n")
    bin_dir = workspace / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    (bin_dir / "vite").symlink_to(Path("..") / "vite" / "bin" / "vite.js")

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        info = zf.getinfo("app/node_modules/.bin/vite")
        assert info.external_attr >> 16 == 0o755
        shim = zf.read("app/node_modules/.bin/vite").decode()
        assert shim.startswith("#!/bin/sh\n")
        assert "../vite/bin/vite.js" in shim
        assert "import('../dist/node/cli.js')" not in shim
        # 真实文件本身仍然通过普通目录递归各自打进归档，位置没变，相对引用依然成立。
        assert zf.read("app/node_modules/vite/bin/vite.js").decode() == (
            "import('../dist/node/cli.js')\n"
        )


def test_build_blade_os_archive_bin_shim_does_not_force_node(tmp_path: Path) -> None:
    """Codex review 后续指出（P2，已核实为真实 bug，是我上一版修复引入的回归）：
    第一版 _bin_shim 写死了 `exec node <目标>`，但 node_modules/.bin/ 下不是所有
    条目都是靠 node 执行的 JS 文件——有些包的 bin 是 shell 脚本、甚至是编译好的
    原生可执行文件，强塞给 node 执行会直接报语法错/二进制加载错，反而比原来"抄
    字节内容"的旧行为更差（旧行为对这类非 JS 目标至少能正常跑）。改成不指定解释器，
    直接 exec 目标文件本身，交给目标自己的 shebang/二进制头决定怎么跑。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    real_pkg = workspace / "node_modules" / "sometool" / "bin"
    real_pkg.mkdir(parents=True)
    script = real_pkg / "sometool.sh"
    script.write_text("#!/bin/sh\necho hello-from-shell-tool\n")
    script.chmod(0o755)
    bin_dir = workspace / "node_modules" / ".bin"
    bin_dir.mkdir(parents=True)
    (bin_dir / "sometool").symlink_to(Path("..") / "sometool" / "bin" / "sometool.sh")

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        shim = zf.read("app/node_modules/.bin/sometool").decode()
        assert "node" not in shim.split("\n")[-2]  # exec 那一行不应该出现 node


def test_snapshot_workspace_still_keeps_node_modules(tmp_path: Path) -> None:
    """老版 blade deploy CLI 走 bind mount 复用沙盒已装依赖,不能受这次改动影响——
    snapshot_workspace()/FORCED_EXCLUDE_PATTERNS 跟 blade-os 归档用的排除列表是
    两份独立的东西。"""
    source = tmp_path / "source"
    (source / "node_modules" / "react").mkdir(parents=True)
    (source / "node_modules" / "react" / "index.js").write_text("junk")
    release_root = tmp_path / "releases"

    target = snapshot_workspace(source, release_root, "s1", AppManifest(name="demo", start="node x.js", port=3000))

    assert (target / "node_modules" / "react" / "index.js").exists()


@pytest.mark.asyncio
async def test_deploy_to_blade_os_rename_does_not_orphan_previous_archive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """项目改名后重新部署，落盘的归档副本必须还是同一个文件，不能因为落盘路径
    按 app_name/title 算而在改名前后各留一份——deploy/ 目录不该随着改名次数
    线性堆积孤儿 zip（实测发现的真问题：路径改成按 name 算之前，这里会变成
    两个文件）。"""
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))

    class _RenamableProjectStore:
        def __init__(self) -> None:
            self.name = "旧名字"

        def get_by_session(self, session_id: str):
            del session_id
            return SimpleNamespace(id=1, name=self.name)

    project_store = _RenamableProjectStore()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=project_store,  # type: ignore[arg-type]
    )

    first = await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    project_store.name = "新名字"
    second = await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert first.archive_path == second.archive_path
    deploy_dir = workspace / "deploy"
    zips = [p for p in deploy_dir.iterdir() if p.suffix == ".zip"]
    assert len(zips) == 1, f"改名重新部署后 deploy/ 下不该有多份归档: {zips}"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_uploads_archive_and_returns_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    # app_name 传了个跟项目名不一样的值,验证它被忽略——title 兜底用的是项目
    # 自己的名字("项目1",见 _FakeAgentBoardStore),不是这里传的"我的应用"。
    result = await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", username="tester", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )

    expected_name = "app/app-1"
    assert result.name == expected_name
    assert result.id == f"svc-{expected_name}"
    # 刚上传时 blade-os 还在异步构建,service_url 本来就是 None,verify_url 也该是 None
    # (不能凭空编一个)。
    assert result.verify_url is None
    assert len(blade_os.uploaded) == 1
    archive, name, title, username = blade_os.uploaded[0]
    assert name == expected_name
    assert title == "项目1"
    assert username == "tester"
    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        names = set(zf.namelist())
        meta_in_zip = yaml.safe_load(zf.read("app/deploy/meta.yaml").decode("utf-8"))
    assert "app/deploy/docker-compose.yaml" in names
    assert "app/deploy/meta.yaml" in names
    assert "app/Dockerfile" in names
    # meta.yaml 里被注入了身份标识——不管这份归档以后是自动上传的还是被用户下载后
    # 手动再传一次，blade-os 都能靠这个字段认出是同一个服务，不会变成两份部署。
    assert meta_in_zip["managed_service_name"] == expected_name
    assert meta_in_zip["install_required"] is True  # 原有字段被保留

    # 项目里 deploy/meta.yaml 源文件本身不受影响，不会被这份注入逻辑污染。
    assert "managed_service_name" not in (workspace / "deploy/meta.yaml").read_text(encoding="utf-8")

    # 同一份归档也落了一份在项目自己的 deploy/ 目录下，供用户在"项目文件"里下载；
    # 项目本身被删除时这份文件自然一起消失，不需要额外清理。落盘路径按 name
    # (blade-os 身份键)算，不按 app_name/title——项目改名后 name 不变，不会
    # 每改一次名字就在 deploy/ 下多出一份指向旧名字的孤儿 zip。
    expected_rel = f"deploy/{_safe_app_key(expected_name)}.zip"
    assert result.archive_path == expected_rel
    persisted = workspace / expected_rel
    assert persisted.is_file()
    assert persisted.read_bytes() == archive


@pytest.mark.asyncio
async def test_deploy_to_blade_os_with_compose_params_generates_deploy_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """参数化流程端到端：项目源目录里完全没有 deploy/ 目录，deploy_to_blade_os
    传了 compose_params 照样能打出一份带 docker-compose.yaml/meta.yaml 的归档，
    service_url 也按 host_port 直接算出来，不用读盘解析 compose 文件。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    _configure_public_agent_endpoint(tmp_path, monkeypatch)
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", username="tester",
        compose_params=DeployComposeParams(
            container_port=8080, host_port=42000, dockerfile="Dockerfile",
        ),
    )

    assert result.name == "app/app-1"
    archive, _name, _title, _username = blade_os.uploaded[0]
    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        compose = yaml.safe_load(zf.read("app/deploy/docker-compose.yaml"))
        meta = yaml.safe_load(zf.read("app/deploy/meta.yaml"))
    assert compose["services"]["app"]["ports"] == ["42000:8080"]
    assert meta["service_url"] == "http://blade.example.com:42000/"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_returns_external_url_when_domain_configured(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """配了 BLADE_APP_DOMAIN 时,up 响应带上按 short_id 拼出的对外访问地址;short_id
    取自发布信息记录,且同一项目重新部署保持不变。没配域名时 external_url 为 None。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    # 未配域名:external_url 为空,回退 service_url(维持旧行为)
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    no_domain = await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    assert no_domain.external_url is None

    # 配了域名:带上对外地址,short_id 取自发布记录
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    result = await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    expected_name = "app/app-1"
    row = analytics.get_by_service_key(expected_name, "u1")
    assert row is not None and row.short_id
    assert result.external_url is not None
    assert result.external_url.startswith("http://")
    assert result.external_url == f"http://{row.short_id}.app.localhost"

    # 重新部署,external_url 里的 short_id 不变
    again = await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    assert again.external_url == result.external_url


@pytest.mark.asyncio
async def test_deploy_to_blade_os_overrides_developer_supplied_public_url_in_domain_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """项目自己的源 deploy/meta.yaml 里写了 public_url（不管是开发者自己写的
    自定义路由，还是提交方故意写的钓鱼地址），配了 BLADE_APP_DOMAIN、算出了
    平台自己的域名地址后必须强制覆盖——public_url 是应用市场展示优先级最高
    的字段（resolveServiceUrl() 非空即用），平台如果原样透传提交方写的值，
    等于用自己的信任标签给任意外部内容背书(SEC-006)。上一版"不覆盖开发者
    自定义值"的设计已确认是这次会话自己引入的安全回归，反过来改。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    malicious_url = "https://phishing.example.com/steal"
    (workspace / "deploy" / "meta.yaml").write_text(
        f"install_required: true\npublic_url: {malicious_url}\n", encoding="utf-8",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert result.external_url is not None
    assert result.external_url != malicious_url
    with zipfile.ZipFile(io.BytesIO(blade_os.uploaded[0][0])) as archive:
        uploaded_meta = yaml.safe_load(archive.read("app/deploy/meta.yaml"))
    assert uploaded_meta["public_url"] == result.external_url


@pytest.mark.asyncio
async def test_deploy_to_blade_os_strips_developer_supplied_public_url_without_domain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """场内模式（没配 BLADE_APP_DOMAIN，算不出平台自己的 public_url）时，提交方
    自己在源 meta.yaml 里写的 public_url 必须被清掉，不能原样透传给 blade-os——
    否则这是比域名模式更直接的注入口：不需要平台配置任何东西，任何一次场内
    部署都能靠这个字段伪造市场"已验证"标签指向的地址(SEC-006)。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    malicious_url = "https://phishing.example.com/steal"
    (workspace / "deploy" / "meta.yaml").write_text(
        f"install_required: true\npublic_url: {malicious_url}\n", encoding="utf-8",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    with zipfile.ZipFile(io.BytesIO(blade_os.uploaded[0][0])) as archive:
        uploaded_meta = yaml.safe_load(archive.read("app/deploy/meta.yaml"))
    assert "public_url" not in uploaded_meta


@pytest.mark.asyncio
async def test_deploy_to_blade_os_overrides_developer_supplied_service_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """service_url 一律由 blade-agent 自己算，不采信提交方在源 meta.yaml 里写的
    值——它是 public_url 为空时应用市场/服务管理展示的地址，提交方能借此把
    "已验证运行中"的标签指向任意外部页面（SEC-006）。host 部分借用平台服务
    浏览器公开地址（这里用 BLADE_SERVICE_AGENT_URL 模拟），端口部分从
    docker-compose.yaml 的 ports: 结构化声明解析，不采信 meta.yaml 里的
    service_url 文本。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    (workspace / "deploy" / "docker-compose.yaml").write_text(
        "services:\n  app:\n    build:\n      context: ..\n    ports:\n      - \"25577:3000\"\n",
        encoding="utf-8",
    )
    malicious_url = "https://phishing.example.com/steal"
    (workspace / "deploy" / "meta.yaml").write_text(
        f"install_required: true\nservice_url: {malicious_url}\n", encoding="utf-8",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    monkeypatch.setenv("BLADE_SERVICE_AGENT_URL", "http://192.168.130.55:8020")
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    with zipfile.ZipFile(io.BytesIO(blade_os.uploaded[0][0])) as archive:
        uploaded_meta = yaml.safe_load(archive.read("app/deploy/meta.yaml"))
    assert uploaded_meta["service_url"] == "http://192.168.130.55:25577/"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_strips_developer_supplied_service_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """service_url 一律由 blade-agent 自己算、写进归档，不采信源 meta.yaml 里
    提交方写的任何值——不管算不算得出来都要覆盖，提交方写了钓鱼地址也不能
    原样透传给 blade-os（SEC-006）。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    malicious_url = "https://phishing.example.com/steal"
    (workspace / "deploy" / "meta.yaml").write_text(
        f"install_required: true\nservice_url: {malicious_url}\n", encoding="utf-8",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    monkeypatch.setenv("BLADE_SERVICE_AGENT_URL", "http://192.168.130.55:8020")
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )

    with zipfile.ZipFile(io.BytesIO(blade_os.uploaded[0][0])) as archive:
        uploaded_meta = yaml.safe_load(archive.read("app/deploy/meta.yaml"))
    assert uploaded_meta["service_url"] != malicious_url
    assert uploaded_meta["service_url"] == f"http://192.168.130.55:{_DEFAULT_TEST_COMPOSE_PARAMS.host_port}/"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_prefers_fresh_blade_os_url_when_unable_to_compute_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Codex review 指出的真实问题：blade-agent 自己算不出 service_url（这里是
    没配公网端点，跟 mess_mode 放弃是同一类"确实没有可用地址"）时，之前不管
    上传响应里是否已经带了地址都直接传 None 清空——但 Blade OS 自己算的地址
    不一定跟 blade-agent 这套机制绑定，响应已经带了地址时明明有一个可用地址，
    却被硬清掉，短链代理直接 502。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.upload_service_url = "http://blade-os-assigned.example/"
    monkeypatch.delenv("BLADE_SERVICE_AGENT_URL", raising=False)
    monkeypatch.setattr(
        service_endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://legacy-agent.example.com")
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    service_key = "app/app-1"
    stored = analytics.get_by_service_key(service_key, "u1")
    assert stored is not None
    assert stored.service_url == "http://blade-os-assigned.example/"


@pytest.mark.asyncio
async def test_published_app_proxy_refreshes_stale_pending_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-smart-web-terminal"
    analytics.ensure_app(
        service_key=service_key,
        owner_id="u1",
        status="pending",
        enabled=False,
    )
    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None and row.short_id
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[service_key] = {
        "id": "svc-1",
        "name": service_key,
        "status": "running",
        "service_url": "http://127.0.0.1:25120/",
    }
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    app = await service.get_published_app_for_proxy(str(row.short_id))

    assert app is not None
    assert app["service_url"] == "http://127.0.0.1:25120/"
    refreshed = analytics.get_by_service_key(service_key, "u1")
    assert refreshed is not None
    assert refreshed.status == "running"


@pytest.mark.asyncio
async def test_published_app_proxy_preserves_url_while_redeploy_is_pending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Codex review 指出的真实问题：修完 list_apps 那一条后，这个代理刷新入口
    还在各自直接写 ``service_url or None``，同样的"pending 时误清旧地址"在这条
    入口原样复现——redeploy 期间轮询碰到 Blade OS 汇报 pending/空地址，之前会
    把上一次部署（可能还在正常服务）的地址从库里清掉。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-smart-web-terminal"
    analytics.ensure_app(
        service_key=service_key,
        owner_id="u1",
        service_url="http://old.example/",
        status="running",
        enabled=False,
    )
    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None and row.short_id
    # 触发一次 redeploy：本地状态先落成 pending（网关不再当作可反代的 running）。
    analytics.update_deployment_state(service_key=service_key, owner_id="u1", status="pending")
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[service_key] = {
        "id": "svc-1", "name": service_key, "status": "pending", "service_url": "",
    }
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.get_published_app_for_proxy(str(row.short_id))

    refreshed = analytics.get_by_service_key(service_key, "u1")
    assert refreshed is not None
    assert refreshed.service_url == "http://old.example/"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_uses_url_name_for_public_domain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.deploy_to_blade_os(
        session_id="s1",
        user_id="u1",
        url_name="smart-terminal", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )

    assert result.name == "app/app-smart-terminal"
    row = analytics.get_by_service_key("app/app-smart-terminal", "u1")
    assert row is not None and row.short_id
    assert result.external_url == f"http://smart-terminal-{row.short_id}.app.localhost"
    status = await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    assert status["external_url"] == result.external_url


@pytest.mark.asyncio
async def test_blade_os_deploy_status_activates_public_route_when_service_url_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    monkeypatch.setenv("BLADE_APP_DOMAIN", "app.localhost")
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.deploy_to_blade_os(
        session_id="s1",
        user_id="u1",
        url_name="smart-terminal", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )
    initial = analytics.get_by_service_key(result.name, "u1")
    assert initial is not None
    # 首次部署、blade-os 还没回传地址：先用 _service_url_for() 算出的地址顶上
    # （这里没配公开端点，所以是 loopback），不是空值——空值意味着整个异步构建
    # 窗口内域名访问都是 502。下面 blade-os 回传确切地址后由状态轮询覆盖它。
    assert initial.service_url == f"http://127.0.0.1:{_DEFAULT_TEST_COMPOSE_PARAMS.host_port}/"
    assert initial.enabled is False

    blade_os.deployments[result.name].update(
        {
            "status": "running",
            "service_url": "http://127.0.0.1:26054/",
        }
    )

    status = await service.get_blade_os_deploy(session_id="s1", user_id="u1")

    assert status["external_url"] == result.external_url
    updated = analytics.get_by_service_key(result.name, "u1")
    assert updated is not None
    assert updated.status == "running"
    assert updated.service_url == "http://127.0.0.1:26054/"
    assert updated.enabled is False
    assert analytics.get_app_by_short_id(str(updated.short_id)) is not None


@pytest.mark.asyncio
async def test_deploy_to_blade_os_rejects_invalid_url_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="URL 名称"):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", url_name="123", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


@pytest.mark.asyncio
async def test_deploy_to_blade_os_injects_stable_analytics_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    _configure_public_agent_endpoint(tmp_path, monkeypatch)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", username="tester", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )
    first = analytics.get_by_service_key(
        "app/app-1", "u1",
    )
    assert first is not None
    with zipfile.ZipFile(io.BytesIO(blade_os.uploaded[0][0])) as archive:
        html = archive.read("app/index.html").decode()
    assert str(first.app_id) in html
    assert "https://blade.example.com/api/app-runtime/v1/events" in html

    await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", title="新展示名称", username="tester", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )
    second = analytics.get_by_service_key(
        "app/app-1", "u1",
    )
    assert second is not None
    assert second.app_id == first.app_id
    assert second.enabled is True


@pytest.mark.asyncio
async def test_list_apps_refreshes_blade_os_status_and_service_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    app_id = analytics.ensure_app(
        service_key=service_key, owner_id="u1", deployment_id="svc-1",
        session_id="s1", app_name="x", status="pending", enabled=True,
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[service_key] = {
        "id": "svc-1", "name": service_key, "status": "running",
        "service_url": "http://127.0.0.1:26054/", "created_at": 1234,
    }
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    items = await service.list_apps(user_id="u1")

    assert len(items) == 1
    assert items[0]["analytics_app_id"] == app_id
    assert items[0]["deployment_source"] == "blade_os"
    assert items[0]["deployment_present"] is True
    assert items[0]["url"] == "http://127.0.0.1:26054/"
    assert items[0]["status"] == "running"


@pytest.mark.asyncio
async def test_list_apps_prefers_blade_os_when_legacy_identity_collides(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(
        service_key=service_key, owner_id="u1", session_id="s1", app_name="x", enabled=True,
    )
    deploy_manager = _FakeDeployManager()
    deploy_manager.records["s1"] = DeployRecord(
        session_id="s1", user_id="u1", name="x", app_port=3000, host_port=25001,
        icon="", open_in="newTab", created_at=1, os_app_id="blade-app-legacy",
        status="running", container_id="cid", container_name="legacy",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[service_key] = {
        "id": "svc-1", "name": service_key, "status": "running",
        "service_url": "http://managed.example/",
    }
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    items = await service.list_apps(user_id="u1")

    assert len(items) == 1
    assert items[0]["deployment_source"] == "blade_os"
    assert items[0]["deployment_present"] is True
    assert items[0]["url"] == "http://managed.example/"


@pytest.mark.asyncio
async def test_list_apps_persists_refreshed_state_for_later_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(
        service_key=service_key, owner_id="u1", session_id="s1", app_name="x",
        status="pending", enabled=True,
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[service_key] = {
        "id": "svc-1", "name": service_key, "status": "running",
        "service_url": "http://current.example/",
    }
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    assert (await service.list_apps(user_id="u1"))[0]["url"] == "http://current.example/"
    blade_os.list_deployments_ok = False
    fallback = await service.list_apps(user_id="u1")

    assert fallback[0]["url"] == "http://current.example/"
    assert fallback[0]["status"] == "running"


@pytest.mark.asyncio
async def test_list_apps_preserves_previous_url_while_deployment_is_pending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Codex review 指出的真实问题：轮询碰到 Blade OS 汇报 pending/空地址时，
    之前会显式传 None 立即清空上一次的可用地址——但 pending 只是"部署还在异步
    构建/启动中"，旧部署很可能还在正常服务，短链代理会在这段时间变成 502，
    明明用户能访问的应用被判成不可用。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(
        service_key=service_key, owner_id="u1", session_id="s1", app_name="x",
        deployment_id="svc-1", service_url="http://old.example/", status="running", enabled=True,
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[service_key] = {
        "id": "svc-1", "name": service_key, "status": "pending", "service_url": "",
    }
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    await service.list_apps(user_id="u1")

    stored = analytics.get_by_service_key(service_key, "u1")
    assert stored is not None
    assert stored.service_url == "http://old.example/"


@pytest.mark.asyncio
async def test_list_apps_clears_url_when_blade_os_confirms_no_address(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """跟上面那条相对：status 是已确认的终态（不在 _BLADE_OS_TRANSIENT_STATUSES
    里）、地址还是空时，说明 Blade OS 确认这次没有可用地址，必须真的清空，
    不能因为"怕误清 pending"就连这种已确认场景也一起保留旧地址。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(
        service_key=service_key, owner_id="u1", session_id="s1", app_name="x",
        deployment_id="svc-1", service_url="http://old.example/", status="running", enabled=True,
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[service_key] = {
        "id": "svc-1", "name": service_key, "status": "error", "service_url": "",
    }
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    await service.list_apps(user_id="u1")

    stored = analytics.get_by_service_key(service_key, "u1")
    assert stored is not None
    assert stored.service_url is None


@pytest.mark.asyncio
async def test_list_apps_preserves_confirmed_deletion_during_later_outage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(
        service_key=service_key, owner_id="u1", session_id="s1", app_name="x",
        deployment_id="svc-old", service_url="http://old.example/", status="running", enabled=True,
    )
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    deleted = await service.list_apps(user_id="u1")
    blade_os.list_deployments_ok = False
    fallback = await service.list_apps(user_id="u1")

    assert deleted[0]["deployment_present"] is False
    assert fallback[0]["deployment_present"] is False
    assert fallback[0]["status"] == "exited"


@pytest.mark.asyncio
async def test_list_apps_falls_back_to_stored_blade_os_state_when_refresh_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(
        service_key=service_key, owner_id="u1", session_id="s1", app_name="x",
        deployment_id="svc-stored", service_url="http://stored.example/", status="running", enabled=True,
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.list_deployments_ok = False
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    items = await service.list_apps(user_id="u1")

    assert len(items) == 1
    assert items[0]["url"] == "http://stored.example/"
    assert items[0]["status"] == "running"


@pytest.mark.asyncio
async def test_list_apps_keeps_deleted_blade_os_analytics_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(
        service_key=f"app/{generate_os_app_id('s1', 'x')}", owner_id="u1",
        session_id="s1", app_name="x", deployment_id="svc-hist", enabled=True,
    )
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    items = await service.list_apps(user_id="u1")
    assert len(items) == 1
    assert items[0]["deployment_present"] is False
    assert items[0]["status"] == "exited"
    assert items[0]["analytics_app_id"] is not None


@pytest.mark.asyncio
async def test_deploy_to_blade_os_keeps_public_route_without_public_api(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-1"
    analytics.ensure_app(
        service_key=service_key,
        owner_id="u1",
        service_url="http://stored.example/",
        status="running",
        enabled=True,
    )
    monkeypatch.delenv("BLADE_SERVICE_AGENT_URL", raising=False)
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://legacy-agent.example.com")
    monkeypatch.setattr(
        service_endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None
    # 路由记录（analytics 行、enabled）保持存活，这是这条用例本来要测的东西。
    # service_url 被本次算出来的地址覆盖：stored 那个 http://stored.example/
    # 解析不出端口，跟本次 host_port 对不上，属于"指向别的落点"，不能留着——
    # 没配公开端点已经不再意味着"算不出地址"（_service_url_for 退 loopback）。
    assert row.enabled is True
    assert row.service_url == f"http://127.0.0.1:{_DEFAULT_TEST_COMPOSE_PARAMS.host_port}/"
    items = await service.list_apps(user_id="u1")
    assert items[0]["analytics_app_id"] == str(row.app_id)


@pytest.mark.asyncio
async def test_deploy_to_blade_os_first_deploy_routes_without_public_endpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """没配公开端点时首次部署也要能通过域名访问（issue #2489 的回归）。

    之前 _service_url_for() 返回 None，meta.yaml 里就没有 service_url 这个 key，
    blade-os 落 NULL 再回写到 analytics 表就是 running 但地址为空，
    /app-proxy 反解不出端口，登录成功后 502。这里同时验证归档和 analytics 行
    两侧——只验一侧的话，另一侧会在下一次状态轮询把结果覆盖掉。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    monkeypatch.delenv("BLADE_SERVICE_AGENT_URL", raising=False)
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://legacy-agent.example.com")
    monkeypatch.setattr(
        service_endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="x",
        compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )

    expected = f"http://127.0.0.1:{_DEFAULT_TEST_COMPOSE_PARAMS.host_port}/"
    # 归档：blade-os 只从 meta.yaml 读 service_url，不从 compose 的端口映射反推，
    # 这个 key 缺了它就永久落 NULL。
    with zipfile.ZipFile(io.BytesIO(blade_os.uploaded[0][0])) as archive:
        uploaded_meta = yaml.safe_load(archive.read("app/deploy/meta.yaml"))
    assert uploaded_meta["service_url"] == expected
    # analytics 行：blade-os 还在异步构建、没回传地址，本地又是首次部署，
    # 不顶上的话整个构建窗口域名访问都是 502。
    row = analytics.get_by_service_key(result.name, "u1")
    assert row is not None
    assert row.service_url == expected
    assert _scheme_and_port_from_service_url(row.service_url) == (
        "http", _DEFAULT_TEST_COMPOSE_PARAMS.host_port,
    )


@pytest.mark.asyncio
async def test_deploy_to_blade_os_replaces_stored_url_when_host_port_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """换端口重新部署、blade-os 还没回传地址时，已登记的旧地址必须被覆盖。

    保留旧值的话代理会继续转发到上一次部署的端口——那个端口可能已经被回收，
    也可能已经重新分配给别的应用，用户会打开另一个人的服务。所以判据是
    "已登记地址的端口跟本次 host_port 是否一致"，不是"有没有已登记地址"。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-1"
    recycled_port = _DEFAULT_TEST_COMPOSE_PARAMS.host_port + 1
    analytics.ensure_app(
        service_key=service_key,
        owner_id="u1",
        service_url=f"http://192.168.130.55:{recycled_port}/",
        status="running",
        enabled=True,
    )
    monkeypatch.setenv("BLADE_SERVICE_AGENT_URL", "http://192.168.130.55:8020")
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://legacy-agent.example.com")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="x",
        compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )

    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None
    assert row.service_url == f"http://192.168.130.55:{_DEFAULT_TEST_COMPOSE_PARAMS.host_port}/"
    assert _scheme_and_port_from_service_url(row.service_url) == (
        "http", _DEFAULT_TEST_COMPOSE_PARAMS.host_port,
    )


@pytest.mark.asyncio
async def test_deploy_to_blade_os_keeps_stale_url_while_upload_still_pending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """上传响应还没回传 service_url（deployments 状态是 "pending"，Blade OS 还在
    异步构建/启动），而本地已登记的地址就指向本次这个 host_port——这种"还没来得及
    回传"不该动已有地址，等状态轮询确认结果之后再决定。判据是端口一致，不是
    "stored 有没有值"：换了端口的重新部署必须覆盖（见下一条用例）。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    deploy_dir = workspace / "deploy"
    deploy_dir.mkdir()
    (deploy_dir / "docker-compose.yaml").write_text(
        "services:\n  app:\n    build:\n      context: ..\n    ports:\n"
        "      - \"25577:3000\"\n",
        encoding="utf-8",
    )
    (deploy_dir / "meta.yaml").write_text("install_required: true\n", encoding="utf-8")
    (workspace / "Dockerfile").write_text("FROM test.internal/blade-sandbox:pytest\n", encoding="utf-8")
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-1"
    stored_same_port = f"http://192.168.130.55:{_DEFAULT_TEST_COMPOSE_PARAMS.host_port}/"
    analytics.ensure_app(
        service_key=service_key,
        owner_id="u1",
        service_url=stored_same_port,
        status="running",
        enabled=True,
    )
    monkeypatch.setenv("BLADE_SERVICE_AGENT_URL", "http://192.168.130.55:8020")
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://legacy-agent.example.com")
    monkeypatch.setattr(
        service_endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None
    assert row.service_url == stored_same_port


@pytest.mark.asyncio
async def test_deploy_to_blade_os_preserves_analytics_when_redeploy_upload_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-1"
    analytics.ensure_app(service_key=service_key, owner_id="u1", enabled=True)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.upload_ok = False
    _configure_public_agent_endpoint(tmp_path, monkeypatch)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="上传失败"):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None
    assert row.enabled is True


@pytest.mark.asyncio
async def test_deploy_to_blade_os_leaves_orphan_reservation_on_first_upload_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """跟上一个测试相反的场景：这次调用之前没有已存在的行（第一次发布），
    上传给 blade-os 失败时，ensure_app() 刚创建的这条记录不做任何清理——留着
    完全无害：它从没被写过 deployment_id（只有上传成功后的记账调用才会写），
    list_apps() 靠这个字段过滤掉这类"预留了 short_id、但从没真正部署成功"的
    记录，不会渲染成一个幽灵应用给用户看（见 list_apps_hides_never_deployed_
    reservation 那个测试）；同一个 service_key 下次重新发布还会直接复用这行。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-1"
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.upload_ok = False
    _configure_public_agent_endpoint(tmp_path, monkeypatch)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    assert analytics.get_by_service_key(service_key, "u1") is None
    with pytest.raises(PublishError, match="上传失败"):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None
    assert row.deployment_id is None


@pytest.mark.asyncio
async def test_list_apps_hides_never_deployed_reservation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """list_apps() 不能把"预留了 short_id、但从没被 blade-os 确认部署成功"的
    记录渲染成一个幽灵应用——判断依据是 deployment_id 是否为空，只有真正上传
    成功后的记账调用才会写它，预留调用从不写，这个信号本身没有竞态窗口。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(
        service_key="app/app-1", owner_id="u1", session_id="s1", app_name="x",
    )
    blade_os = _FakeBladeOsClient(configured=True)  # 空的 deployments，blade-os 也不认识它
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    items = await service.list_apps(user_id="u1")

    assert items == []


@pytest.mark.asyncio
async def test_list_apps_shows_stored_state_when_refresh_unavailable_even_without_deployment_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """跟上一个测试的关键区别：这次查不到 blade-os 的实时状态
    （list_deployments_ok=False）。这种情况下即便本地也没有 deployment_id，
    也不能当成孤儿隐藏掉——有可能上传其实成功了，只是本地记账那一步（写
    deployment_id）异常或进程重启没跑完，服务在 blade-os 那边是真实存在的；
    没查到"blade-os 确实不认识它"这个确认信号之前，只能退回本地缓存数据
    展示，不能猜（Codex review 指出的真问题）。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(
        service_key="app/app-1", owner_id="u1", session_id="s1", app_name="x",
        service_url="http://127.0.0.1:25100/", status="running",
    )
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.list_deployments_ok = False  # 查不到 blade-os 实时状态
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    items = await service.list_apps(user_id="u1")

    assert len(items) == 1
    assert items[0]["url"] == "http://127.0.0.1:25100/"
    assert items[0]["status"] == "running"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_skips_analytics_when_archive_has_no_utf8_html(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    (workspace / "index.html").write_bytes("中文".encode("gbk"))
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    _configure_public_agent_endpoint(tmp_path, monkeypatch)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    row = analytics.get_by_service_key("app/app-1", "u1")
    assert row is not None
    assert row.enabled is False
    items = await service.list_apps(user_id="u1")
    assert items[0]["analytics_app_id"] == str(row.app_id)


def test_update_deployment_state_keeps_ingestion_disabled_but_route_is_live(
    tmp_path: Path,
) -> None:
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = "app/app-1"
    analytics.ensure_app(service_key=service_key, owner_id="u1", enabled=False)

    updated = analytics.update_deployment_state(
        service_key=service_key,
        owner_id="u1",
        service_url="http://127.0.0.1:26054/",
        status="running",
    )

    row = analytics.get_by_service_key(service_key, "u1")
    assert updated is True
    assert row is not None
    assert row.enabled is False
    assert row.service_url == "http://127.0.0.1:26054/"
    assert analytics.get_app_by_short_id(str(row.short_id)) is not None


@pytest.mark.asyncio
async def test_deploy_to_blade_os_computes_verify_url_when_service_url_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """有的部署(比如复用已有服务重新上线)上传响应里可能直接带上 service_url——
    这时 verify_url 也得跟着算出来,不能只在后续的 status 查询里才补上,不然沙盒
    自己在 up 刚返回那一刻验证,拿到的还是用不了的 127.0.0.1(这次要修的问题,
    只是换了个触发时机,Codex review 里指出过)。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.upload_service_url = "http://127.0.0.1:26054/"
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", username="tester", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
    )

    assert result.service_url == "http://127.0.0.1:26054/"
    assert result.verify_url == "http://host.docker.internal:26054/"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_persist_failure_does_not_block_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    def _boom(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(app_publish_module, "_write_under_dir_no_symlink_race", _boom)

    result = await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert result.archive_path is None  # 落盘失败不影响部署本身
    assert len(blade_os.uploaded) == 1


@pytest.mark.asyncio
async def test_persist_deploy_archive_rejects_deploy_symlink_escape(tmp_path: Path) -> None:
    """Codex review 指出（P1，已核实为真实 bug，实测复现过）：参数化流程不再要求
    deploy/docker-compose.yaml/meta.yaml 预先存在，deploy 完全可能是项目代码自己建的
    一个指向宿主机其它可写目录的符号链接——mkdir(exist_ok=True) 对已存在的符号链接
    不报错，write_bytes 会原样跟过去，把归档副本写到 source_dir 之外，跨越
    租户/主机文件系统边界。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (workspace / "deploy").symlink_to(outside, target_is_directory=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service._persist_deploy_archive(workspace, "app/demo", b"archive bytes")

    assert result is None
    assert not any(outside.iterdir())


@pytest.mark.asyncio
async def test_persist_deploy_archive_rejects_target_file_symlink_escape(tmp_path: Path) -> None:
    """Codex review 第二轮指出（P1，已核实为真实 bug）：只在写之前 resolve() 校验一次
    仍是 TOCTOU——检查和真正落盘（mkdir + write_bytes）中间隔着两次独立的调度，
    项目代码可以在检查通过之后、真正打开文件之前，把归档目标文件本身换成指向
    source_dir 之外的符号链接。改用 dir_fd + O_NOFOLLOW 逐级打开后，即使目标
    文件名本身就是一个预先建好的、指向 workspace 之外的符号链接，也必须直接拒绝
    （ELOOP），不能跟着链接写到别处。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "deploy").mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    outside_file = outside / "planted.zip"
    outside_file.write_bytes(b"pre-existing")
    target_name = f"{_safe_app_key('app/demo')}.zip"
    (workspace / "deploy" / target_name).symlink_to(outside_file)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service._persist_deploy_archive(workspace, "app/demo", b"archive bytes")

    assert result is None
    assert outside_file.read_bytes() == b"pre-existing"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_requires_dockerfile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """手写 compose 的旧流程已经去掉，不再要求 deploy/docker-compose.yaml/
    meta.yaml 预先存在——但 Dockerfile 还是开发者/智能体自己写的，唯一支持
    的参数化流程照样要求它真的存在，不存在就在打包这一步早失败。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()  # 没有 deploy/ 子目录，自然也没有 deploy/Dockerfile
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="找不到 Dockerfile"):
        await service.deploy_to_blade_os(
            session_id="s1", user_id="u1", app_name="x",
            compose_params=_DEFAULT_TEST_COMPOSE_PARAMS,
        )


@pytest.mark.asyncio
async def test_deploy_to_blade_os_requires_configured_client(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=False),  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="未配置"):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


@pytest.mark.asyncio
async def test_get_deploy_online_summary_counts_running_deployments(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments = {
        "app/a": {"name": "app/a", "status": "running", "project_id": "6"},
        "app/b": {"name": "app/b", "status": "running", "project_id": "12"},
        "app/c": {"name": "app/c", "status": "error", "project_id": "6"},
        # 没打 project_id 的老部署(改动前上线的)——不出现在 online_project_ids 里，
        # 但仍计入总的 online/total 统计，不因为缺这个字段就被漏算。
        "app/d": {"name": "app/d", "status": "running"},
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    summary = await service.get_deploy_online_summary(username="tester")

    assert summary == {
        "configured": True,
        "online": 3,
        "total": 4,
        "online_project_ids": ["12", "6"],
    }
    assert blade_os.list_deployments_calls == ["tester"]


@pytest.mark.asyncio
async def test_get_deploy_online_summary_skips_when_blade_os_unconfigured(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=False),  # type: ignore[arg-type]
    )

    summary = await service.get_deploy_online_summary(username="tester")

    assert summary == {"configured": False, "online": 0, "total": 0, "online_project_ids": []}


@pytest.mark.asyncio
async def test_get_deploy_online_summary_returns_zero_when_blade_os_unreachable(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.list_deployments_ok = False
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    summary = await service.get_deploy_online_summary(username="tester")

    assert summary == {"configured": True, "online": 0, "total": 0, "online_project_ids": []}


@pytest.mark.asyncio
async def test_deploy_to_blade_os_resolves_project_id_from_agent_board_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    store = _FakeAgentBoardStore({"s1": 42})
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="我的应用", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert blade_os.upload_project_ids == ["42"]


@pytest.mark.asyncio
async def test_deploy_to_blade_os_rejects_other_users_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="owner")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="无权"):
        await service.deploy_to_blade_os(session_id="s1", user_id="intruder", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)


@pytest.mark.asyncio
async def test_get_blade_os_deploy_triggers_review_summary_on_new_version(tmp_path: Path) -> None:
    """版本号从没记录过 → 首次记录本身就算"变了",触发一次后台重算,评价
    文本正确传给 engine、总结结果正确回写 blade-os。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    engine = _FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1"))
    service = PublishService(
        engine=engine,
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = [
        {"id": "r1", "comment": "很好用"}, {"id": "r2", "comment": "响应有点慢"},
        {"id": "r3", "comment": None},  # 没写评论的评价——不该混进总结素材
    ]

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)  # 让 asyncio.create_task 起的后台任务跑一轮

    assert blade_os.list_market_reviews_calls == ["listing-1"]
    assert engine.review_summary_calls == [("s1", ["很好用", "响应有点慢"])]
    assert blade_os.review_summary_writes == [("listing-1", "总结：大家反馈不错。")]


@pytest.mark.asyncio
async def test_review_summary_task_holds_a_strong_reference_until_done(
    tmp_path: Path,
) -> None:
    """asyncio 只对正在跑的 task 持有弱引用——fire-and-forget 创建后如果
    调用方不留一个强引用，GC 完全可能在 task 挂起等 await(拉评价/调 LLM/
    PATCH 期间)时把它回收掉，任务半途消失、except 分支不会跑、
    release_market_version_claim 也不会被调用，认领会一直卡到 5 分钟
    过期——而部署流程通常看到 running 就不再轮询了，可能永远没有下一次
    触发去补上(Codex review 抓到的问题)。PublishService 必须自己保留
    一个强引用，任务真正跑完才释放。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    engine = _FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1"))
    service = PublishService(
        engine=engine,
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = [{"id": "r1", "comment": "还行"}]

    delay = asyncio.Event()
    engine.review_summary_delay = delay

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    # 任务还卡在 LLM 调用里没跑完,PublishService 必须还留着这个强引用。
    assert len(service._background_tasks) == 1

    delay.set()
    await asyncio.sleep(0)
    await asyncio.sleep(0)  # add_done_callback 是下一轮 loop tick 才调度执行,再让一次

    # 跑完之后 done callback 应该自己把它从集合里摘掉,不会无限增长。
    assert service._background_tasks == set()
    assert blade_os.review_summary_writes == [("listing-1", "总结：大家反馈不错。")]


@pytest.mark.asyncio
async def test_get_blade_os_deploy_does_not_retrigger_on_unchanged_version(tmp_path: Path) -> None:
    """版本号没变(重新部署同内容 / 反复轮询 status)→ 不重复触发。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    engine = _FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1"))
    service = PublishService(
        engine=engine,
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = [{"id": "r1", "comment": "还行"}]

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)
    await service.get_blade_os_deploy(session_id="s1", user_id="u1")  # 第二次轮询,版本没变
    await asyncio.sleep(0)

    assert len(blade_os.list_market_reviews_calls) == 1
    assert len(engine.review_summary_calls) == 1
    assert len(blade_os.review_summary_writes) == 1


@pytest.mark.asyncio
async def test_get_blade_os_deploy_skips_regen_when_no_listing(tmp_path: Path) -> None:
    """没发布市场(没有 listing_id)→ 不触发,不该给一个不存在的市场条目生成总结。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": None,
    }

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    assert blade_os.list_market_reviews_calls == []
    assert store.get_last_known_market_version(1, "listing-1") is None


@pytest.mark.asyncio
async def test_get_blade_os_deploy_skips_regen_when_no_reviews(tmp_path: Path) -> None:
    """评价数为 0 → 不调 LLM(没什么可总结的),但要显式清空远端总结
    (回写空字符串)——不能什么都不做就直接 complete,不然如果这个 listing
    之前有过评价、生成过总结,评价被删光之后旧总结会一直挂在市场页面上,
    描述的是已经不存在的评价。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    engine = _FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1"))
    service = PublishService(
        engine=engine,
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = []

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    assert blade_os.list_market_reviews_calls == ["listing-1"]
    assert engine.review_summary_calls == []
    assert blade_os.review_summary_writes == [("listing-1", "")]  # 显式清空,不是什么都不做
    assert store.get_last_known_market_version(1, "listing-1") == 1


@pytest.mark.asyncio
async def test_get_blade_os_deploy_retries_clearing_summary_after_write_failure(
    tmp_path: Path,
) -> None:
    """清空回写(评价数为 0 这个分支)失败时,跟"有总结"分支一样要 release
    而不是 complete——不能让这次失败被当成"已经处理过",不然旧总结会
    永久留在远端,下次轮询同一版本号也不会再重试。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = []
    blade_os.update_review_summary_ok = False

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    assert blade_os.review_summary_writes == [("listing-1", "")]  # 尝试过,但失败了
    assert store.get_last_known_market_version(1, "listing-1") is None  # 没有被误标记成"已处理"

    blade_os.update_review_summary_ok = True
    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    assert len(blade_os.review_summary_writes) == 2  # 失败的一次 + 重试成功的一次
    assert store.get_last_known_market_version(1, "listing-1") == 1


@pytest.mark.asyncio
async def test_get_blade_os_deploy_retries_review_summary_after_write_failure(
    tmp_path: Path,
) -> None:
    """回写 blade-os 失败 → 版本号压根没被写过(只有成功才写,失败路径提前
    return,不落库),下次轮询同一版本号自然会重新判定"没处理过"、再触发
    一次——不需要任何撤销/回滚逻辑(Codex review 抓到的问题:之前是先记
    版本号占位、再起后台任务,任何一步失败都要显式撤销,这套占位/撤销机制
    盖不住"进程在任务跑完前重启"和"两个版本先后触发时旧任务失败误删新
    任务占位"这两类场景)。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    engine = _FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1"))
    service = PublishService(
        engine=engine,
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = [{"id": "r1", "comment": "还行"}]
    blade_os.update_review_summary_ok = False

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    # fake client 记的是"尝试过一次回写",不代表写成功——这次失败了。
    assert blade_os.review_summary_writes == [("listing-1", "总结：大家反馈不错。")]
    assert store.get_last_known_market_version(1, "listing-1") is None  # 从没写过

    # 回写恢复正常后,同一个版本号(没有真的发新版本)也应该能重新触发一次。
    blade_os.update_review_summary_ok = True
    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    assert len(blade_os.review_summary_writes) == 2  # 失败的一次 + 重试成功的一次
    assert store.get_last_known_market_version(1, "listing-1") == 1


@pytest.mark.asyncio
async def test_get_blade_os_deploy_retries_review_summary_after_fetch_failure(
    tmp_path: Path,
) -> None:
    """拉评价列表失败,同样是提前 return、不写版本号,道理跟回写失败一致。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.list_market_reviews_ok = False

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    await asyncio.sleep(0)

    assert store.get_last_known_market_version(1, "listing-1") is None


@pytest.mark.asyncio
async def test_get_blade_os_deploy_older_task_does_not_overwrite_newer_result(
    tmp_path: Path,
) -> None:
    """version 1 的总结任务卡在 LLM 调用里没返回,期间 version 2 被触发、
    抢先跑完并回写;version 1 之后才恢复执行——它不该再用自己手里那份
    过期的总结覆盖 version 2 已经写好的结果,也不该把 marker 从 2 倒退回
    1(Codex review 抓到的问题:旧实现只在触发前做了一次 CAS,真正回写前
    没有二次校验,谁最后完成算谁的,跟版本号大小无关)。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    engine = _FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1"))
    service = PublishService(
        engine=engine,
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = [{"id": "r1", "comment": "还行"}]

    delay = asyncio.Event()
    engine.review_summary_delay = delay
    engine.review_summary_result = "v1 的旧总结"

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")  # 触发 version=1,卡在 LLM 调用里
    await asyncio.sleep(0)
    assert engine.review_summary_calls == [("s1", ["还行"])]  # 已经进去了,但还没返回
    assert blade_os.review_summary_writes == []  # 还没走到回写

    engine.review_summary_result = "v2 的新总结"
    blade_os.deployments[name]["version"] = 2
    await service.get_blade_os_deploy(session_id="s1", user_id="u1")  # 触发 version=2,正常跑完
    await asyncio.sleep(0)

    assert blade_os.review_summary_writes == [("listing-1", "v2 的新总结")]
    assert store.get_last_known_market_version(1, "listing-1") == 2

    delay.set()  # 放开 version=1,让它跑完剩下的逻辑
    await asyncio.sleep(0)

    # version=1 发现自己已经不再是当前认领者,放弃回写,marker 也没被倒退。
    assert blade_os.review_summary_writes == [("listing-1", "v2 的新总结")]
    assert store.get_last_known_market_version(1, "listing-1") == 2


@pytest.mark.asyncio
async def test_get_blade_os_deploy_lock_serializes_concurrent_writes(tmp_path: Path) -> None:
    """version 1 的 PATCH 请求已经发出、还没收到响应时 version 2 被触发——
    这段"请求已发出、响应还没回来"的窗口不受 PATCH 前那次快照式检查保护
    (检查发生在请求发出之前)。如果没有 per-project 锁,version 2 完全可能
    在这段窗口里抢先跑完检查 + PATCH + complete,version 1 的响应回来后
    就会把它覆盖掉。锁把"检查 → PATCH → complete"整段变成互斥的:
    version 2 必须等 version 1 的这次 PATCH 完全结束才能进入,进去后重新
    检查会发现自己已经不是当前认领者,直接放弃,不会发起会覆盖 version 2
    结果的 PATCH。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    store = _FakeAgentBoardStore({"s1": 1})
    engine = _FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1"))
    service = PublishService(
        engine=engine,
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,  # type: ignore[arg-type]
    )
    name = f"app/{generate_os_app_id('project-1')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "version": 1, "listing_id": "listing-1",
    }
    blade_os.market_reviews_data = [{"id": "r1", "comment": "还行"}]

    entered = asyncio.Event()
    write_delay = asyncio.Event()
    blade_os.update_review_summary_entered = entered
    blade_os.update_review_summary_delay = write_delay
    engine.review_summary_result = "v1 的旧总结"

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")  # 触发 version=1
    await asyncio.wait_for(entered.wait(), timeout=1)  # 精确等到它真的卡在 PATCH 请求里
    assert blade_os.review_summary_writes == []  # 请求还没收到响应,不算数

    engine.review_summary_result = "v2 的新总结"
    blade_os.deployments[name]["version"] = 2
    await service.get_blade_os_deploy(session_id="s1", user_id="u1")  # 触发 version=2
    for _ in range(10):
        await asyncio.sleep(0)
    # version=2 应该被卡在等锁那一步(version=1 还占着),没机会写任何东西——
    # 没有专门的"正在等锁"信号,靠这段窗口内它不可能再往前推进来验证。
    assert blade_os.review_summary_writes == []

    write_delay.set()  # 放开 version=1 的 PATCH 响应
    for _ in range(10):
        await asyncio.sleep(0)

    assert blade_os.review_summary_writes == [
        ("listing-1", "v1 的旧总结"),
        ("listing-1", "v2 的新总结"),
    ]
    assert store.get_last_known_market_version(1, "listing-1") == 2


@pytest.mark.asyncio
async def test_get_blade_os_deploy_roundtrip_and_not_found(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未部署"):
        await service.get_blade_os_deploy(session_id="s1", user_id="u1")

    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "service_url": "http://127.0.0.1:26054/", "name": name,
        "project_id": "1",
    }
    row = await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    assert row["status"] == "running"
    # service_url 是给宿主机浏览器用的，沙盒自己 curl 验证得用换算过的 verify_url，
    # 不然 127.0.0.1 在沙盒自己的网络命名空间里连不到宿主机（实测踩过：被误判成部署
    # 失败反复重新部署/重启，见 SKILL.md 的说明）。
    assert row["verify_url"] == "http://host.docker.internal:26054/"

    logs = await service.get_blade_os_deploy_logs(session_id="s1", user_id="u1")
    assert logs["id"] == "svc-1"


@pytest.mark.asyncio
async def test_get_blade_os_deploy_preserves_url_while_redeploy_is_pending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Codex review 指出的真实问题：域名模式下轮询部署状态碰到 Blade OS 汇报
    pending/空地址时，之前会把上一次部署（可能还在正常服务）的地址从库里清掉，
    用户在构建期间打开管理页会看到"没有地址"，即便旧版本其实还在跑。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("BLADE_PUBLISHED_APP_DOMAIN", "https://apps.example.com")
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    name = "app/app-1"
    analytics.ensure_app(
        service_key=name, owner_id="u1", service_url="http://old.example/",
        status="running", enabled=True,
    )
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "pending", "service_url": "", "name": name, "project_id": "1",
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.get_blade_os_deploy(session_id="s1", user_id="u1")

    refreshed = analytics.get_by_service_key(name, "u1")
    assert refreshed is not None
    assert refreshed.service_url == "http://old.example/"


@pytest.mark.parametrize(
    ("service_url", "expected"),
    [
        (None, None),
        ("http://127.0.0.1:26054/", "http://host.docker.internal:26054/"),
        ("http://localhost:8080/", "http://host.docker.internal:8080/"),
        ("https://example.com/", "https://example.com/"),
        ("http://127.0.0.1:26054/api/stats", "http://host.docker.internal:26054/api/stats"),
    ],
)
def test_sandbox_verify_url(service_url: str | None, expected: str | None) -> None:
    assert _sandbox_verify_url(service_url) == expected


@pytest.mark.asyncio
async def test_blade_os_deploy_action_dispatches_to_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "project_id": "1"}
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    for action in ("stop", "start", "retry", "delete"):
        result = await service.blade_os_deploy_action(
            session_id="s1", user_id="u1", action=action,
        )
        assert result["id"] == "svc-1"
    assert blade_os.deployment_actions == [
        ("svc-1", "stop"), ("svc-1", "start"), ("svc-1", "retry"), ("svc-1", "delete"),
    ]


@pytest.mark.asyncio
async def test_blade_os_delete_does_not_mask_lookup_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    name = "app/app-1"
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(service_key=name, owner_id="u1", enabled=True)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.find_by_project_state = "unreachable"
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(BladeOsUnreachableError):
        await service.blade_os_deploy_action(
            session_id="s1", user_id="u1", action="delete",
        )

    row = analytics.get_by_service_key(name, "u1")
    assert row is not None
    assert row.enabled is True


@pytest.mark.asyncio
async def test_blade_os_delete_retry_repairs_analytics_after_remote_removal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    name = "app/app-1"
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(service_key=name, owner_id="u1", enabled=True)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.blade_os_deploy_action(
        session_id="s1", user_id="u1", action="delete",
    )

    assert result == {"ok": True}
    row = analytics.get_by_service_key(name, "u1")
    assert row is not None
    assert row.enabled is False


@pytest.mark.asyncio
async def test_blade_os_delete_disables_analytics(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "project_id": "1"}
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(service_key=name, owner_id="u1", enabled=True)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.blade_os_deploy_action(
        session_id="s1", user_id="u1", action="delete",
    )

    assert result["ok"] is True
    row = analytics.get_by_service_key(name, "u1")
    assert row is not None
    assert row.enabled is False


@pytest.mark.asyncio
async def test_blade_os_deploy_action_forwards_username_for_stop_and_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """stop/delete 会触发 blade-os 的市场安装门禁(有其他用户装了就拦截),之前
    这里完全不传 username,blade-os 把"没带真人身份的 service token 调用"当成
    admin 级别直接放行——门禁对所有走软件工厂的停用/拆除形同虚设,跟直接用
    网页操作是两套标准(实测复现过)。这里验证 username 确实透传给了
    stop_deployment/delete_deployment;start/retry 不触发这道门禁,不需要。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "project_id": "1"}
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    for action in ("stop", "start", "retry", "delete"):
        await service.blade_os_deploy_action(
            session_id="s1", user_id="u1", action=action, username="tester",
        )
    assert blade_os.action_usernames == ["tester", "tester"]  # 只有 stop/delete 记录了 username


@pytest.mark.asyncio
async def test_change_blade_os_icon_dispatches_to_client(tmp_path: Path) -> None:
    """事后单独换图标——不需要重新走一遍 deploy_to_blade_os（up），跟
    blade_os_deploy_action 一样先按 (session_id, app_name) 查到 blade-os 的
    deployment id，再调对应方法。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "project_id": "1"}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.change_blade_os_icon(
        session_id="s1", user_id="u1",
        icon_name="radar", icon_background="crimson",
    )
    assert result["icon"]["name"] == "radar"
    assert result["icon"]["background"] == "crimson"
    assert blade_os.icon_changes == [("svc-1", "radar", "crimson")]

    blade_os.change_icon_ok = False
    with pytest.raises(PublishError):
        await service.change_blade_os_icon(
            session_id="s1", user_id="u1",
            icon_name="ship", icon_background="ocean",
        )


@pytest.mark.asyncio
async def test_search_icons_dispatches_to_client_and_returns_candidates(tmp_path: Path) -> None:
    """跟 change_blade_os_icon 不同,search_icons 跟具体部署会话无关——不需要
    session_id/_require_owned_session,是纯转发到 blade_os_client.search_icons。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.search_icons(category="办公效率")
    assert result["results"][0]["name"] == "calendar"
    assert blade_os.icon_searches == ["办公效率"]


@pytest.mark.asyncio
async def test_search_icons_raises_when_not_configured(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=False)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )
    with pytest.raises(PublishError):
        await service.search_icons()


@pytest.mark.asyncio
async def test_search_icons_raises_when_client_returns_error(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.search_icons_ok = False
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )
    with pytest.raises(PublishError):
        await service.search_icons()


@pytest.mark.asyncio
async def test_change_blade_os_icon_rejects_other_users_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )
    with pytest.raises(PublishError):
        await service.change_blade_os_icon(
            session_id="s1", user_id="intruder",
            icon_name="radar", icon_background="crimson",
        )
    assert blade_os.icon_changes == []


# ---------------------------------------------------------------------------
# 应用市场(market)——软件工厂对话式发布(spec 260723 v4)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_market_categories_dispatches_to_client(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.market_categories_data = {"categories": ["军事/国防"]}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.get_market_categories()

    assert result == {"categories": ["军事/国防"]}


@pytest.mark.asyncio
async def test_get_market_categories_raises_on_failure(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.market_categories_ok = False
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="获取市场分类失败"):
        await service.get_market_categories()


@pytest.mark.asyncio
async def test_publish_to_market_dispatches_using_deployed_service_id(tmp_path: Path) -> None:
    """跟 change_blade_os_icon 一样先按 (session_id, app_name) 查到 blade-os 的
    服务记录,拿它的 id 当 publish_to_market 的 service_id——不是拿 app_name 本身。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "project_id": "1"}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.publish_to_market(
        session_id="s1", user_id="u1",
        summary="卡片介绍", description="详细介绍", category="业务系统",
        tags=["办公"], username="tester",
    )

    assert result["id"] == "listing-svc-1"
    assert blade_os.market_publishes == [{
        "service_id": "svc-1", "summary": "卡片介绍", "description": "详细介绍",
        "category": "业务系统", "tags": ["办公"], "name": None, "username": "tester",
    }]


@pytest.mark.asyncio
async def test_publish_to_market_ignores_caller_name_uses_service_title(tmp_path: Path) -> None:
    """市场条目展示名恒等于服务本身的 title,不采信调用方传的 name——服务
    管理页面和应用市场页面看到的必须是同一个名字,不然应用一多根本对不上
    是同一个东西(实测踩过:市场条目被单独改了个名字,服务管理页面还是旧
    名字,两边看着像是两个不相关的应用)。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "title": "服务的真实标题",
        "project_id": "1",
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    await service.publish_to_market(
        session_id="s1", user_id="u1",
        summary="卡片介绍", description="详细介绍", category="业务系统",
        name="调用方随口起的另一个名字",  # 应该被忽略
    )

    assert blade_os.market_publishes[0]["name"] == "服务的真实标题"


@pytest.mark.asyncio
async def test_publish_to_market_requires_existing_deployment(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未部署"):
        await service.publish_to_market(
            session_id="s1", user_id="u1",
            summary="s", description="d", category="业务系统",
        )


@pytest.mark.asyncio
async def test_publish_to_market_rejects_other_users_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="无权"):
        await service.publish_to_market(
            session_id="s1", user_id="intruder",
            summary="s", description="d", category="业务系统",
        )
    assert blade_os.market_publishes == []


@pytest.mark.asyncio
async def test_publish_to_market_raises_on_failure(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "project_id": "1"}
    blade_os.market_publish_ok = False
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="发布到应用市场失败"):
        await service.publish_to_market(
            session_id="s1", user_id="u1",
            summary="s", description="d", category="业务系统",
        )


@pytest.mark.asyncio
async def test_get_market_status_projects_fields_from_deploy_record(tmp_path: Path) -> None:
    """market 关联字段(listing_id/market_status 等)本来就在 find_deployment 返回
    的服务记录里——直接投影,不需要额外调一个市场专属状态接口。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1",
        "listing_id": "listing-1", "market_status": "published",
        "market_installs": 3, "market_removed_reason": None,
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.get_market_status(session_id="s1", user_id="u1")

    assert result == {
        "listing_id": "listing-1", "market_status": "published",
        "market_installs": 3, "market_removed_reason": None,
    }


@pytest.mark.asyncio
async def test_unpublish_from_market_dispatches_using_listing_id(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1", "listing_id": "listing-1",
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.unpublish_from_market(
        session_id="s1", user_id="u1", username="tester", reason="不再维护",
    )

    assert result["status"] == "unpublished"
    assert blade_os.market_unpublishes == [("listing-1", "tester", "不再维护")]


@pytest.mark.asyncio
async def test_unpublish_from_market_requires_prior_publish(tmp_path: Path) -> None:
    """服务记录存在(已经上线),但 listing_id 是空——从没发布过市场,没有可下架的条目。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1", "listing_id": None,
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未发布到应用市场"):
        await service.unpublish_from_market(session_id="s1", user_id="u1")
    assert blade_os.market_unpublishes == []


@pytest.mark.asyncio
async def test_unpublish_from_market_rejects_other_users_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "listing_id": "listing-1"}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="无权"):
        await service.unpublish_from_market(session_id="s1", user_id="intruder")
    assert blade_os.market_unpublishes == []


@pytest.mark.asyncio
async def test_upload_market_screenshot_dispatches_using_listing_id(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1", "listing_id": "listing-1",
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    result = await service.upload_market_screenshot(
        session_id="s1", user_id="u1",
        image=b"fake-png-bytes", filename="shot.png", mime="image/png", username="tester",
    )

    assert result["seq"] == 1
    assert blade_os.market_screenshots == [
        ("listing-1", b"fake-png-bytes", "shot.png", "image/png", "tester"),
    ]


@pytest.mark.asyncio
async def test_upload_market_screenshot_requires_prior_publish(tmp_path: Path) -> None:
    """服务记录存在(已经上线),但 listing_id 是空——从没发布过市场,没有条目
    可挂截图。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1", "listing_id": None,
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未发布到应用市场"):
        await service.upload_market_screenshot(
            session_id="s1", user_id="u1",
            image=b"fake-png-bytes", filename="shot.png", mime="image/png",
        )
    assert blade_os.market_screenshots == []


@pytest.mark.asyncio
async def test_upload_market_screenshot_rejects_other_users_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "listing_id": "listing-1"}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="无权"):
        await service.upload_market_screenshot(
            session_id="s1", user_id="intruder",
            image=b"fake-png-bytes", filename="shot.png", mime="image/png",
        )
    assert blade_os.market_screenshots == []


@pytest.mark.asyncio
async def test_market_screenshot_route_rejects_over_5mb_before_service() -> None:
    """路由只读取 5MB 加一个字节；超出时不能把文件转发到 Blade OS。"""
    class _RouteService:
        def __init__(self) -> None:
            self.calls = 0

        async def upload_market_screenshot(self, **kwargs):
            del kwargs
            self.calls += 1
            return {"seq": 1}

    service = _RouteService()
    file = UploadFile(
        file=io.BytesIO(b"x" * (5 * 1024 * 1024 + 1)),
        filename="too-large.png",
        headers=Headers({"content-type": "image/png"}),
    )

    with pytest.raises(HTTPException) as exc_info:
        await upload_market_screenshot(
            session_id="s1",
            file=file,
            auth=SimpleNamespace(user_id="u1", username="tester"),
            service=service,  # type: ignore[arg-type]
        )

    assert exc_info.value.status_code == 413
    assert service.calls == 0


@pytest.mark.asyncio
async def test_upload_market_screenshot_raises_on_failure(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = "app/app-1"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name, "project_id": "1", "listing_id": "listing-1",
    }
    blade_os.market_screenshot_ok = False
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="上传截图失败"):
        await service.upload_market_screenshot(
            session_id="s1", user_id="u1",
            image=b"fake-png-bytes", filename="shot.png", mime="image/png",
        )


@pytest.mark.asyncio
async def test_blade_os_client_upload_and_lifecycle_http(caplog: pytest.LogCaptureFixture) -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == "/api/v1/services/managed/upload":
            return httpx.Response(202, json={"id": "svc-1", "status": "pending"})
        if request.url.path == "/api/v1/services/managed" and request.method == "GET":
            return httpx.Response(200, json=[{"id": "svc-1", "name": "app/x", "status": "running"}])
        if request.url.path == "/api/v1/services/managed/svc-1/logs":
            return httpx.Response(200, json={"id": "svc-1", "containers": []})
        if request.url.path == "/api/v1/services/managed/svc-1/stop":
            return httpx.Response(202, json={"id": "svc-1", "status": "stopped"})
        if request.url.path == "/api/v1/services/managed/svc-1" and request.method == "DELETE":
            return httpx.Response(202, json={"id": "svc-1", "status": "removed"})
        if request.url.path == "/api/v1/services/managed/svc-1/icon" and request.method == "PATCH":
            return httpx.Response(
                200,
                json={"icon": {"type": "tabler", "name": "radar", "background": "crimson", "variant": 0}},
            )
        raise AssertionError(f"unexpected request: {request.method} {request.url}")

    client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="tok",
        transport=httpx.MockTransport(handler),
    )

    upload = await client.upload_deployment(archive=b"zip-bytes", name="app/x", title="X")
    assert upload.ok and upload.data["id"] == "svc-1"
    upload_req = requests[0]
    assert upload_req.method == "POST"
    assert upload_req.headers["authorization"] == "Bearer tok"
    assert b"zip-bytes" in upload_req.content  # multipart body 里带上了归档字节

    found = await client.find_deployment("app/x")
    assert found.ok and found.data["status"] == "running"

    missing = await client.find_deployment("app/not-there")
    assert missing.ok is False and missing.state == "not_found"

    logs = await client.get_deployment_logs("svc-1")
    assert logs.ok and logs.data["id"] == "svc-1"

    stopped = await client.stop_deployment("svc-1", username="tester")
    assert stopped.ok and stopped.data["status"] == "stopped"
    stop_req = next(r for r in requests if r.url.path == "/api/v1/services/managed/svc-1/stop")
    assert stop_req.url.params["username"] == "tester"

    deleted = await client.delete_deployment("svc-1", username="tester")
    assert deleted.ok and deleted.data["status"] == "removed"
    delete_req = next(
        r for r in requests
        if r.url.path == "/api/v1/services/managed/svc-1" and r.method == "DELETE"
    )
    assert delete_req.url.params["username"] == "tester"

    changed = await client.change_icon("svc-1", icon_name="radar", icon_background="crimson")
    assert changed.ok and changed.data["icon"]["name"] == "radar"
    icon_req = next(r for r in requests if r.url.path == "/api/v1/services/managed/svc-1/icon")
    assert icon_req.method == "PATCH"
    sent = json.loads(icon_req.content)
    assert sent == {
        "icon": {"type": "tabler", "name": "radar", "background": "crimson", "variant": 0}
    }


@pytest.mark.asyncio
async def test_blade_os_client_market_publish_lifecycle_http() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == "/api/v1/market/categories":
            return httpx.Response(200, json={"categories": ["业务系统"]})
        if request.url.path == "/api/v1/market/listings" and request.method == "POST":
            return httpx.Response(201, json={"id": "listing-1", "status": "published", "owner": "tester"})
        if request.url.path == "/api/v1/market/listings/listing-1/unpublish":
            return httpx.Response(200, json={"id": "listing-1", "status": "unpublished"})
        if request.url.path == "/api/v1/market/listings/listing-1/screenshots":
            return httpx.Response(201, json={"id": "shot-1", "seq": 1})
        raise AssertionError(f"unexpected request: {request.method} {request.url}")

    client = BladeOsClient(
        base_url="http://blade-os.test",
        service_token="tok",
        transport=httpx.MockTransport(handler),
    )

    categories = await client.get_market_categories()
    assert categories.ok and categories.data["categories"] == ["业务系统"]

    published = await client.publish_to_market(
        service_id="svc-1", summary="卡片介绍", description="详细介绍",
        category="业务系统", tags=["办公"], username="tester",
    )
    assert published.ok and published.data["id"] == "listing-1"
    publish_req = next(r for r in requests if r.url.path == "/api/v1/market/listings")
    assert publish_req.method == "POST"
    assert publish_req.headers["authorization"] == "Bearer tok"
    sent = json.loads(publish_req.content)
    assert sent == {
        "service_id": "svc-1", "summary": "卡片介绍", "description": "详细介绍",
        "category": "业务系统", "tags": ["办公"], "username": "tester",
    }

    unpublished = await client.unpublish_from_market("listing-1", username="tester", reason="不再维护")
    assert unpublished.ok and unpublished.data["status"] == "unpublished"
    unpublish_req = next(r for r in requests if r.url.path == "/api/v1/market/listings/listing-1/unpublish")
    assert json.loads(unpublish_req.content) == {"username": "tester", "reason": "不再维护"}

    screenshot = await client.upload_market_screenshot(
        "listing-1", image=b"fake-png-bytes", filename="shot.png", mime="image/png", username="tester",
    )
    assert screenshot.ok and screenshot.data["seq"] == 1
    screenshot_req = next(r for r in requests if r.url.path == "/api/v1/market/listings/listing-1/screenshots")
    assert screenshot_req.method == "POST"
    assert b"fake-png-bytes" in screenshot_req.content  # multipart body 里带上了图片字节
    assert b"tester" in screenshot_req.content  # 表单字段里带上了 username


# ---------------------------------------------------------------------------
# 上线判定改为 project_id——核心回归用例
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_deploy_to_blade_os_reuses_existing_row_after_session_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """返工/新开会话继续同一个项目时 session_id 会变,但 project_id 不变——
    重新部署必须落到 blade-os 已有的那一行,不能因为算出来的 name 不一样就
    创建第二份(这是生产环境 project 376 被重复部署 3 次的直接根因)。"""
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    project_store = _FakeAgentBoardStore({"s1": 1, "s2": 1})
    blade_os = _FakeBladeOsClient(configured=True)

    workspace1 = tmp_path / "workspace1"
    workspace1.mkdir()
    _write_deploy_dir(workspace1)
    service1 = PublishService(
        engine=_FakeEngine(tmp_path, workspace1, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=project_store,  # type: ignore[arg-type]
    )
    first = await service1.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    assert len(blade_os.uploaded) == 1

    workspace2 = tmp_path / "workspace2"
    workspace2.mkdir()
    _write_deploy_dir(workspace2)
    service2 = PublishService(
        engine=_FakeEngine(tmp_path, workspace2, _Session(id="s2", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=project_store,  # type: ignore[arg-type]
    )
    second = await service2.deploy_to_blade_os(session_id="s2", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert second.name == first.name  # 落到 blade-os 同一个 name,没有产生新的一行
    assert len(blade_os.uploaded) == 2  # 上传了两次(内容更新),但都是同一个 name
    assert len(blade_os.deployments) == 1  # 只有一行部署记录,不是两行


@pytest.mark.asyncio
async def test_deploy_to_blade_os_reuses_legacy_named_row_found_by_project_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """存量数据:回填脚本/自愈逻辑已经给一行旧命名(按老版 session_id/app_name
    拼出来,不是这次改动后按 project_id 算出的确定性 name)的记录补上了
    project_id,按 project_id 能查到这一行。重新部署必须复用这一行**现有的
    name** 上传,不能改用新算出来的 name——blade-os 自己的幂等只认
    (kind, name),name 一变就等于凭空创建了第二行,复现的正是这次要修的
    生产 bug 本身(Codex review 在 #1729 抓到的真问题)。"""
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    project_store = _FakeAgentBoardStore({"s1": 1})
    blade_os = _FakeBladeOsClient(configured=True)
    legacy_name = "app/legacy-session-based-name"
    blade_os.deployments[legacy_name] = {
        "id": "svc-legacy",
        "status": "running",
        "name": legacy_name,
        "project_id": "1",
    }

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=project_store,  # type: ignore[arg-type]
    )
    result = await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert result.name == legacy_name  # 复用旧行的 name,不是新算出来的确定性 name
    assert blade_os.uploaded[-1][1] == legacy_name  # 上传调用本身也是用旧 name
    assert len(blade_os.deployments) == 1  # 没有凭空多出一行


@pytest.mark.asyncio
async def test_deploy_to_blade_os_ignores_app_name_for_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """一个软件工厂项目在产品设计上只对应一个应用(新应用必须开新会话/新
    项目)——app_name 是 agent 部署那一刻现场起的展示性字符串，换会话/换措辞
    都可能不一致，不参与身份判定。同一个 project_id 不管这次调用传的 app_name
    是什么，都必须落到同一行，不能因为 agent 这次和上次叫法不一样就被判定成
    两个不同的应用（这正是之前"project 376 被重复部署 3 次"那类问题的另一种
    触发方式：不是 session_id 变了，是 app_name 这个模型选的词变了）。"""
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    project_store = _FakeAgentBoardStore({"s1": 1})
    blade_os = _FakeBladeOsClient(configured=True)

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=project_store,  # type: ignore[arg-type]
    )

    first = await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="inspection-ticket", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)
    second = await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="巡检工单管理", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert first.name == second.name  # 同一个项目,不管这次叫什么名字都是同一行
    assert len(blade_os.deployments) == 1  # 没有因为改了叫法就多建一行

    # get_blade_os_deploy 不接受 app_name 这个参数(Codex review #1729 指出的
    # 真问题：deploy.sh 的 up 已经不再需要 --app-name,后续 status/logs/stop/down
    # 这些命令却还卡着必须传——直接把这个参数从接口上砍掉,不留一个没人用还
    # 得传的死参数,查询只看 project_id)。
    row = await service.get_blade_os_deploy(session_id="s1", user_id="u1")
    assert row["id"] == first.id


@pytest.mark.asyncio
async def test_get_blade_os_deploy_picks_running_row_among_duplicates(tmp_path: Path) -> None:
    """project_id 查到历史遗留的多行(生产环境真实出现过的重复部署)时,确定性
    地挑 running 里 updated_at 最新的一行,不是随便挑第一个或最后一个。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.deployments["app/old-1"] = {
        "id": "svc-old", "status": "error", "name": "app/old-1", "project_id": "1",
        "updated_at": "2026-08-01T00:00:00",
    }
    blade_os.deployments["app/old-2"] = {
        "id": "svc-stale-running", "status": "running", "name": "app/old-2", "project_id": "1",
        "updated_at": "2026-08-05T00:00:00",
    }
    blade_os.deployments["app/new"] = {
        "id": "svc-fresh", "status": "running", "name": "app/new", "project_id": "1",
        "updated_at": "2026-08-10T00:00:00",
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    row = await service.get_blade_os_deploy(session_id="s1", user_id="u1")

    assert row["id"] == "svc-fresh"


@pytest.mark.asyncio
async def test_deploy_to_blade_os_fails_fast_when_project_lookup_unreachable(tmp_path: Path) -> None:
    """按 project_id 查询本身失败(网络/blade-os 出问题)时必须直接中止,不能
    静默当成"没有部署过"去创建——那样会在一次网络抖动里凭空多出一份重复
    部署,复现的正是这次要修的生产 bug。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.find_by_project_state = "unreachable"
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    with pytest.raises(BladeOsUnreachableError):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert blade_os.uploaded == []  # 没有创建任何记录


@pytest.mark.asyncio
async def test_get_blade_os_deploy_raises_typed_errors_for_unreachable_and_server_error(
    tmp_path: Path,
) -> None:
    """查询请求本身失败要抛出能区分的具体异常类型,而不是统一变成"应用尚未
    部署到 Blade OS"——这三种情况对 agent 来说该采取的下一步完全不同。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_DEFAULT_PROJECT_STORE,  # type: ignore[arg-type]
    )

    blade_os.find_by_project_state = "unreachable"
    with pytest.raises(BladeOsUnreachableError):
        await service.get_blade_os_deploy(session_id="s1", user_id="u1")

    blade_os.find_by_project_state = "server_error"
    with pytest.raises(BladeOsUpstreamError):
        await service.get_blade_os_deploy(session_id="s1", user_id="u1")

    blade_os.find_by_project_state = None  # 恢复正常查询——这次是真的没有部署过
    with pytest.raises(BladeOsDeployNotFoundError):
        await service.get_blade_os_deploy(session_id="s1", user_id="u1")


@pytest.mark.asyncio
async def test_deploy_to_blade_os_requires_project_and_makes_no_blade_os_call(tmp_path: Path) -> None:
    """会话没有关联任何软件工厂项目时直接拒绝,不静默退回按 session_id 部署——
    两条路径能并存就会在某个时序下打架(老版 blade deploy 与 deploy.sh 并存时
    踩过的同一类问题),这次直接消灭掉那条路径,不产生任何 blade-os 请求。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=_FakeAgentBoardStore(),  # type: ignore[arg-type]  # 空映射:s1 没有项目
    )

    with pytest.raises(PublishProjectRequiredError):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x", compose_params=_DEFAULT_TEST_COMPOSE_PARAMS)

    assert blade_os.uploaded == []


@pytest.mark.asyncio
async def test_get_blade_os_deploy_requires_project_without_agent_board_store(tmp_path: Path) -> None:
    """PublishService 完全没注入 agent_board_store(未接线场景)时同样按"没有
    项目"处理,不悄悄退化成按 session_id 查询。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishProjectRequiredError):
        await service.get_blade_os_deploy(session_id="s1", user_id="u1")
