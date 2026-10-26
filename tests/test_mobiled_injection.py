"""沙盒内手机隧道服务的注入、启动与端点推导。

这些用例覆盖的是产品语义，不是实现细节：失败不阻断、只在 default 里跑、
探活 TTL、二进制换了必须重启（否则旧进程还占着端口，健康检查照样通过，
新二进制永远没机会跑——browserd 上真实发生过）。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_mobiled import (
    MOBILED_CONTAINER_PATH,
    MOBILED_CONTROL_PORT,
    MOBILED_LOG_PATH,
    MOBILED_TOKEN_CONTAINER_PATH,
    DockerMobiledMixin,
    MobiledDormant,
    forget_mobiled_token,
    mobiled_host_port_of,
    resolve_mobiled_endpoint,
)
from blade_agent.host.sandbox._grpc_mobiled import GrpcMobiledController


def _grpc_controller(*, exit_code: int = 0, output: str = "") -> tuple[GrpcMobiledController, list[Any]]:
    calls: list[Any] = []

    async def execute(container_id: str, command: str, **kwargs: Any) -> Any:
        calls.append((container_id, command))
        return SimpleNamespace(exit_code=exit_code, output=output)

    provider = SimpleNamespace(_exec_on=execute)
    return GrpcMobiledController(provider), calls


@pytest.mark.asyncio
async def test_grpc_ensure_skips_non_default_sandbox() -> None:
    controller, calls = _grpc_controller()
    await controller.ensure("cid-1", sandbox_type="browser")
    await controller.ensure_alive("cid-1", sandbox_type="browser")
    assert calls == [], "手机隧道服务只属于用户的 default 沙盒"


@pytest.mark.asyncio
async def test_grpc_ensure_degrades_when_binary_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.host.sandbox import sandbox_service_provider as ssp_module

    monkeypatch.setattr(ssp_module, "resolve_mobiled_binary", lambda: None)
    controller, calls = _grpc_controller()

    # Must not raise: a missing optional binary cannot break sandbox creation.
    await controller.ensure("cid-1")

    assert calls == []
    assert controller._alive_until == 0
    assert MOBILED_CONTAINER_PATH.endswith("blade-mobiled")


@pytest.mark.asyncio
async def test_grpc_ensure_swallows_upload_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.host.sandbox import _grpc_mobiled as module

    async def boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("upload exploded")

    monkeypatch.setattr(module, "put_assets_if_changed", boom)

    controller, _ = _grpc_controller()
    # No exception: phone support is optional, the sandbox is not.
    await controller.ensure("cid-1")


@pytest.mark.asyncio
async def test_grpc_start_command_carries_token_file_and_port() -> None:
    controller, calls = _grpc_controller()
    await controller._start_process("cid-1", digest="d1", previous_digest="d1")

    assert len(calls) == 1
    command = calls[0][1]
    assert MOBILED_CONTAINER_PATH in command
    assert f"127.0.0.1:{MOBILED_CONTROL_PORT}" in command
    assert MOBILED_TOKEN_CONTAINER_PATH in command
    assert MOBILED_LOG_PATH in command
    assert "send_frame_meta" not in command  # scrcpy knobs belong to mobiled
    assert "nohup" in command
    assert f"curl -sf -m 1 http://127.0.0.1:{MOBILED_CONTROL_PORT}/healthz" in command


@pytest.mark.asyncio
async def test_grpc_restarts_when_digest_changed() -> None:
    controller, calls = _grpc_controller()
    await controller._start_process("cid-1", digest="new", previous_digest="old")

    command = calls[0][1]
    assert f'pkill -9 -f "^{MOBILED_CONTAINER_PATH}"' in command
    before_nohup = command.split("nohup", 1)[0]
    # A health check in the prefix would short-circuit and leave the old binary
    # running, which is exactly the bug browserd hit.
    assert "curl -sf" not in before_nohup


@pytest.mark.asyncio
async def test_grpc_ensure_alive_skips_within_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
    controller, calls = _grpc_controller()
    probed = {"count": 0}

    async def execute(container_id: str, command: str, **kwargs: Any) -> Any:
        probed["count"] += 1
        calls.append((container_id, command))
        return SimpleNamespace(exit_code=0, output="")

    controller._provider = SimpleNamespace(_exec_on=execute)

    await controller.ensure_alive("cid-1")
    await controller.ensure_alive("cid-1")
    assert probed["count"] == 1, "TTL 内不应重复探测"

    await controller.ensure_alive("cid-1", force=True)
    assert probed["count"] == 2, "force 必须绕开 TTL"


@pytest.mark.asyncio
async def test_grpc_ensure_alive_heals_when_probe_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    controller, _ = _grpc_controller(exit_code=1)
    healed: list[str] = []

    async def fake_ensure(container_id: str, *, sandbox_type: str = "default") -> None:
        healed.append(container_id)

    monkeypatch.setattr(controller, "ensure", fake_ensure)

    await controller.ensure_alive("cid-1")
    assert healed == ["cid-1"]


@pytest.mark.asyncio
async def test_grpc_resolve_endpoint_requires_host_port() -> None:
    controller, _ = _grpc_controller()
    assert await controller.resolve_endpoint("cid-1", 0) is None


# ---------------------------------------------------------------- docker 路径


class _FakeContainer:
    def __init__(
        self,
        *,
        status: str = "running",
        container_id: str = "cid-docker",
        ports: dict[str, Any] | None = None,
        exec_exit: int = 0,
        token_file: str = "tok-from-file",
    ) -> None:
        self.status = status
        self.id = container_id
        self.short_id = container_id[:6]
        self.attrs = {
            "NetworkSettings": {
                "Ports": ports
                if ports is not None
                else {f"{MOBILED_CONTROL_PORT}/tcp": [{"HostIp": "127.0.0.1", "HostPort": "39111"}]}
            }
        }
        self.exec_exit = exec_exit
        self.token_file = token_file
        self.exec_calls: list[list[str]] = []
        self.archives: list[tuple[str, bytes]] = []

    def exec_run(self, cmd: list[str], **kwargs: Any) -> Any:
        self.exec_calls.append(list(cmd))
        if cmd[:2] == ["cat", MOBILED_TOKEN_CONTAINER_PATH]:
            return SimpleNamespace(
                exit_code=0 if self.token_file else 1,
                output=self.token_file.encode(),
            )
        return SimpleNamespace(exit_code=self.exec_exit, output=b"")

    def put_archive(self, path: str, data: bytes) -> bool:
        self.archives.append((path, data))
        return True


def _provider(container: Any) -> Any:
    provider = DockerMobiledMixin()
    provider._config = SimpleNamespace()
    provider._session_id = "s1"
    provider.CONTAINER_SESSION_DIR = "/root"
    return provider


def test_mobiled_host_port_reads_published_binding() -> None:
    assert mobiled_host_port_of(_FakeContainer()) == 39111


def test_mobiled_host_port_missing() -> None:
    assert mobiled_host_port_of(_FakeContainer(ports={})) is None


def test_resolve_endpoint_reports_dormant_container() -> None:
    container = _FakeContainer(status="exited")
    with pytest.raises(MobiledDormant):
        resolve_mobiled_endpoint(object(), find_container=lambda _client: container)


def test_resolve_endpoint_requires_published_port() -> None:
    container = _FakeContainer(ports={})
    assert resolve_mobiled_endpoint(object(), find_container=lambda _client: container) is None


def test_resolve_endpoint_reads_token_from_container() -> None:
    forget_mobiled_token()
    container = _FakeContainer(container_id="cid-token")
    endpoint = resolve_mobiled_endpoint(object(), find_container=lambda _client: container)
    assert endpoint is not None
    assert endpoint.host_port == 39111
    assert endpoint.token == "tok-from-file"

    # Second lookup must come from the memo, not another exec.
    before = len(container.exec_calls)
    resolve_mobiled_endpoint(object(), find_container=lambda _client: container)
    assert len(container.exec_calls) == before


@pytest.mark.asyncio
async def test_docker_ensure_degrades_when_binary_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(DockerMobiledMixin, "_resolve_mobiled_binary", lambda self: None)
    container = _FakeContainer()
    await _provider(container)._ensure_mobiled(container)
    assert container.exec_calls == []


@pytest.mark.asyncio
async def test_docker_ensure_skips_non_default_sandbox() -> None:
    container = _FakeContainer()
    await _provider(container)._ensure_mobiled(container, sandbox_type="browser")
    assert container.exec_calls == []


@pytest.mark.asyncio
async def test_docker_token_is_stable_across_provider_instances() -> None:
    """换一个 provider 实例算出来的必须是同一个 token。

    原来这里是随机的：每个实例各自生成一把。BA 重启后容器里的 mobiled 还在
    用旧值，两边对不上，接口一律 bad token——用户看到的是"手机画面不可达"。
    """
    first = DockerMobiledMixin()
    second = DockerMobiledMixin()
    assert first._mobiled_token("container-a") == second._mobiled_token("container-a")
    # 不同沙盒仍然是不同的凭据。
    assert first._mobiled_token("container-a") != first._mobiled_token("container-b")


@pytest.mark.asyncio
async def test_docker_ensure_alive_heals_when_probe_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = _provider(_FakeContainer(exec_exit=1))
    healed: list[str] = []

    async def fake_ensure(container: Any, sandbox_type: str = "default") -> None:
        healed.append(sandbox_type)

    monkeypatch.setattr(provider, "_ensure_mobiled", fake_ensure)
    container = _FakeContainer(exec_exit=1)
    await provider._ensure_mobiled_alive(container, force=True)
    assert healed == ["default"]


def test_mobiled_token_is_stable_per_container() -> None:
    """token 必须由容器 ID 派生，不能每次随机。

    BA 每次重启都会新建 provider 实例。随机 token 意味着容器里的 mobiled 还在
    用旧值，两边对不上——用户看到"手机画面不可达"，而重启一次 mobiled 又好，
    看起来像玄学。
    """
    from blade_agent.host.sandbox._docker_mobiled import _derive_mobiled_token

    assert _derive_mobiled_token("container-a") == _derive_mobiled_token("container-a")
    assert _derive_mobiled_token("container-a") != _derive_mobiled_token("container-b")
    # 容器重建 → ID 变 → token 换新，这正是我们要的隔离边界。
    assert len(_derive_mobiled_token("container-a")) >= 32
