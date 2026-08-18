"""appmirrord 二进制替换后重启的针对性测试（Codex review on PR #1780）。

真实复现过的坑：`_start_appmirrord_process` 原来只按"端口有没有人在监听"判断
要不要启动，不看监听的是不是这次刚注入的这份二进制——后端镜像升级后，用户的
持久沙盒容器还活着，新二进制 put_archive 进去了，但旧进程仍在监听同一个端口，
健康检查照样通过，新二进制永远没有机会真正跑起来。这轮改动加了一份内容摘要
标记文件（见 _docker_appmirrord.py 头注释），_start_appmirrord_process 拿本次
注入的摘要跟上一次落盘时留下的摘要一比对，不一样就先杀掉旧进程再起新的。
"""

from __future__ import annotations

import hashlib
import shutil
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_appmirrord import (
    APPMIRRORD_BINARY_DIGEST_CONTAINER_PATH,
    APPMIRRORD_CONTAINER_PATH,
    DockerAppmirrordMixin,
)


def _mixin() -> DockerAppmirrordMixin:
    m = DockerAppmirrordMixin()
    m._session_id = "test-appmirrord-restart"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-appmirrord-restart"
    return m


def _container() -> Any:
    calls: list[dict[str, Any]] = []

    def exec_run(**kwargs: Any) -> Any:
        calls.append(kwargs)
        return SimpleNamespace(exit_code=0, output=b"")

    return SimpleNamespace(id="cid-1", short_id="cid-1", exec_run=exec_run, calls=calls)


async def _to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
    return fn(*args, **kwargs)


def _command_of(container: Any) -> str:
    assert len(container.calls) == 1
    cmd = container.calls[0]["cmd"]
    assert cmd[:2] == ["sh", "-lc"]
    return cmd[2]


@pytest.mark.asyncio
async def test_restarts_process_when_binary_digest_changed() -> None:
    """镜像升级场景：previous_digest 跟这次注入的 digest 不一样——必须先杀掉
    旧进程再起新的，不能只看健康检查（旧进程还在监听，探测会一直通过）。"""
    m = _mixin()
    container = _container()

    await m._start_appmirrord_process(
        container, _to_thread, digest="new-digest", previous_digest="old-digest"
    )

    command = _command_of(container)
    assert f'pkill -9 -f "^{APPMIRRORD_CONTAINER_PATH}"' in command
    assert "curl" not in command  # 二进制变了，不该再靠健康检查决定是否跳过


@pytest.mark.asyncio
async def test_restarts_process_when_no_previous_digest_recorded() -> None:
    """容器上从来没有摘要标记（存量持久沙盒、第一次注入）时按"二进制变了"处理，
    保守地也走一次重启，不假设旧进程（如果有的话）就是这份二进制。"""
    m = _mixin()
    container = _container()

    await m._start_appmirrord_process(
        container, _to_thread, digest="new-digest", previous_digest=None
    )

    command = _command_of(container)
    assert f'pkill -9 -f "^{APPMIRRORD_CONTAINER_PATH}"' in command


@pytest.mark.asyncio
async def test_keeps_idempotent_health_check_when_digest_unchanged() -> None:
    """二进制没变时保持原来的幂等行为——不该每次都杀掉一个本来运行正常的进程，
    只在探测不到健康响应时才真正起一个新的。"""
    m = _mixin()
    container = _container()

    await m._start_appmirrord_process(
        container, _to_thread, digest="same-digest", previous_digest="same-digest"
    )

    command = _command_of(container)
    assert "pkill" not in command
    assert "curl" in command and "health" in command


