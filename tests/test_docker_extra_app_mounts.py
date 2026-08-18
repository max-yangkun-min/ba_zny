"""`extra_app_mounts`（通用应用挂载参数，需求见 docs/specs/260721-generic-gui-app-mirror/
requirements-wp2-wp3.md 需求 3）的针对性测试。

覆盖：未提供时行为不变、提供时正确落进 volumes（只读）、路径不存在时拒绝创建容器
且不产生部分挂载。不断言完整 volumes 字典（那套断言在 test_docker_skills_mount_regression.py
已经因为挂载布局变化而 skip 掉了，容易碎），只断言 extra_app_mounts 贡献的那部分。
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.host.sandbox.docker as docker_module
from blade_agent.host.sandbox._docker_agent_home import GLOBAL_SKILLS_DIR
from blade_agent.host.sandbox._docker_mount_validation import (
    expected_persistent_mount_sources,
    persistent_container_mount_mismatch,
)
from blade_agent.host.sandbox.docker import (
    DockerSandboxProvider,
    SandboxConfig,
    SandboxCreateError,
)


class _FakeImage:
    attrs = {"RepoDigests": []}
    id = "img-1"


class _FakeContainer:
    id = "cid-1"
    short_id = "cid-1"
    status = "running"
    image = _FakeImage()

    def reload(self) -> None:
        return None

    def put_archive(self, path: str, data: bytes) -> bool:
        return True


class _FakeContainers:
    def __init__(self) -> None:
        self.run_calls: list[dict] = []

    def run(self, **kwargs):
        self.run_calls.append(kwargs)
        return _FakeContainer()


class _FakeClient:
    def __init__(self) -> None:
        self.containers = _FakeContainers()
        self.api = SimpleNamespace()


def _make_provider(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    extra_app_mounts=None,
) -> tuple[DockerSandboxProvider, _FakeClient]:
    workspace = tmp_path / "workspace" / "session-extra-mounts" / "workspace"
    workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-extra-mounts",
        config=SandboxConfig(image="blade-sandbox:default"),
        extra_app_mounts=extra_app_mounts,
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )
    return provider, fake_client


@pytest.mark.asyncio
async def test_extra_app_mounts_empty_by_default_does_not_change_volumes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    provider, fake_client = _make_provider(tmp_path, monkeypatch, extra_app_mounts=None)
    await provider._create_container("default")

    volumes = fake_client.containers.run_calls[0]["volumes"]
    assert not any(bind["bind"] == "/opt/apps/does-not-matter" for bind in volumes.values())


@pytest.mark.asyncio
async def test_extra_app_mounts_valid_path_mounted_readonly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app_dir = tmp_path / "some-gui-app"
    app_dir.mkdir()

    provider, fake_client = _make_provider(
        tmp_path,
        monkeypatch,
        extra_app_mounts=[(str(app_dir), "/opt/apps/some-gui-app")],
    )
    await provider._create_container("default")

    volumes = fake_client.containers.run_calls[0]["volumes"]
    assert volumes[str(app_dir.resolve())] == {
        "bind": "/opt/apps/some-gui-app",
        "mode": "ro",
    }


@pytest.mark.asyncio
async def test_extra_app_mounts_nonexistent_path_rejects_container_creation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    missing = tmp_path / "does-not-exist"

    provider, fake_client = _make_provider(
        tmp_path,
        monkeypatch,
        extra_app_mounts=[(str(missing), "/opt/apps/missing")],
    )
    with pytest.raises(SandboxCreateError):
        await provider._create_container("default")

    assert fake_client.containers.run_calls == []


@pytest.mark.asyncio
async def test_extra_app_mounts_rejects_host_path_colliding_with_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """真实复现过的配置失误：BLADE_APPMIRRORD_EXTRA_APP_MOUNT 配的宿主路径跟
    workspace 撞了——volumes 是按宿主源路径为键的 dict，直接赋值会静默覆盖
    workspace 那条挂载记录，容器建出来后 workspace 反而没挂上。这种配置错误
    应该在建容器阶段就拒绝，不能悄悄建出一个坏的容器。"""
    workspace = tmp_path / "workspace" / "session-extra-mounts" / "workspace"
    workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-extra-mounts",
        config=SandboxConfig(image="blade-sandbox:default"),
        # 故意把宿主路径配成 workspace 的父目录——_create_container 实际挂载的
        # 是整棵父目录树（同一用户的多个会话共用），这才是真正会撞上的那个键。
        extra_app_mounts=[(str(workspace.parent), "/opt/apps/collides-with-workspace")],
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    with pytest.raises(SandboxCreateError, match="冲突"):
        await provider._create_container("default")

    assert fake_client.containers.run_calls == []


@pytest.mark.asyncio
async def test_extra_app_mounts_rejects_container_path_colliding_with_skills_mount(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """同一个坑的另一个方向：extra_app_mount 配置的容器内路径跟既有挂载
    （这里用 SKILLS_MOUNT_PATH 举例）撞了——两个不同的宿主源路径被配成绑到
    同一个容器内目的地，同样应该在建容器阶段拒绝。"""
    app_dir = tmp_path / "some-gui-app"
    app_dir.mkdir()
    workspace = tmp_path / "workspace" / "session-extra-mounts" / "workspace"
    workspace.mkdir(parents=True)
    skills_root = tmp_path / "skills-root"
    skills_root.mkdir()

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-extra-mounts",
        config=SandboxConfig(image="blade-sandbox:default"),
        skills_root=skills_root,
        # 故意把容器内路径配成 SKILLS_MOUNT_PATH，制造目的地路径冲突。
        extra_app_mounts=[(str(app_dir), docker_module.SKILLS_MOUNT_PATH)],
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    with pytest.raises(SandboxCreateError, match="冲突"):
        await provider._create_container("default")

    assert fake_client.containers.run_calls == []


def test_extra_app_mounts_participate_in_persistent_container_reuse_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`BLADE_APPMIRRORD_EXTRA_APP_MOUNT` 是运行时配置，可能在持久容器已经建好之后
    才新增/改路径——不把它纳入持久容器复用的挂载核对，旧容器会被无限期复用，沙盒里
    永远看不到新挂的应用目录，`computer launch` 找不到目标，只能靠人工删容器才能生效。
    """
    app_dir = tmp_path / "some-gui-app"
    app_dir.mkdir()
    provider, _ = _make_provider(
        tmp_path,
        monkeypatch,
        extra_app_mounts=[(str(app_dir), "/opt/apps/some-gui-app")],
    )

    expected = expected_persistent_mount_sources(
        provider, "default", SandboxCreateError
    )
    assert expected["/opt/apps/some-gui-app"] == str(app_dir.resolve())

    # 旧容器：建立在配置这条 extra_app_mount 之前，没有这个挂载——应该判定不匹配，
    # 触发重建，不能被当成"能继续复用"。
    stale_mounts = [
        {"Destination": dest, "Source": source, "RW": dest != GLOBAL_SKILLS_DIR}
        for dest, source in expected.items()
        if dest != "/opt/apps/some-gui-app"
    ]
    stale_container = SimpleNamespace(attrs={"Mounts": stale_mounts})
    assert persistent_container_mount_mismatch(
        provider, stale_container, "default", SandboxCreateError
    )

    # 新容器：挂载齐全且路径一致——应该判定匹配，允许复用。
    fresh_mounts = [
        {"Destination": dest, "Source": source, "RW": dest != GLOBAL_SKILLS_DIR}
        for dest, source in expected.items()
    ]
    fresh_container = SimpleNamespace(attrs={"Mounts": fresh_mounts})
    assert not persistent_container_mount_mismatch(
        provider, fresh_container, "default", SandboxCreateError
    )
