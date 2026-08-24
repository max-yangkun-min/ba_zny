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
        self.images = SimpleNamespace(list=lambda name=None: [])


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
async def test_extra_app_mounts_rejects_host_path_nested_under_writable_user_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """真实的只读边界绕过（Codex review 指出）：上一条测试只覆盖了 extra_app_mount
    宿主路径跟既有可写挂载**完全相同**的情况，字符串相等就能查出来。这里测的是
    更隐蔽的一种——extra_app_mount 的宿主路径是既有可写挂载（user_home，根路径
    比如 /srv/users/alice）下面的**子目录**（比如 /srv/users/alice/licensed-app），
    字符串完全不同，旧的相等判断会放过它，容器建出来后这个目录会以只读身份挂到
    /opt/apps/... 下，但沙盒代码照样能通过前面那个可写的 user_home 挂载点找到
    同一份宿主文件改掉——对外宣称的只读边界名存实亡。"""
    user_home = tmp_path / "user-home"
    user_home.mkdir()
    workspace = user_home / "projects" / "session-extra-mounts" / "workspace"
    workspace.mkdir(parents=True)
    nested_app = user_home / "licensed-app"
    nested_app.mkdir()

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-extra-mounts",
        config=SandboxConfig(image="blade-sandbox:default"),
        user_home_host_path=user_home,
        # 宿主路径是 user_home 的子目录，不是完全相同的路径——旧的
        # `extra_key in volumes` 相等判断查不出这种重叠。
        extra_app_mounts=[(str(nested_app), "/opt/apps/licensed-app")],
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    with pytest.raises(SandboxCreateError, match="重叠"):
        await provider._create_container("default")

    assert fake_client.containers.run_calls == []


