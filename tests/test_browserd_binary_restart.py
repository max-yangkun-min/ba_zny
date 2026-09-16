"""browserd 二进制替换后重启的针对性测试（同款问题，appmirrord 那边的
Codex review 在 PR #1780 发现，见 tests/test_appmirrord_ensure.py 的头注释）。

真实复现过的坑：`_start_browserd_process` 原来只按"端口有没有人在监听"判断
要不要启动，不看监听的是不是这次刚注入的这份二进制——后端镜像升级后，用户的
持久沙盒容器还活着，新二进制 put_archive 进去了，但旧进程仍在监听同一个端口，
健康检查照样通过，新二进制永远没有机会真正跑起来。
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_browserd import (
    BROWSERD_CONTAINER_PATH,
    DockerBrowserdMixin,
)


def _mixin(**config: Any) -> DockerBrowserdMixin:
    m = DockerBrowserdMixin()
    m._config = SimpleNamespace(**config)
    m._session_id = "test-browserd-restart"
    m.CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-browserd-restart"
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

    await m._start_browserd_process(
        container, _to_thread, digest="new-digest", previous_digest="old-digest"
    )

    command = _command_of(container)
    assert f'pkill -9 -f "^{BROWSERD_CONTAINER_PATH}"' in command
    # 二进制变了，不该再靠健康检查决定是否跳过重启（appmirrord 同款，见
    # tests/test_appmirrord_ensure.py 同名断言注释）；nohup 之后允许出现 curl，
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
    m = _mixin()
    container = _container()

    await m._start_browserd_process(
        container, _to_thread, digest="new-digest", previous_digest=None
    )

    command = _command_of(container)
    assert f'pkill -9 -f "^{BROWSERD_CONTAINER_PATH}"' in command


@pytest.mark.asyncio
async def test_keeps_idempotent_health_check_when_digest_unchanged() -> None:
    """二进制没变时保持原来的幂等行为——不该每次都打断用户正在用的浏览器
    镜像会话，只在探测不到健康响应时才真正起一个新的。"""
    m = _mixin()
    container = _container()

    await m._start_browserd_process(
        container, _to_thread, digest="same-digest", previous_digest="same-digest"
    )

    command = _command_of(container)
    assert "pkill" not in command
    assert "curl" in command and "health" in command


def test_restart_command_gives_process_a_chance_to_finalize_recording_before_force_kill(
    tmp_path: Path,
) -> None:
    """真实验证 SIGTERM 优先于 SIGKILL 这条改动本身有意义（Codex review 指出，
    appmirrord 同款见 tests/test_appmirrord_ensure.py 同名测试）：browserd
    收到 SIGTERM 时会先封盘正在跑的录制再退出（见 browserd/main.go
    recordShutdownHook）——不满足于命令字符串里 SIGTERM 出现在 SIGKILL 之前，
    这里真的起一个会 trap SIGTERM、写一个"已封盘"标记文件再退出的假进程，
    验证只发 SIGTERM 就足够让它优雅退出、标记文件被写出来了，全程不需要用到
    SIGKILL 兜底。
    """
    # 用 exec -a 让假进程的 argv[0]/cmdline 首段匹配 fake_binary 路径（同
    # tests/test_appmirrord_ensure.py 同名测试头注释：shebang 脚本直接 exec
    # 时 cmdline 是"/bin/sh <脚本路径>"，路径不在开头，`^` 锚定匹配不上）。
    fake_binary = tmp_path / "fake-browserd-graceful"
    fake_binary.write_text(
        "#!/bin/sh\n"
        f'trap \'touch "{tmp_path}/recording-finalized"; exit 0\' TERM\n'
        "while true; do sleep 0.05; done\n"
    )
    fake_binary.chmod(0o755)

    restart_command = (
        f'pkill -f "^{fake_binary}" >/dev/null 2>&1; '
        f'for i in $(seq 1 10); do pgrep -f "^{fake_binary}" '
        f'>/dev/null 2>&1 || break; sleep 0.1; done; '
        f'pkill -9 -f "^{fake_binary}" >/dev/null 2>&1; '
        f'for i in $(seq 1 10); do pgrep -f "^{fake_binary}" '
        f">/dev/null 2>&1 || break; sleep 0.1; done"
    )

    old_proc = subprocess.Popen(
        ["bash", "-c", f'exec -a "{fake_binary}" bash "{fake_binary}"']
    )
    try:
        time.sleep(0.2)
        assert old_proc.poll() is None, "假进程应该先正常启动"

        result = subprocess.run(
            ["sh", "-c", restart_command], capture_output=True, text=True, timeout=5
        )
        assert result.returncode == 0

        marker = tmp_path / "recording-finalized"
        assert marker.exists(), (
            "进程 trap 了 SIGTERM 并会自己封盘退出，只发 SIGTERM 就该等到它"
            "自己写出封盘标记，不该直接跳到 SIGKILL 把它粗暴杀掉——那样正在"
            "录制的帧会随临时目录一起消失，标记文件也永远不会被写出来"
        )
    finally:
        if old_proc.poll() is None:
            old_proc.kill()
            old_proc.wait(timeout=5)


def test_restart_command_force_kills_process_that_ignores_sigterm(
    tmp_path: Path,
) -> None:
    """跟上一条对称的兜底路径：进程完全不理会 SIGTERM（可能是旧版本 browserd，
    还没有 recordShutdownHook；也可能是卡死在 ffmpeg 封盘的过程中）时，不能
    永远等下去——预算耗尽后必须补一次真正的 SIGKILL，确保重启流程本身不会被
    一个拒不退出的旧进程卡住。
    """
    fake_binary = tmp_path / "fake-browserd-stubborn"
    fake_binary.write_text(
        "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 0.05; done\n"
    )
    fake_binary.chmod(0o755)

    restart_command = (
        f'pkill -f "^{fake_binary}" >/dev/null 2>&1; '
        # 测试环境不用真等 browserd 那边 8 秒的预算，缩短成几轮就够验证
        # "等了几轮还活着→兜底 SIGKILL"这条路径本身，不是在测具体等多久。
        f'for i in $(seq 1 3); do pgrep -f "^{fake_binary}" '
        f'>/dev/null 2>&1 || break; sleep 0.1; done; '
        f'pkill -9 -f "^{fake_binary}" >/dev/null 2>&1; '
        f'for i in $(seq 1 10); do pgrep -f "^{fake_binary}" '
        f">/dev/null 2>&1 || break; sleep 0.1; done"
    )

    old_proc = subprocess.Popen(
        ["bash", "-c", f'exec -a "{fake_binary}" bash "{fake_binary}"']
    )
    try:
        time.sleep(0.2)
        assert old_proc.poll() is None, "假进程应该先正常启动"

        subprocess.run(
            ["sh", "-c", restart_command], capture_output=True, text=True, timeout=5
        )

        time.sleep(0.2)
        assert old_proc.poll() is not None, (
            "进程忽略 SIGTERM 时，兜底的 SIGKILL 应该最终还是把它杀掉，"
            "不能让重启流程被一个拒不退出的旧进程卡住"
        )
    finally:
        if old_proc.poll() is None:
            old_proc.kill()
            old_proc.wait(timeout=5)


def test_restart_command_does_not_kill_its_own_invoking_shell(tmp_path: Path) -> None:
    """appmirrord 同款坑，见 tests/test_appmirrord_ensure.py 的同名测试头注释：
    这条 command 字符串整体是当 sh -lc 的参数传下去的，调用者 sh 自己的完整
    命令行里也字面包含了 BROWSERD_CONTAINER_PATH 这个路径，pkill -f 不加锚定
    会连它自己也杀掉。真的起一个模拟旧进程、把生成的命令交给真实 sh -c 执行
    验证：调用者活着跑完、旧进程被杀掉。
    """
    fake_binary = tmp_path / "fake-browserd-target"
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


def test_restart_command_reports_failure_when_new_process_never_becomes_healthy(
    tmp_path: Path,
) -> None:
    """appmirrord 同款回归（见 tests/test_appmirrord_ensure.py 同名测试）：
    pkill 只发信号，不等旧进程真正退出、让出端口，紧跟着起的新进程可能撞上
    EADDRINUSE 秒退——旧实现的 nohup 后台起是"发射后不管"。真的用假的
    curl/目标二进制跑一遍真实 sh -c，验证新进程一直探测不健康时，这条命令
    最终应该以非零退出码结束。"""
    fake_curl = tmp_path / "curl"
    fake_curl.write_text("#!/bin/sh\nexit 1\n")
    fake_curl.chmod(0o755)

    fake_bin = tmp_path / "fake-browserd"
    fake_bin.write_text("#!/bin/sh\nexit 1\n")
    fake_bin.chmod(0o755)

    command = (
        f'pkill -9 -f "^{fake_bin}" >/dev/null 2>&1; '
        f'for i in $(seq 1 3); do pgrep -f "^{fake_bin}" >/dev/null 2>&1 || break; sleep 0.02; done; '
        f"(nohup {fake_bin} >/dev/null 2>&1 </dev/null &); "
        "for i in $(seq 1 3); do curl -sf -m 1 http://127.0.0.1:9223/health "
        ">/dev/null 2>&1 && exit 0; sleep 0.02; done; exit 1"
    )
    result = subprocess.run(
        ["sh", "-c", command],
        capture_output=True,
        text=True,
        timeout=5,
        env={"PATH": f"{tmp_path}:{os.environ['PATH']}"},
    )
    assert result.returncode == 1, (
        f"新进程一直探测不健康时，这条命令应该报告失败，实际 returncode="
        f"{result.returncode} stderr={result.stderr!r}"
    )


def test_restart_command_reports_success_once_new_process_becomes_healthy(
    tmp_path: Path,
) -> None:
    """跟上一条测试对称：新进程需要几次轮询才探通健康检查时，最终应该报告
    成功，不能因为第一次没探通就放弃。"""
    call_count_file = tmp_path / "curl-call-count"
    fake_curl = tmp_path / "curl"
    fake_curl.write_text(
        f"""#!/bin/sh
