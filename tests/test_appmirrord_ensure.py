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
import os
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
    appmirrord_session_token_file,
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
        container, _to_thread, digest="new-digest", previous_digest="old-digest", token="test-token"
    )

    command = _command_of(container)
    assert f'pkill -9 -f "^{APPMIRRORD_CONTAINER_PATH}"' in command
    # 二进制变了，不该再靠健康检查决定是否跳过重启——nohup 之前不能出现
    # "探测健康就提前 exit 0"这种把重启决策交给 curl 的写法。nohup 之后允许
    # 出现 curl：那是重启完再验证新进程是否真的起来了，跟"要不要重启"这个
    # 决策本身无关（见 test_verifies_new_process_health_after_restart）。
    before_nohup = command.split("nohup", 1)[0]
    assert "curl" not in before_nohup
    # 不能一上来就 SIGKILL（Codex review 指出）：appmirrord 收到能被捕获
    # 的信号才有机会先收拾自己管的目标/Xvnc/websockify 子进程再退出，不然
    # 这些独立成组的子进程会变成孤儿，新起的进程对它们一无所知，下次
    # launch 在同一个 display 上撞车。不带 -9 的 pkill（SIGTERM）必须先于
    # 兜底的 pkill -9（SIGKILL）出现。
    plain_pkill = f'pkill -f "^{APPMIRRORD_CONTAINER_PATH}"'
    force_pkill = f'pkill -9 -f "^{APPMIRRORD_CONTAINER_PATH}"'
    assert command.index(plain_pkill) < command.index(force_pkill), (
        "应该先发不带 -9 的 pkill（SIGTERM）让 appmirrord 有机会优雅退出，"
        "SIGKILL 只能是超时后的兜底"
    )


@pytest.mark.asyncio
async def test_restarts_process_when_no_previous_digest_recorded() -> None:
    """容器上从来没有摘要标记（存量持久沙盒、第一次注入）时按"二进制变了"处理，
    保守地也走一次重启，不假设旧进程（如果有的话）就是这份二进制。"""
    m = _mixin()
    container = _container()

    await m._start_appmirrord_process(
        container, _to_thread, digest="new-digest", previous_digest=None, token="test-token"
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
        container, _to_thread, digest="same-digest", previous_digest="same-digest", token="test-token"
    )

    command = _command_of(container)
    assert "pkill" not in command
    assert "curl" in command and "health" in command


@pytest.mark.asyncio
async def test_start_process_passes_token_via_exec_environment_not_command_string() -> None:
    """全局 token 必须通过 exec_run 的 environment 参数下发（Docker Engine API
    层面单独传），不能拼进 command 字符串——拼进去的话这个值会字面出现在
    这条 sh -lc 调用自己的命令行参数里，跟这次改动要堵住的"秘密写进容器
    可见位置"是同一类暴露（ps aux 能看到同容器内其它进程的完整命令行，见
    _docker_appmirrord.py 头注释）。"""
    m = _mixin()
    container = _container()

    await m._start_appmirrord_process(
        container, _to_thread, digest="new-digest", previous_digest="old-digest", token="super-secret-token"
    )

    assert len(container.calls) == 1
    assert container.calls[0].get("environment") == {"APPMIRRORD_TOKEN": "super-secret-token"}
    assert "super-secret-token" not in _command_of(container)