@pytest.mark.asyncio
async def test_extra_app_mounts_allows_host_path_nested_under_another_readonly_mount(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """跟上一条对称的负向用例：目录树重叠本身不是问题，"重叠的另一方是可写
    挂载"才是问题——两个只读挂载即使目录树重叠，暴露的仍然只是只读视图，
    不构成只读边界被绕过的风险，不应该被拒绝。用 skills_root（只读）的子
    目录当 extra_app_mount 的宿主路径验证这一点。"""
    workspace = tmp_path / "workspace" / "session-extra-mounts" / "workspace"
    workspace.mkdir(parents=True)
    skills_root = tmp_path / "skills-root"
    skills_root.mkdir()
    nested_app = skills_root / "some-app"
    nested_app.mkdir()

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-extra-mounts",
        config=SandboxConfig(image="blade-sandbox:default"),
        skills_root=skills_root,
        extra_app_mounts=[(str(nested_app), "/opt/apps/some-app")],
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    await provider._create_container("default")

    volumes = fake_client.containers.run_calls[0]["volumes"]
    assert volumes[str(nested_app.resolve())] == {
        "bind": "/opt/apps/some-app",
        "mode": "ro",
    }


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

    with pytest.raises(SandboxCreateError, match="重叠"):
        await provider._create_container("default")

    assert fake_client.containers.run_calls == []


@pytest.mark.asyncio
async def test_extra_app_mounts_rejects_container_path_nested_under_container_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """真实的数据被悄悄遮盖（Codex review 指出）：上一条测试只覆盖了容器内
    路径跟既有挂载**完全相同**的情况。这里测的是更隐蔽的一种——extra_app_mount
    的容器内路径是既有挂载（CONTAINER_HOME="/root"，用户 home，可写）的
    子目录，比如把应用挂到 /root/.ssh。这在容器里会产生一层嵌套 bind
    mount，把 /root 下这部分路径悄悄换成这条 extra_app_mount 的只读内容——
    用户在 /root/.ssh 原本应该看到的东西（他自己的 ssh 配置）被直接遮住，
    是悄悄改写/隐藏了用户已有的数据，不只是多暴露了一个应用。"""
    user_home = tmp_path / "user-home"
    user_home.mkdir()
    workspace = user_home / "projects" / "session-extra-mounts" / "workspace"
    workspace.mkdir(parents=True)
    app_dir = tmp_path / "some-gui-app"
    app_dir.mkdir()

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-extra-mounts",
        config=SandboxConfig(image="blade-sandbox:default"),
        user_home_host_path=user_home,
        # 容器内路径是既有 CONTAINER_HOME（/root）挂载的子目录，不是完全
        # 相同的路径——旧的相等判断查不出这种重叠。
        extra_app_mounts=[(str(app_dir), f"{docker_module.CONTAINER_HOME}/.ssh")],
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    with pytest.raises(SandboxCreateError, match="重叠"):
        await provider._create_container("default")

    assert fake_client.containers.run_calls == []


@pytest.mark.asyncio
async def test_extra_app_mounts_rejects_host_path_colliding_with_user_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """真实复现过的另一个方向：extra_app_mount 的宿主路径跟 user_home_host_path
    撞了。user_home 那条挂载是在 extra_app_mounts 循环之后才注册的（HOME 目录），
    如果冲突检测只看循环当下已经存在的 volumes，会漏掉这条——后面
    volumes[user_home_source] = ... 照样会静默覆盖 extra_app_mount 那条记录。
    冲突检测必须放在所有挂载（含 user_home）都注册完之后才可靠。"""
    user_home = tmp_path / "user-home"
    user_home.mkdir()
    workspace = user_home / "projects" / "session-extra-mounts" / "workspace"
    workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-extra-mounts",
        config=SandboxConfig(image="blade-sandbox:default"),
        user_home_host_path=user_home,
        extra_app_mounts=[(str(user_home), "/opt/apps/collides-with-home")],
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


def test_persistent_container_recreated_when_extra_app_mount_removed_from_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """真实复现过的另一半：BLADE_APPMIRRORD_EXTRA_APP_MOUNT 被清空/移除某一条时，
    正向核对（expected 里的每一条是否都在容器上）看不出问题——expected 本来就
    只剩下更少的条目，容器上多出来的那条旧挂载不会被查到。Docker 不会自动收回
    一个已创建容器的挂载，只有重建才行；真实后果是licensed 软件从配置里撤下
    之后，沙盒容器里其实还留着，直到有人手工删容器。"""
    app_dir = tmp_path / "some-gui-app"
    app_dir.mkdir()
    # provider 这次不带任何 extra_app_mounts——模拟配置已经把这条撤下了。
    provider, _ = _make_provider(tmp_path, monkeypatch, extra_app_mounts=None)

    expected = expected_persistent_mount_sources(
        provider, "default", SandboxCreateError
    )
    # 容器上的挂载 = 当前 expected 的核心挂载 + 一条已经从配置里撤下的旧
    # extra_app_mount（app_dir 挂在 /opt/apps/some-gui-app，但当前 provider
    # 配置里已经没有这一条了）。
    stale_extra_mount = {
        "Destination": "/opt/apps/some-gui-app",
        "Source": str(app_dir.resolve()),
        "RW": True,
    }
    mounts = [
        {"Destination": dest, "Source": source, "RW": dest != GLOBAL_SKILLS_DIR}
        for dest, source in expected.items()
    ]
    mounts.append(stale_extra_mount)
    stale_container = SimpleNamespace(attrs={"Mounts": mounts})

    assert persistent_container_mount_mismatch(
        provider, stale_container, "default", SandboxCreateError
    )


def test_persistent_container_recreated_when_extra_app_mount_removed_from_app_root_itself(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """跟上一条对称的边界情况（Codex review 指出）：extra_app_mount 直接挂在
    app root 本身（<host>:/opt/apps，不带子目录，这是合法配置）时被撤下——
    "/opt/apps" 本身不以带尾斜杠的前缀 "/opt/apps/" 开头（比它还短），反向核对
    的 startswith 判断漏掉这条，跟前一条测试同一类坑，只是踩的是前缀匹配的
    边界，不是普通子目录。"""
    app_dir = tmp_path / "some-gui-app-root"
    app_dir.mkdir()
    provider, _ = _make_provider(tmp_path, monkeypatch, extra_app_mounts=None)

    expected = expected_persistent_mount_sources(
        provider, "default", SandboxCreateError
    )
    stale_root_mount = {
        "Destination": "/opt/apps",
        "Source": str(app_dir.resolve()),
        "RW": True,
    }
    mounts = [
        {"Destination": dest, "Source": source, "RW": dest != GLOBAL_SKILLS_DIR}
        for dest, source in expected.items()
    ]
    mounts.append(stale_root_mount)
    stale_container = SimpleNamespace(attrs={"Mounts": mounts})

    assert persistent_container_mount_mismatch(
        provider, stale_container, "default", SandboxCreateError
    )
