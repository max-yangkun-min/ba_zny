"""browserd 二进制替换后重启的针对性测试。

真实复现过的坑：`_start_process` 原来只按"端口有没有人在监听"判断
要不要启动，不看监听的是不是这次刚注入的这份二进制——后端镜像升级后，用户的
持久沙盒容器还活着，新二进制 通过 BSS 写入后，但旧进程仍在监听同一个端口，
健康检查照样通过，新二进制永远没有机会真正跑起来。
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_browserd import BROWSERD_CONTAINER_PATH
from blade_agent.host.sandbox._grpc_browserd import GrpcBrowserdController


def _controller() -> tuple[GrpcBrowserdController, list[str]]:
    calls: list[str] = []

    async def execute(container_id: str, command: str, **kwargs: Any) -> Any:
        assert container_id == "cid-1"
        calls.append(command)
        return SimpleNamespace(exit_code=0, output="")

    return GrpcBrowserdController(SimpleNamespace(_exec_on=execute)), calls


def _command_of(calls: list[str]) -> str:
    assert len(calls) == 1
    return calls[0]


@pytest.mark.asyncio
async def test_restarts_process_when_binary_digest_changed() -> None:
    """镜像升级场景：previous_digest 跟这次注入的 digest 不一样——必须先杀掉
    旧进程再起新的，不能只看健康检查（旧进程还在监听，探测会一直通过）。"""
    m, calls = _controller()

    await m._start_process("cid-1", digest="new-digest", previous_digest="old-digest")

    command = _command_of(calls)
    assert f'pkill -9 -f "^{BROWSERD_CONTAINER_PATH}"' in command
    # 二进制变了，不该再靠健康检查决定是否跳过重启；nohup 之后允许出现 curl，
    # 那是重启完再验证新进程有没有真的起来。
    before_nohup = command.split("nohup", 1)[0]
    assert "curl" not in before_nohup
    # 不能一上来就 SIGKILL（Codex review 指出）：browserd 的
    # recordShutdownHook（main.go）只在收到能被捕获的 SIGTERM/SIGINT 时才会
    # 先封盘所有正在跑的 chrome record 再退出，SIGKILL 拦不住这个钩子——
    # 录到一半的帧随临时目录一起消失，agent 拿不到任何文件。不带 -9 的
    # pkill（SIGTERM）必须先于兜底的 pkill -9（SIGKILL）出现。
    plain_pkill = f'pkill -f "^{BROWSERD_CONTAINER_PATH}"'
    force_pkill = f'pkill -9 -f "^{BROWSERD_CONTAINER_PATH}"'
    assert command.index(plain_pkill) < command.index(force_pkill), (
        "应该先发不带 -9 的 pkill（SIGTERM）让 browserd 有机会封盘正在跑的"
        "录制，SIGKILL 只能是超时后的兜底"
    )
    # 真实存在的坑（Codex review 指出）：SIGTERM 之后给的等待预算必须真的
    # 盖住 record.go BROWSERD_RECORD_MAX 允许的最长单次录制（默认 10 分钟）
    # 的 ffmpeg 封盘耗时，不能是一个"看起来够用"但没有依据的短数字——沙盒
    # 负载高、录制时长接近上限时，finalize() 转码没跑完就被 SIGKILL 掉，
    # 整段录制随临时目录一起消失。只解析 SIGTERM 那个 for 循环（在 SIGKILL
    # 之前的那段命令），按 `sleep 0.2` 换算成秒数，要求至少覆盖 10 分钟。
    sigterm_wait_segment = command[: command.index(force_pkill)]
    loop_count = int(sigterm_wait_segment.rsplit("seq 1 ", 1)[1].split(")", 1)[0])
    sigterm_budget_seconds = loop_count * 0.2
    assert sigterm_budget_seconds >= 600, (
        f"SIGTERM 等待预算应该至少覆盖 10 分钟（BROWSERD_RECORD_MAX 默认值），"
        f"实际只有 {sigterm_budget_seconds:.0f} 秒——录制接近上限时 ffmpeg 封盘"
        f"很可能来不及跑完就被 SIGKILL"
    )


@pytest.mark.asyncio
async def test_restarts_process_when_no_previous_digest_recorded() -> None:
    m, calls = _controller()

    await m._start_process("cid-1", digest="new-digest", previous_digest=None)

    command = _command_of(calls)
    assert f'pkill -9 -f "^{BROWSERD_CONTAINER_PATH}"' in command


@pytest.mark.asyncio
async def test_keeps_idempotent_health_check_when_digest_unchanged() -> None:
    """二进制没变时保持原来的幂等行为——不该每次都打断用户正在用的浏览器
    镜像会话，只在探测不到健康响应时才真正起一个新的。"""
    m, calls = _controller()

    await m._start_process("cid-1", digest="same-digest", previous_digest="same-digest")

    command = _command_of(calls)
    assert "pkill" not in command
    assert "curl" in command and "health" in command


@pytest.mark.asyncio
async def test_ensure_browserd_feeds_the_restart_decision_from_one_probe(
    tmp_path: Path, monkeypatch: Any
) -> None:
    """注入与重启判定共用同一次探测的结果。

    这两件事以前各探一次容器、各写一份逻辑，于是共享注入路径每加一条保证
    （mode 判据、上传并发上界），这边就漏一次。现在只有一条路径，这个用例盯住
    接线没断：容器里那份旧二进制的摘要要原样进 _start_browserd_process。
    """
    source = tmp_path / "blade-browserd"
    source.write_bytes(b"new browserd build")
    new_digest = hashlib.sha256(b"new browserd build").hexdigest()
    old_digest = hashlib.sha256(b"old browserd build").hexdigest()

    import blade_agent.host.sandbox._grpc_browserd as browserd

    writes: list[tuple[str, str, bytes]] = []
    started: dict[str, Any] = {}

    async def execute(container_id: str, command: str, **kwargs: Any) -> Any:
        assert container_id == "cid-1"
        output = (
            ""
            if command.startswith("chmod ")
            else f"755 {old_digest} {BROWSERD_CONTAINER_PATH}\n"
        )
        return SimpleNamespace(exit_code=0, output=output)

    async def write(container_id: str, path: str, data: bytes) -> None:
        writes.append((container_id, path, data))

    m = GrpcBrowserdController(
        SimpleNamespace(_exec_on=execute, _client=SimpleNamespace(file_write=write))
    )
    monkeypatch.setattr(browserd, "resolve_browserd_binary", lambda: source)
    monkeypatch.setattr(browserd, "resolve_chrome_cli_script", lambda: None)

    async def start(container_id: str, digest: str, previous: str | None) -> None:
        started.update(container_id=container_id, digest=digest, previous=previous)

    monkeypatch.setattr(m, "_start_process", start)
    await m.ensure("cid-1")

    assert writes == [("cid-1", BROWSERD_CONTAINER_PATH, b"new browserd build")]
    assert started == {
        "container_id": "cid-1",
        "digest": new_digest,
        "previous": old_digest,
    }