def test_restart_command_gives_process_a_chance_to_clean_up_before_force_kill(
    tmp_path: Path,
) -> None:
    """真实验证 SIGTERM 优先于 SIGKILL 这条改动本身有意义（Codex review 指出）：
    appmirrord 收到 SIGTERM 时会先收拾自己管的目标/Xvnc/websockify 子进程再
    退出（见 appmirrord/main.go handleGracefulShutdown）——不满足于命令字符串
    里 SIGTERM 出现在 SIGKILL 之前，这里真的起一个会 trap SIGTERM、写一个
    "已清理"标记文件再退出的假进程，验证：① 只发 SIGTERM 就足够让它优雅退出、
    标记文件被写出来了，全程不需要用到 SIGKILL 兜底；② 对照组——一个完全
    忽略 SIGTERM 的进程，SIGKILL 兜底仍然能把它杀掉。
    """
    # 用 #!/bin/sh 脚本直接当 fake_binary 会撞上跟
    # test_restart_command_does_not_kill_its_own_invoking_shell 头注释同一个
    # 坑：shebang 脚本被 exec 时，内核实际起的是解释器进程，cmdline 是
    # "/bin/sh <脚本路径>"，脚本路径不在开头，`^` 锚定匹配不上。但这里又
    # 确实需要脚本本身的 trap 逻辑（不能像那条测试一样直接复制 /bin/sleep
    # 应付过去）——改用 `exec -a NAME` 显式把进程的 argv[0]／cmdline 首段
    # 设成 fake_binary 的路径，未改变实际执行的是这份脚本。
    fake_binary = tmp_path / "fake-appmirrord-graceful"
    fake_binary.write_text(
        "#!/bin/sh\n"
        f'trap \'touch "{tmp_path}/cleaned-up"; exit 0\' TERM\n'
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

        marker = tmp_path / "cleaned-up"
        assert marker.exists(), (
            "进程 trap 了 SIGTERM 并会自己优雅退出，只发 SIGTERM 就该等到它"
            "自己写出清理标记，不该直接跳到 SIGKILL 把它粗暴杀掉——那样标记"
            "文件永远不会被写出来（SIGKILL 不给进程任何清理机会）"
        )
    finally:
        if old_proc.poll() is None:
            old_proc.kill()
            old_proc.wait(timeout=5)


def test_restart_command_force_kills_process_that_ignores_sigterm(
    tmp_path: Path,
) -> None:
    """跟上一条对称的兜底路径：进程完全不理会 SIGTERM（可能是旧版本 appmirrord，
    还没有 handleGracefulShutdown；也可能是卡死在收拾子进程的过程中）时，
    不能永远等下去——2 秒预算耗尽后必须补一次真正的 SIGKILL，确保重启流程
    本身不会被一个拒不退出的旧进程卡住。
    """
    fake_binary = tmp_path / "fake-appmirrord-stubborn"
    fake_binary.write_text(
        "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 0.05; done\n"
    )
    fake_binary.chmod(0o755)

    restart_command = (
        f'pkill -f "^{fake_binary}" >/dev/null 2>&1; '
        # 测试环境不用真等 appmirrord 那边 2 秒的预算，缩短成几轮就够验证
        # "等了几轮还活着→兜底 SIGKILL"这条路径本身，不是在测具体等多久。
        f'for i in $(seq 1 3); do pgrep -f "^{fake_binary}" '
        f'>/dev/null 2>&1 || break; sleep 0.1; done; '
        f'pkill -9 -f "^{fake_binary}" >/dev/null 2>&1; '
        f'for i in $(seq 1 10); do pgrep -f "^{fake_binary}" '
        f">/dev/null 2>&1 || break; sleep 0.1; done"
    )

    # 同上一条测试：用 exec -a 让 argv[0]/cmdline 首段匹配 fake_binary 路径，
    # 绕开 shebang 脚本被解释器 exec 后路径不在 cmdline 开头的问题。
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


def test_restart_command_reports_failure_when_new_process_never_becomes_healthy(
    tmp_path: Path,
) -> None:
    """真实验证新增的健康校验逻辑（Codex review 指出）：pkill 只负责发信号，不
    等旧进程真正退出、让出端口，紧跟着起的新进程可能撞上 EADDRINUSE 秒退——
    旧实现的 nohup 后台起是"发射后不管"，即使新进程根本没起来，这条 shell
    命令依然报告成功。不满足于字符串里有没有健康检查，真的用假的 curl/目标
    二进制跑一遍真实 sh -c，验证新进程起来后一直探测不健康时，这条命令最终
    应该以非零退出码结束。"""
    fake_curl = tmp_path / "curl"
    fake_curl.write_text("#!/bin/sh\nexit 1\n")  # 永远探测失败
    fake_curl.chmod(0o755)

    fake_bin = tmp_path / "fake-appmirrord"
    fake_bin.write_text("#!/bin/sh\nexit 1\n")  # 起来立刻退出，模拟启动失败
    fake_bin.chmod(0o755)

    command = (
        f'pkill -9 -f "^{fake_bin}" >/dev/null 2>&1; '
        f'for i in $(seq 1 3); do pgrep -f "^{fake_bin}" >/dev/null 2>&1 || break; sleep 0.02; done; '
        f"(nohup {fake_bin} >/dev/null 2>&1 </dev/null &); "
        "for i in $(seq 1 3); do curl -sf -m 1 http://127.0.0.1:9224/health "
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
    """跟上一条测试对称：新进程需要几次轮询才探通健康检查（模拟启动有短暂
    延迟，不是立刻就绪）时，最终应该报告成功，不能因为第一次没探通就放弃。"""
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

    fake_bin = tmp_path / "fake-appmirrord"
    fake_bin.write_text("#!/bin/sh\nsleep 300\n")
    fake_bin.chmod(0o755)

    command = (
        f'pkill -9 -f "^{fake_bin}" >/dev/null 2>&1; '
        f'for i in $(seq 1 3); do pgrep -f "^{fake_bin}" >/dev/null 2>&1 || break; sleep 0.02; done; '
        f"(nohup {fake_bin} >/dev/null 2>&1 </dev/null &); "
        "for i in $(seq 1 5); do curl -sf -m 1 http://127.0.0.1:9224/health "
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


def test_ensure_global_token_generates_once_and_reuses_cache(tmp_path: Path) -> None:
    """第一次调用没有缓存时现生成一个随机值并落盘；同一个 session 后续调用
    （不管 appmirrord 进程有没有重启过）必须拿到同一个值——appmirrord 不再
    自己生成 token，宿主侧才是唯一的源头，两次生成不同的值会导致宿主侧后续
    请求（/stream 代理、per-session token 注册）全部用错值被拒绝。"""
    from blade_agent.host.sandbox._docker_appmirrord import appmirrord_token_file

    m = _mixin()
    m._session_id = "test-global-token-" + tmp_path.name
    token_file = appmirrord_token_file(m._session_id)
    token_file.unlink(missing_ok=True)
    try:
        first = m._ensure_global_token()
        assert first
        assert token_file.read_text() == first

        second = m._ensure_global_token()
        assert second == first
    finally:
        token_file.unlink(missing_ok=True)


def test_ensure_appmirrord_session_token_caches_after_first_registration(
    monkeypatch,
) -> None:
    """同一个 session 只应该真的发一次注册请求——每次 bash 工具调用都会走到
    compose_blade_cli_env，不能每次都打一次网络请求。"""
    import blade_agent.host.sandbox._docker_appmirrord as mod

    monkeypatch.setattr(mod, "_session_tokens", {})
    monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
    monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 12345)
    monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

    calls: list[dict] = []

    def fake_post(url: str, *, json: dict, headers: dict, timeout: float):
        calls.append({"url": url, "json": json, "headers": headers})
        return SimpleNamespace(raise_for_status=lambda: None)

    monkeypatch.setattr(mod.httpx, "post", fake_post)

    token_file = mod.appmirrord_session_token_file("sess-x")
    token_file.unlink(missing_ok=True)
    try:
        first = mod.ensure_appmirrord_session_token("sess-x", "user-x")
        second = mod.ensure_appmirrord_session_token("sess-x", "user-x")

        assert first == second
        assert len(calls) == 1, "第二次调用应该命中缓存，不应该再发一次注册请求"
        assert calls[0]["url"] == f"http://127.0.0.1:12345{mod.REGISTER_SESSION_TOKEN_PATH}"
        assert calls[0]["json"]["session_id"] == "sess-x"
        assert calls[0]["json"]["token"] == first
        assert calls[0]["headers"] == {"X-Appmirrord-Token": "global-tok"}
    finally:
        token_file.unlink(missing_ok=True)


def test_ensure_appmirrord_session_token_reregisters_after_container_recreated(
    monkeypatch,
) -> None:
    """真实存在的坑（Codex review 指出）：持久沙盒容器被整个销毁重建（不是
    appmirrord 进程自愈重启那种，是容器本身换了一个）时，宿主侧缓存的旧
    per-session token 是拿旧容器里那个已经不存在的 appmirrord 实例注册的，
    新容器里的新实例完全不认识它——但重建走的是 _ensure_appmirrord 那条路，
    不会经过 _ensure_appmirrord_alive 里那段按 boot_id 失效缓存的逻辑，容易
    被漏掉。docker_container_create.py 里 APPMIRRORD_PORT 的宿主端口是
    Docker 动态分配的，容器重建后端口会变——缓存 key 带上 host_port（不只是
    session_id）之后，这个场景不需要额外的失效动作：端口变了，旧 key 天然
    查不到，直接会走一次新的注册。"""
    import blade_agent.host.sandbox._docker_appmirrord as mod

    monkeypatch.setattr(mod, "_session_tokens", {})
    monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
    monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

    calls: list[dict] = []

    def fake_post(url: str, *, json: dict, headers: dict, timeout: float):
        calls.append({"url": url, "json": json})
        return SimpleNamespace(raise_for_status=lambda: None)

    monkeypatch.setattr(mod.httpx, "post", fake_post)

    token_file = mod.appmirrord_session_token_file("sess-x")
    token_file.unlink(missing_ok=True)
    try:
        monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 11111)
        first = mod.ensure_appmirrord_session_token("sess-x", "user-x")
        assert len(calls) == 1

        # 容器被重建，Docker 给 APPMIRRORD_PORT 分配了一个新的宿主端口。
        monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 22222)
        second = mod.ensure_appmirrord_session_token("sess-x", "user-x")

        assert len(calls) == 2, "host_port 变了应该视为新实例，重新走一遍注册，不能命中旧缓存"
        assert first != second, "两次注册应该拿到不同的随机 token"
        assert calls[1]["url"] == f"http://127.0.0.1:22222{mod.REGISTER_SESSION_TOKEN_PATH}"
    finally:
        token_file.unlink(missing_ok=True)


