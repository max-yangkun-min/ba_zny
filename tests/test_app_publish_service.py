from __future__ import annotations

import io
import json
import os
import zipfile
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
import yaml
from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers

from blade_agent.host.deploy import DeployRecord
from blade_agent.server import deps as deps_module
from blade_agent.server.app_analytics_store import AnalyticsStore
from blade_agent.server.routes.market_publish import upload_market_screenshot
from blade_agent.services.app_publish import (
    AppManifest,
    PublishError,
    PublishService,
    _build_blade_os_archive,
    _MAX_ARCHIVE_DEPTH,
    _safe_app_key,
    _sandbox_verify_url,
    generate_os_app_id,
    load_manifest,
    load_manifest_with_source,
    snapshot_workspace,
)
from blade_agent.services.blade_os_client import BladeOsClient, BladeOsResult


@dataclass(frozen=True, slots=True)
class _Session:
    id: str
    user_id: str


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

    def get_session(self, session_id: str):
        if self._session is None or self._session.id != session_id:
            return None
        return self._session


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


class _FakeAgentBoardStore:
    """只实现 PublishService._resolve_project_id 用到的这一个方法。"""

    def __init__(self, *, session_to_project: dict[str, int] | None = None) -> None:
        self.session_to_project = session_to_project or {}

    def get_by_session(self, session_id: str):
        project_id = self.session_to_project.get(session_id)
        return SimpleNamespace(id=project_id) if project_id is not None else None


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
        self.deployment_actions: list[tuple[str, str]] = []  # (id, action)
        self.action_usernames: list[str | None] = []  # stop/delete 各自收到的 username,跟 deployment_actions 顺序对齐
        self.icon_changes: list[tuple[str, str, str]] = []  # (id, icon_name, icon_background)
        self.change_icon_ok = True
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
    (workspace / "Dockerfile").write_text("FROM node:20-slim\n", encoding="utf-8")
    (workspace / "index.html").write_text("<html><body>app</body></html>", encoding="utf-8")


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

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")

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

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")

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

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")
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
        _build_blade_os_archive(workspace, managed_service_name="app/demo")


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
        _build_blade_os_archive(workspace, managed_service_name="app/demo")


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
        _build_blade_os_archive(workspace, managed_service_name="app/demo")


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

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")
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

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")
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
        _build_blade_os_archive(workspace, managed_service_name="app/demo")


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
        _build_blade_os_archive(workspace, managed_service_name="app/demo")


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
        _build_blade_os_archive(workspace, managed_service_name="app/demo")


def test_build_blade_os_archive_excludes_persisted_deploy_zip(tmp_path: Path) -> None:
    """Codex review 指出（P2，已核实为真实 bug）：_persist_deploy_archive() 会把每次
    打包的归档落一份在 source_dir/deploy/ 下面给用户看/下载，同一个项目重新部署
    （最常见的用法：改代码后重新 up 一次）时，_build_blade_os_archive() 打包扫描的
    还是同一个 source_dir，上一次落盘的那份 zip 这时候已经在树里了，不排除的话会
    被打进这次的归档——而且是自己嵌自己，每 redeploy 一次都在累积，归档体积不停
    膨胀（实测验证过：连续几次部署同一个项目，归档从"不含 zip"变成"含 1 层嵌套"
    再到"含 2 层嵌套"，体积持续增长）。"""
    workspace = tmp_path / "workspace"
    _write_deploy_dir(workspace)
    (workspace / "deploy" / "demo.zip").write_bytes(b"stale zip from a previous deploy")

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")

    with zipfile.ZipFile(io.BytesIO(archive)) as zf:
        assert not any(name.endswith("demo.zip") for name in zf.namelist())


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

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")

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

    archive = _build_blade_os_archive(workspace, managed_service_name="app/demo")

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
    )

    result = await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", username="tester",
    )

    expected_name = f"app/{generate_os_app_id('s1', '我的应用')}"
    assert result.name == expected_name
    assert result.id == f"svc-{expected_name}"
    # 刚上传时 blade-os 还在异步构建,service_url 本来就是 None,verify_url 也该是 None
    # (不能凭空编一个)。
    assert result.verify_url is None
    assert len(blade_os.uploaded) == 1
    archive, name, title, username = blade_os.uploaded[0]
    assert name == expected_name
    assert title == "我的应用"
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
    # 项目本身被删除时这份文件自然一起消失，不需要额外清理。
    expected_rel = f"deploy/{_safe_app_key('我的应用')}.zip"
    assert result.archive_path == expected_rel
    persisted = workspace / expected_rel
    assert persisted.is_file()
    assert persisted.read_bytes() == archive