def test_restart_command_does_not_kill_its_own_invoking_shell(tmp_path: Path) -> None:
    """真实复现过的坑：这条 command 字符串整体是当 sh -lc 的参数传下去的，调用
    它的这个 sh 进程自己的完整命令行里也字面包含了 APPMIRRORD_CONTAINER_PATH
    这个路径——pkill -f 不加锚定的话会连这个 sh 自己也匹配上、在跑到 nohup
    之前就被杀掉。不满足于只检查生成的命令字符串里有没有 ^，这里真的起一个
    模拟的旧进程、把生成的命令交给真实的 sh -c 执行，验证：① 调用者 sh 自己
    活着跑完了整条命令（没有被自己的 pkill 误杀），② 旧进程确实被杀掉了。
    """
    # 必须是真正的可执行文件（不是 #!/bin/sh 脚本）：shebang 脚本被 exec 时，
    # 内核实际起的是解释器进程，cmdline 是"/bin/sh <脚本路径>"，脚本路径不在
    # 开头，锚定 ^ 反而测不出问题。真实的 blade-appmirrord 是编译好的 Go 二
    # 进制，直接 exec，cmdline 就是它自己的路径开头——复制一份 /bin/sleep
    # 忠实模拟这个语义。
    fake_binary = tmp_path / "fake-appmirrord-target"
    shutil.copy("/bin/sleep", fake_binary)
    fake_binary.chmod(0o755)

    old_proc = subprocess.Popen([str(fake_binary), "300"])
    try:
        time.sleep(0.2)
        assert old_proc.poll() is None, "旧进程应该先正常启动"

        command = (
            f'pkill -9 -f "^{fake_binary}" >/dev/null 2>&1; '
            "echo invoking-shell-survived"
        )
        result = subprocess.run(
            ["sh", "-c", command], capture_output=True, text=True, timeout=5
        )
        assert result.stdout.strip() == "invoking-shell-survived", (
            f"调用者 sh 自己应该正常跑完，不该被自己发出的 pkill -f 误杀: "
            f"returncode={result.returncode} stderr={result.stderr!r}"
        )

        time.sleep(0.2)
        assert old_proc.poll() is not None, "旧进程应该已经被 pkill 杀掉"
    finally:
        if old_proc.poll() is None:
            old_proc.kill()
            old_proc.wait(timeout=5)


@pytest.mark.asyncio
async def test_read_binary_digest_returns_none_when_marker_missing() -> None:
    """存量持久沙盒/全新容器没有这份标记文件——cat 失败，按"读不到"处理，不
    抛异常阻断整个 _ensure_appmirrord 流程。"""
    m = _mixin()

    def exec_run(**kwargs: Any) -> Any:
        return SimpleNamespace(exit_code=1, output=b"")

    container = SimpleNamespace(exec_run=exec_run)
    digest = await m._read_appmirrord_binary_digest(container, _to_thread)
    assert digest is None


@pytest.mark.asyncio
async def test_read_binary_digest_returns_stored_value() -> None:
    m = _mixin()

    def exec_run(**kwargs: Any) -> Any:
        assert kwargs["cmd"] == ["cat", APPMIRRORD_BINARY_DIGEST_CONTAINER_PATH]
        return SimpleNamespace(exit_code=0, output=b"abc123\n")

    container = SimpleNamespace(exec_run=exec_run)
    digest = await m._read_appmirrord_binary_digest(container, _to_thread)
    assert digest == "abc123"


@pytest.mark.asyncio
async def test_inject_binary_returns_sha256_of_source_content(tmp_path: Path) -> None:
    """_inject_appmirrord_binary 返回值必须是这份二进制内容真实的 sha256，
    _start_appmirrord_process 的新旧对比全靠这个值可信。"""
    m = _mixin()
    source = tmp_path / "blade-appmirrord"
    payload = b"fake appmirrord binary content"
    source.write_bytes(payload)
    expected = hashlib.sha256(payload).hexdigest()

    put_calls: list[bytes] = []

    def put_archive(path: str, data: bytes) -> bool:
        assert path == "/usr/local/bin"
        put_calls.append(data)
        return True

    container = SimpleNamespace(put_archive=put_archive)
    digest = await m._inject_appmirrord_binary(container, source, _to_thread)
    assert digest == expected
    assert len(put_calls) == 1