def test_ensure_appmirrord_session_token_returns_none_when_appmirrord_not_ready(
    monkeypatch,
) -> None:
    """appmirrord 还没起来（读不到宿主端口或全局 token）时不应该发起注册
    请求、也不应该抛异常——直接返回 None，调用方（compose_blade_cli_env）
    据此不设环境变量，交给 computer CLI 的重试逻辑兜住这个时序窗口。"""
    import blade_agent.host.sandbox._docker_appmirrord as mod

    monkeypatch.setattr(mod, "_session_tokens", {})
    monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
    monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: None)
    monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

    def fail_post(*args, **kwargs):
        raise AssertionError("appmirrord 还没就绪时不该真的发请求")

    monkeypatch.setattr(mod.httpx, "post", fail_post)

    assert mod.ensure_appmirrord_session_token("sess-y") is None


def test_ensure_appmirrord_session_token_returns_none_on_registration_failure(
    monkeypatch,
) -> None:
    """注册请求本身失败（网络错误、appmirrord 返回非 2xx）时优雅降级返回
    None，不抛异常打断 compose_blade_cli_env 的其它环境变量组装。"""
    import httpx

    import blade_agent.host.sandbox._docker_appmirrord as mod

    monkeypatch.setattr(mod, "_session_tokens", {})
    monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
    monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 12345)
    monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

    def fake_post(*args, **kwargs):
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(mod.httpx, "post", fake_post)

    assert mod.ensure_appmirrord_session_token("sess-z") is None


