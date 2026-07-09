from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import httpx
import pytest

from blade_agent.host.deploy import DeployRecord
from blade_agent.server import deps as deps_module
from blade_agent.services.app_publish import (
    AppManifest,
    PublishError,
    PublishService,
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
async def test_publish_checks_ownership_snapshots_and_deploys(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "blade-app.yaml").write_text(
        "name: 报销助手\nstart: python app.py\nport: 3000\nicon: R\n",
        encoding="utf-8",
    )
    (workspace / "app.py").write_text("print('ok')", encoding="utf-8")
    deploy_manager = _FakeDeployManager()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=BladeOsClient(base_url=""),
    )

    result = await service.publish(session_id="s1", user_id="u1")

    assert result.url == "http://{HOST}:25001"
    assert result.os_registered is False
    call = deploy_manager.deploy_calls[0]
    assert call["manifest"].name == "报销助手"
    assert call["release_dir"].parent.parent == tmp_path / ".v2_app_release" / "s1"
    assert (call["release_dir"] / "app.py").exists()


@pytest.mark.asyncio
async def test_publish_uses_project_subdirectory_manifest_as_release_root(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    project = workspace / "expense-approval"
    project.mkdir(parents=True)
    (project / "blade-app.yaml").write_text(
        "name: 报销助手\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )
    (project / "app.py").write_text("print('ok')", encoding="utf-8")
    (workspace / "root-only.txt").write_text("not part of app", encoding="utf-8")
    deploy_manager = _FakeDeployManager()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=BladeOsClient(base_url=""),
    )

    await service.publish(session_id="s1", user_id="u1")

    release_dir = deploy_manager.deploy_calls[0]["release_dir"]
    assert (release_dir / "app.py").exists()
    assert (release_dir / "blade-app.yaml").exists()
    assert not (release_dir / "root-only.txt").exists()


@pytest.mark.asyncio
async def test_publish_uses_working_dir_when_workspace_has_multiple_project_manifests(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    first = workspace / "first-app"
    second = workspace / "second-app"
    first.mkdir(parents=True)
    second.mkdir()
    (first / "blade-app.yaml").write_text(
        "name: 第一个应用\nstart: python app.py\nport: 3000\n",
        encoding="utf-8",
    )
    (second / "blade-app.yaml").write_text(
        "name: 第二个应用\nstart: python app.py\nport: 3001\n",
        encoding="utf-8",
    )
    (second / "app.py").write_text("print('second')", encoding="utf-8")
    deploy_manager = _FakeDeployManager()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=BladeOsClient(base_url=""),
    )

    await service.publish(session_id="s1", user_id="u1", working_dir="second-app")

    call = deploy_manager.deploy_calls[0]
    assert call["manifest"].name == "第二个应用"
    assert (call["release_dir"] / "app.py").read_text(encoding="utf-8") == "print('second')"


@pytest.mark.asyncio
async def test_publish_rejects_other_users_session(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="owner")),
        deploy_manager=_FakeDeployManager(),  # type: ignore[arg-type]
        blade_os_client=BladeOsClient(base_url=""),
    )

    with pytest.raises(PublishError, match="无权发布该会话"):
        await service.publish(session_id="s1", user_id="other")


@pytest.mark.asyncio
async def test_failed_republish_keeps_old_release_version(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "blade-app.yaml").write_text(
        "name: App\nstart: bad-command\nport: 3000\ninclude:\n  - app.py\n",
        encoding="utf-8",
    )
    (workspace / "app.py").write_text("new broken code", encoding="utf-8")
    old_release = tmp_path / ".v2_app_release" / "s1" / "old-version"
    old_release.mkdir(parents=True)
    (old_release / "app.py").write_text("old working code", encoding="utf-8")
    deploy_manager = _FakeDeployManager()
    deploy_manager.fail_deploy = True
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=BladeOsClient(base_url=""),
    )

    with pytest.raises(PublishError, match="发布容器启动失败：deploy failed"):
        await service.publish(session_id="s1", user_id="u1")

    assert (old_release / "app.py").read_text(encoding="utf-8") == "old working code"
    assert old_release.is_dir()
    new_release = deploy_manager.deploy_calls[0]["release_dir"]
    assert not new_release.exists()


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

    assert result.reason == "鉴权失败"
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


class _FakeBladeOsClient:
    def __init__(self, *, configured: bool = True, install_ok: bool = True) -> None:
        self.configured = configured
        self.install_ok = install_ok
        self.installed: list[str] = []
        self.install_usernames: list[str | None] = []
        self.deleted: list[str] = []
        self.registry: set[str] = set()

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


@pytest.mark.asyncio
async def test_publish_installs_icon_when_blade_os_configured(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "blade-app.yaml").write_text("name: App\nstart: python app.py\nport: 3000\n", encoding="utf-8")
    deploy_manager = _FakeDeployManager()
    blade_os = _FakeBladeOsClient(configured=True, install_ok=True)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.publish(session_id="s1", user_id="u1")

    expected_id = generate_os_app_id("s1", "App")
    assert result.os_registered is True
    assert blade_os.installed == [expected_id]
    assert deploy_manager.records["s1"].os_app_id == expected_id


@pytest.mark.asyncio
async def test_publish_keeps_container_when_icon_install_fails(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "blade-app.yaml").write_text("name: App\nstart: python app.py\nport: 3000\n", encoding="utf-8")
    deploy_manager = _FakeDeployManager()
    blade_os = _FakeBladeOsClient(configured=True, install_ok=False)
    service = PublishService(
        engine=_FakeEngine(tmp_path, workspace, _Session(id="s1", user_id="u1")),
        deploy_manager=deploy_manager,  # type: ignore[arg-type]
        blade_os_client=blade_os,  # type: ignore[arg-type]
    )

    result = await service.publish(session_id="s1", user_id="u1")

    expected_id = generate_os_app_id("s1", "App")
    assert result.os_registered is False
    assert result.os_reason == "鉴权失败"
    assert [call["os_app_id"] for call in deploy_manager.deploy_calls] == [expected_id]
    assert deploy_manager.records["s1"].os_app_id == expected_id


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