n=$(cat "{call_count_file}" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "{call_count_file}"
if [ "$n" -ge 2 ]; then exit 0; else exit 1; fi
"""
    )
    fake_curl.chmod(0o755)

    fake_bin = tmp_path / "fake-browserd"
    fake_bin.write_text("#!/bin/sh\nsleep 300\n")
    fake_bin.chmod(0o755)

    command = (
        f'pkill -9 -f "^{fake_bin}" >/dev/null 2>&1; '
        f'for i in $(seq 1 3); do pgrep -f "^{fake_bin}" >/dev/null 2>&1 || break; sleep 0.02; done; '
        f"(nohup {fake_bin} >/dev/null 2>&1 </dev/null &); "
        "for i in $(seq 1 5); do curl -sf -m 1 http://127.0.0.1:9223/health "
        ">/dev/null 2>&1 && exit 0; sleep 0.02; done; exit 1"
    )
    try:
        result = subprocess.run(
            ["sh", "-c", command],
            capture_output=True,
            text=True,
            timeout=5,
            env={"PATH": f"{tmp_path}:{os.environ['PATH']}"},
        )
        assert result.returncode == 0, (
            f"新进程最终探通健康检查后，这条命令应该报告成功，实际 returncode="
            f"{result.returncode} stderr={result.stderr!r}"
        )
    finally:
        subprocess.run(["pkill", "-9", "-f", str(fake_bin)], check=False)


@pytest.mark.asyncio
async def test_read_binary_digest_returns_none_when_binary_absent() -> None:
    """全新容器里还没有这份二进制——sha256sum 报错，按"读不到"处理，不抛异常
    阻断整个 _ensure_browserd 流程。"""
    m = _mixin()

    def exec_run(**kwargs: Any) -> Any:
        return SimpleNamespace(exit_code=1, output=b"sha256sum: No such file\n")

    container = SimpleNamespace(exec_run=exec_run)
    digest = await m._read_browserd_binary_digest(container, _to_thread)
    assert digest is None


@pytest.mark.asyncio
async def test_read_binary_digest_hashes_the_real_bytes() -> None:
    """摘要必须来自二进制本身，不能来自沙盒里的标记文件——沙盒里的东西是
    agent 能写的，标记可以伪造，真实字节不行。"""
    m = _mixin()
    digest_value = "b" * 64

    def exec_run(**kwargs: Any) -> Any:
        command = kwargs["cmd"][-1]
        assert "sha256sum" in command
        assert BROWSERD_CONTAINER_PATH in command
        assert ".sha256" not in command, "不得回退到读标记文件"
        return SimpleNamespace(
            exit_code=0,
            output=f"755 {digest_value} {BROWSERD_CONTAINER_PATH}\n".encode(),
        )

    container = SimpleNamespace(exec_run=exec_run)
    digest = await m._read_browserd_binary_digest(container, _to_thread)
    assert digest == digest_value


@pytest.mark.asyncio
async def test_inject_binary_returns_sha256_of_source_content(tmp_path: Path) -> None:
    m = _mixin()
    source = tmp_path / "blade-browserd"
    payload = b"fake browserd binary content"
    source.write_bytes(payload)
    expected = hashlib.sha256(payload).hexdigest()

    put_calls: list[bytes] = []

    def put_archive(path: str, data: bytes) -> bool:
        assert path == "/usr/local/bin"
        put_calls.append(data)
        return True

    container = SimpleNamespace(put_archive=put_archive)
    digest = await m._inject_browserd_binary(container, source, _to_thread)
    assert digest == expected
    assert len(put_calls) == 1