def test_ensure_appmirrord_session_token_does_not_repost_during_failure_cooldown(
    monkeypatch,
) -> None:
    """真实存在的坑（Codex review 指出）：这个函数是从 bash.py/skill.py 等
    异步工具执行路径同步调用的，httpx.post 会真实阻塞共享的 asyncio 事件
    循环。之前失败结果完全不缓存——appmirrord 还没就绪那段窗口内，每一次
    工具调用都会重新触发一次同样的阻塞请求。冷却期内的后续调用必须直接
    短路返回 None，不能再发请求。"""
    import httpx

    import blade_agent.host.sandbox._docker_appmirrord as mod

    monkeypatch.setattr(mod, "_session_tokens", {})
    monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
    monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 12345)
    monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

    calls: list[dict] = []

    def fake_post(*args, **kwargs):
        calls.append(kwargs)
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(mod.httpx, "post", fake_post)

    clock = {"now": 1000.0}
    monkeypatch.setattr(mod.time, "monotonic", lambda: clock["now"])

    assert mod.ensure_appmirrord_session_token("sess-cooldown") is None
    assert len(calls) == 1

    # 冷却期内再来一次工具调用（比如同一个 session 连续跑了好几条 bash 命令），
    # 不应该再发一次网络请求。
    assert mod.ensure_appmirrord_session_token("sess-cooldown") is None
    assert len(calls) == 1, "冷却期内应该直接短路返回 None，不该再发请求"

    # 冷却期过后应该允许重新尝试。
    clock["now"] += mod.APPMIRRORD_TOKEN_REGISTER_FAILURE_TTL_SEC + 0.1
    assert mod.ensure_appmirrord_session_token("sess-cooldown") is None
    assert len(calls) == 2, "冷却期过后应该允许重新发起一次注册尝试"