@pytest.mark.asyncio
async def test_deploy_to_blade_os_injects_stable_analytics_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://blade.example.com")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", username="tester",
    )
    first = analytics.get_by_service_key(
        f"app/{generate_os_app_id('s1', '我的应用')}", "u1",
    )
    assert first is not None
    with zipfile.ZipFile(io.BytesIO(blade_os.uploaded[0][0])) as archive:
        html = archive.read("app/index.html").decode()
    assert str(first.app_id) in html
    assert "https://blade.example.com/api/app-runtime/v1/events" in html

    await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", title="新展示名称", username="tester",
    )
    second = analytics.get_by_service_key(
        f"app/{generate_os_app_id('s1', '我的应用')}", "u1",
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
async def test_list_apps_preserves_confirmed_deletion_during_later_outage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(
        service_key=service_key, owner_id="u1", session_id="s1", app_name="x",
        service_url="http://old.example/", status="running", enabled=True,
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
        service_url="http://stored.example/", status="running", enabled=True,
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
        session_id="s1", app_name="x", enabled=True,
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
async def test_deploy_to_blade_os_disables_existing_analytics_without_public_api(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(service_key=service_key, owner_id="u1", enabled=True)
    monkeypatch.delenv("BLADE_PUBLIC_API_URL", raising=False)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x")

    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None
    assert row.enabled is False
    items = await service.list_apps(user_id="u1")
    assert items[0]["analytics_app_id"] == str(row.app_id)


@pytest.mark.asyncio
async def test_deploy_to_blade_os_preserves_analytics_when_redeploy_upload_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    service_key = f"app/{generate_os_app_id('s1', 'x')}"
    analytics.ensure_app(service_key=service_key, owner_id="u1", enabled=True)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.upload_ok = False
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://blade.example.com")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="上传失败"):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x")

    row = analytics.get_by_service_key(service_key, "u1")
    assert row is not None
    assert row.enabled is True


@pytest.mark.asyncio
async def test_deploy_to_blade_os_skips_analytics_when_archive_has_no_utf8_html(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    (workspace / "index.html").write_bytes("中文".encode("gbk"))
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://blade.example.com")
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x")

    row = analytics.get_by_service_key(f"app/{generate_os_app_id('s1', 'x')}", "u1")
    assert row is not None
    assert row.enabled is False
    items = await service.list_apps(user_id="u1")
    assert items[0]["analytics_app_id"] == str(row.app_id)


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
    )

    result = await service.deploy_to_blade_os(
        session_id="s1", user_id="u1", app_name="我的应用", username="tester",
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
    )

    def _boom(self, *args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(Path, "write_bytes", _boom)

    result = await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x")

    assert result.archive_path is None  # 落盘失败不影响部署本身
    assert len(blade_os.uploaded) == 1


@pytest.mark.asyncio
async def test_deploy_to_blade_os_requires_deploy_dir(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()  # 没有 deploy/ 子目录
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="deploy/docker-compose.yaml"):
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x")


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
        await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="x")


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
    store = _FakeAgentBoardStore(session_to_project={"s1": 42})
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
        agent_board_store=store,
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="我的应用")

    assert blade_os.upload_project_ids == ["42"]


@pytest.mark.asyncio
async def test_deploy_to_blade_os_omits_project_id_without_agent_board_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """没接 agent_board_store（比如老测试/老配置）时不该因为拿不到 project_id
    就报错——部署本身照常成功，只是拿不到"按项目分组在线状态"这个能力。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _write_deploy_dir(workspace)
    blade_os = _FakeBladeOsClient(configured=True)
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    await service.deploy_to_blade_os(session_id="s1", user_id="u1", app_name="我的应用")

    assert blade_os.upload_project_ids == [None]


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
        await service.deploy_to_blade_os(session_id="s1", user_id="intruder", app_name="x")


@pytest.mark.asyncio
async def test_get_blade_os_deploy_roundtrip_and_not_found(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未部署"):
        await service.get_blade_os_deploy(session_id="s1", user_id="u1", app_name="x")

    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "service_url": "http://127.0.0.1:26054/", "name": name,
    }
    row = await service.get_blade_os_deploy(session_id="s1", user_id="u1", app_name="x")
    assert row["status"] == "running"
    # service_url 是给宿主机浏览器用的，沙盒自己 curl 验证得用换算过的 verify_url，
    # 不然 127.0.0.1 在沙盒自己的网络命名空间里连不到宿主机（实测踩过：被误判成部署
    # 失败反复重新部署/重启，见 SKILL.md 的说明）。
    assert row["verify_url"] == "http://host.docker.internal:26054/"

    logs = await service.get_blade_os_deploy_logs(session_id="s1", user_id="u1", app_name="x")
    assert logs["id"] == "svc-1"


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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name}
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    for action in ("stop", "start", "retry", "delete"):
        result = await service.blade_os_deploy_action(
            session_id="s1", user_id="u1", app_name="x", action=action,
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(service_key=name, owner_id="u1", enabled=True)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    blade_os = _FakeBladeOsClient(configured=True)
    blade_os.find_deployment_state = "unreachable"
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="查询 Blade OS 部署失败"):
        await service.blade_os_deploy_action(
            session_id="s1", user_id="u1", app_name="x", action="delete",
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(service_key=name, owner_id="u1", enabled=True)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    result = await service.blade_os_deploy_action(
        session_id="s1", user_id="u1", app_name="x", action="delete",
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name}
    analytics = AnalyticsStore(tmp_path / "analytics.db")
    analytics.ensure_app(service_key=name, owner_id="u1", enabled=True)
    monkeypatch.setattr(deps_module, "_analytics_store", analytics)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.blade_os_deploy_action(
        session_id="s1", user_id="u1", app_name="x", action="delete",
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name}
    monkeypatch.setattr(deps_module, "_analytics_store", AnalyticsStore(tmp_path / "analytics.db"))
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    for action in ("stop", "start", "retry", "delete"):
        await service.blade_os_deploy_action(
            session_id="s1", user_id="u1", app_name="x", action=action, username="tester",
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.change_blade_os_icon(
        session_id="s1", user_id="u1", app_name="x",
        icon_name="radar", icon_background="crimson",
    )
    assert result["icon"]["name"] == "radar"
    assert result["icon"]["background"] == "crimson"
    assert blade_os.icon_changes == [("svc-1", "radar", "crimson")]

    blade_os.change_icon_ok = False
    with pytest.raises(PublishError):
        await service.change_blade_os_icon(
            session_id="s1", user_id="u1", app_name="x",
            icon_name="ship", icon_background="ocean",
        )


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
            session_id="s1", user_id="intruder", app_name="x",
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.publish_to_market(
        session_id="s1", user_id="u1", app_name="x",
        summary="卡片介绍", description="详细介绍", category="业务系统",
        tags=["办公"], username="tester",
    )

    assert result["id"] == "listing-svc-1"
    assert blade_os.market_publishes == [{
        "service_id": "svc-1", "summary": "卡片介绍", "description": "详细介绍",
        "category": "业务系统", "tags": ["办公"], "name": None, "username": "tester",
    }]


@pytest.mark.asyncio
async def test_publish_to_market_requires_existing_deployment(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=_FakeBladeOsClient(configured=True),  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未部署"):
        await service.publish_to_market(
            session_id="s1", user_id="u1", app_name="x",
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
            session_id="s1", user_id="intruder", app_name="x",
            summary="s", description="d", category="业务系统",
        )
    assert blade_os.market_publishes == []


@pytest.mark.asyncio
async def test_publish_to_market_raises_on_failure(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name}
    blade_os.market_publish_ok = False
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="发布到应用市场失败"):
        await service.publish_to_market(
            session_id="s1", user_id="u1", app_name="x",
            summary="s", description="d", category="业务系统",
        )


@pytest.mark.asyncio
async def test_get_market_status_projects_fields_from_deploy_record(tmp_path: Path) -> None:
    """market 关联字段(listing_id/market_status 等)本来就在 find_deployment 返回
    的服务记录里——直接投影,不需要额外调一个市场专属状态接口。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {
        "id": "svc-1", "status": "running", "name": name,
        "listing_id": "listing-1", "market_status": "published",
        "market_installs": 3, "market_removed_reason": None,
    }
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.get_market_status(session_id="s1", user_id="u1", app_name="x")

    assert result == {
        "listing_id": "listing-1", "market_status": "published",
        "market_installs": 3, "market_removed_reason": None,
    }


@pytest.mark.asyncio
async def test_unpublish_from_market_dispatches_using_listing_id(tmp_path: Path) -> None:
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

    result = await service.unpublish_from_market(
        session_id="s1", user_id="u1", app_name="x", username="tester", reason="不再维护",
    )

    assert result["status"] == "unpublished"
    assert blade_os.market_unpublishes == [("listing-1", "tester", "不再维护")]


@pytest.mark.asyncio
async def test_unpublish_from_market_requires_prior_publish(tmp_path: Path) -> None:
    """服务记录存在(已经上线),但 listing_id 是空——从没发布过市场,没有可下架的条目。"""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    blade_os = _FakeBladeOsClient(configured=True)
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "listing_id": None}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未发布到应用市场"):
        await service.unpublish_from_market(session_id="s1", user_id="u1", app_name="x")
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
        await service.unpublish_from_market(session_id="s1", user_id="intruder", app_name="x")
    assert blade_os.market_unpublishes == []


@pytest.mark.asyncio
async def test_upload_market_screenshot_dispatches_using_listing_id(tmp_path: Path) -> None:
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

    result = await service.upload_market_screenshot(
        session_id="s1", user_id="u1", app_name="x",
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "listing_id": None}
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="尚未发布到应用市场"):
        await service.upload_market_screenshot(
            session_id="s1", user_id="u1", app_name="x",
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
            session_id="s1", user_id="intruder", app_name="x",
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
            app_name="x",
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
    name = f"app/{generate_os_app_id('s1', 'x')}"
    blade_os.deployments[name] = {"id": "svc-1", "status": "running", "name": name, "listing_id": "listing-1"}
    blade_os.market_screenshot_ok = False
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    with pytest.raises(PublishError, match="上传截图失败"):
        await service.upload_market_screenshot(
            session_id="s1", user_id="u1", app_name="x",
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