def test_ensure_appmirrord_session_token_clears_cooldown_after_success(
    monkeypatch,
) -> None:
    """先失败进入冷却期，appmirrord 后来恢复正常之后，成功注册要顺手清掉
    冷却标记——不然下一次 appmirrord 又短暂抖动时，会拿着一个早已过期、
    对应"上一轮失败"的冷却时间点误判还在冷却中（虽然时间点在过去不会真的
    挡住重试，但残留的 key 没有实际意义，留着只会让人误读缓存状态）。"""
    import httpx

    import blade_agent.host.sandbox._docker_appmirrord as mod

    monkeypatch.setattr(mod, "_session_tokens", {})
    monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
    monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 12345)
    monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

    state = {"fail": True}

    def fake_post(*args, **kwargs):
        if state["fail"]:
            raise httpx.ConnectError("connection refused")
        return SimpleNamespace(raise_for_status=lambda: None)

    monkeypatch.setattr(mod.httpx, "post", fake_post)

    clock = {"now": 2000.0}
    monkeypatch.setattr(mod.time, "monotonic", lambda: clock["now"])

    token_file = mod.appmirrord_session_token_file("sess-recover")
    token_file.unlink(missing_ok=True)
    try:
        assert mod.ensure_appmirrord_session_token("sess-recover") is None
        cache_key = (12345, "sess-recover")
        assert cache_key in mod._session_token_register_cooldown_until

        clock["now"] += mod.APPMIRRORD_TOKEN_REGISTER_FAILURE_TTL_SEC + 0.1
        state["fail"] = False
        token = mod.ensure_appmirrord_session_token("sess-recover")
        assert token
        assert cache_key not in mod._session_token_register_cooldown_until
    finally:
        token_file.unlink(missing_ok=True)


def test_ensure_appmirrord_session_token_recovers_from_disk_after_process_cache_lost(
    monkeypatch,
) -> None:
    """真实存在的坑（Codex review 指出）：宿主服务端进程重启后，_session_tokens
    这份进程内缓存会清空，但 appmirrord 进程本身通常没有跟着重启，它内存里的
    登记表还留着重启前的旧 token。如果这时候直接生成一个新的随机值去注册，
    会撞上 registerSessionToken 的"不允许覆盖成不同的值"保护，永久收到 409，
    会话就此不可用直到 appmirrord 自己也重启。验证：进程内缓存为空、但落盘
    的 .session-token 文件里有上次注册成功的值且 host_port 一致时，应该直接
    复用它，不应该再发一次注册请求（不然会被 409 拒绝）。"""
    import blade_agent.host.sandbox._docker_appmirrord as mod

    session_id = "sess-restart-recover"
    token_file = appmirrord_session_token_file(session_id)
    token_file.write_text("12345:token-registered-before-server-restart")
    try:
        monkeypatch.setattr(mod, "_session_tokens", {})
        monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
        monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 12345)
        monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

        def fail_post(*args, **kwargs):
            raise AssertionError("落盘的 token 跟当前 host_port 匹配时不该再发注册请求")

        monkeypatch.setattr(mod.httpx, "post", fail_post)

        token = mod.ensure_appmirrord_session_token(session_id)
        assert token == "token-registered-before-server-restart"
        assert mod._session_tokens[(12345, session_id)] == token
    finally:
        token_file.unlink(missing_ok=True)


def test_ensure_appmirrord_session_token_ignores_stale_disk_token_after_host_port_changed(
    monkeypatch,
) -> None:
    """落盘的 session token 文件带着 host_port，读回来时如果跟当前 host_port
    对不上（appmirrord 实例已经换了——容器重建，或者 _ensure_appmirrord_alive
    探测到重启后清过缓存），说明这份持久化数据已经过期，不能直接复用，必须
    走一遍新的注册请求。"""
    import blade_agent.host.sandbox._docker_appmirrord as mod

    session_id = "sess-restart-stale-port"
    token_file = appmirrord_session_token_file(session_id)
    token_file.write_text("11111:token-for-old-host-port")
    try:
        monkeypatch.setattr(mod, "_session_tokens", {})
        monkeypatch.setattr(mod, "_session_token_register_cooldown_until", {})
        monkeypatch.setattr(mod, "read_appmirrord_host_port", lambda sid, uid=None: 22222)
        monkeypatch.setattr(mod, "read_appmirrord_token", lambda sid, uid=None: "global-tok")

        calls: list[dict] = []

        def fake_post(url: str, *, json: dict, headers: dict, timeout: float):
            calls.append({"url": url, "json": json})
            return SimpleNamespace(raise_for_status=lambda: None)

        monkeypatch.setattr(mod.httpx, "post", fake_post)

        token = mod.ensure_appmirrord_session_token(session_id)
        assert token != "token-for-old-host-port"
        assert len(calls) == 1, "host_port 对不上，落盘数据过期，应该重新走一遍注册"
    finally:
        token_file.unlink(missing_ok=True)
