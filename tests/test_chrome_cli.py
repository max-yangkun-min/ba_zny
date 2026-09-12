"""chrome CLI（WP5 LLM 操作通道）的针对性测试。

重点守：① 脚本語法有效且 help/未知动词不依赖 playwright（快路径，沙盒外也能跑）；
② 注入函数把脚本以 0755 打进 /usr/local/bin；③ 脚本源码可被解析定位。
真实驱动（goto/click/断言）在沙盒内对着共享 Chrome 端到端验证，不在单测覆盖。
"""

from __future__ import annotations

import io
import py_compile
import re
import subprocess
import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox._docker_browserd import DockerBrowserdMixin
from blade_agent.host.sandbox._docker_helpers import default_chrome_cli_script_path

CHROME_CLI = default_chrome_cli_script_path()


def test_chrome_cli_script_resolvable() -> None:
    assert CHROME_CLI is not None and CHROME_CLI.is_file()
    assert CHROME_CLI.name == "chrome"


def test_chrome_cli_compiles() -> None:
    assert CHROME_CLI is not None
    py_compile.compile(str(CHROME_CLI), doraise=True)


def test_chrome_cli_help_needs_no_playwright() -> None:
    # help 是快路径：不 import playwright（后端开发机可能没装），必须秒回
    result = subprocess.run(
        [sys.executable, str(CHROME_CLI), "help"],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0
    assert "chrome goto" in result.stdout


def test_chrome_cli_unknown_verb_fails_fast() -> None:
    result = subprocess.run(
        [sys.executable, str(CHROME_CLI), "frobnicate"],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 1
    assert "未知命令" in result.stderr


@pytest.mark.asyncio
async def test_inject_chrome_cli_puts_executable() -> None:
    m = DockerBrowserdMixin()
    m._config = SimpleNamespace()
    m._session_id = "test-wp5"
    captured: dict[str, Any] = {}

    def put_archive(path: str, data: bytes) -> bool:
        captured["path"] = path
        captured["data"] = data
        return True

    async def to_thread(fn: Any, *args: Any, **kwargs: Any) -> Any:
        return fn(*args, **kwargs)

    container = SimpleNamespace(put_archive=put_archive)
    await m._inject_chrome_cli(container, to_thread)  # type: ignore[arg-type]

    assert captured["path"] == "/usr/local/bin"
    with tarfile.open(fileobj=io.BytesIO(captured["data"])) as tar:
        member = tar.getmember("chrome")
        assert member.mode & 0o111, "chrome 必须可执行"
        extracted = tar.extractfile(member)
        assert extracted is not None
        content = extracted.read()
    assert CHROME_CLI is not None
    assert content == Path(CHROME_CLI).read_bytes()


def _run_snippet(
    code: str, session: str | None, extra_env: dict[str, str] | None = None
) -> str:
    """在子进程里以给定 BLADE_SESSION_ID 环境加载 chrome 脚本并执行断言代码。"""
    import os

    env = dict(os.environ)
    env.pop("BLADE_CHROME_SOCK", None)
    if session is None:
        env.pop("BLADE_SESSION_ID", None)
    else:
        env["BLADE_SESSION_ID"] = session
    if extra_env:
        env.update(extra_env)
    loader = (
        "import importlib.util, importlib.machinery, sys; "
        f"spec = importlib.util.spec_from_file_location('chrome_cli', {str(CHROME_CLI)!r}, "
        "loader=importlib.machinery.SourceFileLoader('chrome_cli', "
        f"{str(CHROME_CLI)!r})); "
        "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
    ) + code
    result = subprocess.run(
        [sys.executable, "-c", loader],
        capture_output=True,
        text=True,
        timeout=15,
        env=env,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def test_chrome_cli_daemon_socket_is_per_session() -> None:
    """会话隔离：daemon socket 按 BLADE_SESSION_ID 区分，并发会话不共享 daemon。"""
    sock_a = _run_snippet("print(m.SOCK_PATH)", "2026-0715-aaaa")
    sock_b = _run_snippet("print(m.SOCK_PATH)", "2026-0715-bbbb")
    sock_none = _run_snippet("print(m.SOCK_PATH)", None)
    assert sock_a != sock_b
    assert "2026-0715-aaaa" in sock_a
    assert sock_none == "/tmp/blade-chrome-cli.sock"  # 无会话环境退化为旧路径


def test_chrome_cli_session_query_escapes() -> None:
    """session 查询串转义特殊字符（会话号进 URL query）。"""
    out = _run_snippet("print(m._session_query())", "s p/ace&x")
    assert out == "?session=s%20p%2Face%26x"


def test_chrome_cli_reload_verb_registered() -> None:
    """reload 是一等动词：出错先刷新当前页，不靠 goto 兜底。"""
    out = _run_snippet("print('reload' in m.VERBS)", None)
    assert out == "True"


def test_chrome_cli_mark_creation_lease_fails_loud_on_error() -> None:
    """复现了 Codex review 抓到的真实 bug：mark_creation_lease() 之前请求失败时
    静默 pass，chrome new 会在没有占位租约保护的情况下继续 ctx.new_page()——
    并发的另一个会话如果正好在跑一次没带 --confirm 的 chrome shutdown（现在
    Shutdown() 优先走 CDP 优雅关闭，shutdownGuardMu 可能被占住到 browserCloseBudget
    那么久），这个刚建的新标签就可能被连带杀掉，而 agent 完全无感知。
    改成失败必须让 chrome new 报错，不能悄悄地假装安全——用一个必然连不上的端口
    验证请求失败时会抛 ChromeError，而不是吞掉异常继续往下走。
    """
    out = _run_snippet(
        "\n"
        "try:\n"
        "    m.mark_creation_lease()\n"
        "    print('no-error')\n"
        "except m.ChromeError as e:\n"
        "    print('ChromeError:' + str(e))\n",
        "test-sess",
        extra_env={"BLADE_BROWSERD": "http://127.0.0.1:1"},
    )
    assert out.startswith("ChromeError:"), f"占位租约失败时应该抛 ChromeError，got: {out}"


def test_chrome_cli_warm_browser_surfaces_browserd_health_error_reason() -> None:
    """browserd 的 /health?ensure=1 预热失败时,响应体里已经带着 ensureChrome()
    算出的具体原因（见 browserd/browser.go 的 setLastErr——OOM 冷却剩余秒数、
    profile 启动失败详情、找不到 Chrome 可执行文件等）。之前 warm_browser()
    只 close() 响应不读 body，这个原因被原地丢弃，调用方只能报一句模板化的
    "预热失败"，模型判断不出该等一等重试还是该找人处理。
    用一个假 HTTP server 模拟 browserd 返回带 error 字段的 /health 响应，
    CDP 端口（--cdp 指向必然连不上的端口 1）永远起不来，验证 warm_browser()
    把这个原因原样带出来，而不是吞掉。
    """
    import http.server
    import json as _json
    import threading

    reason_text = "Chrome 疑似刚因内存不足被系统杀死，8s 后再试（避免立刻重启又被杀）"

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - http.server 接口签名固定
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            # browserd 的 writeData()（browserd/tabs.go）永远把响应包一层
            # {"data": ...}，这里照实模拟这个信封，不能简化成扁平结构，
            # 否则测试跟真实响应形状对不上。
            self.wfile.write(_json.dumps({"data": {"alive": False, "error": reason_text}}).encode())

        def log_message(self, *args: object) -> None:  # 静音，别污染 pytest 输出
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        out = _run_snippet(
            "\n"
            # 50 次轮询 * 0.1s 的重试间隔跟本测试要验证的行为无关，patch 掉
            # 让测试不用真等 5 秒。
            "import time as _t; _t.sleep = lambda *_: None\n"
            "ok, reason = m.warm_browser('http://127.0.0.1:1')\n"
            "print(repr((ok, reason)))\n",
            "test-sess",
            extra_env={"BLADE_BROWSERD": f"http://127.0.0.1:{port}"},
        )
    finally:
        server.shutdown()
        thread.join(timeout=5)
    assert out == repr((False, reason_text)), (
        f"warm_browser() 应该把 browserd /health 报告的具体失败原因带出来，got: {out}"
    )


def test_chrome_cli_browser_for_includes_warm_browser_reason_in_chrome_error() -> None:
    """browser_for() 连不上 Chrome 又预热失败时抛出的 ChromeError，必须带上
    warm_browser() 从 browserd /health 拿到的具体原因——这条消息是直接给模型
    看的 stderr（见 ChromeError 类注释），只报模板化的"预热失败"模型完全无法
    判断是该等一等重试还是该找人处理。
    """
    out = _run_snippet(
        "\n"
        "from types import SimpleNamespace\n"
        "class FakePW:\n"
        "    def __init__(self):\n"
        "        self.chromium = SimpleNamespace(\n"
        "            connect_over_cdp=lambda *a, **k: (_ for _ in ()).throw(RuntimeError('boom'))\n"
        "        )\n"
        "s = m.Session()\n"
        "s._pw = FakePW()\n"
        "m.warm_browser = lambda cdp: (False, '找不到 Chrome 可执行文件（设 CHROME_BIN）')\n"
        "try:\n"
        "    s.browser_for('http://127.0.0.1:1')\n"
        "    print('no-error')\n"
        "except m.ChromeError as e:\n"
        "    print('ChromeError:' + str(e))\n",
        "test-sess",
        extra_env={},
    )
    assert "找不到 Chrome 可执行文件" in out, (
        f"ChromeError 消息应该包含 warm_browser() 报告的具体原因，got: {out}"
    )


def test_chrome_cli_browser_for_restarts_heartbeat_only_on_default_reconnect() -> None:
    """复现了 Codex review 在旧的基于 TTL 猜测的租约机制上来回抓到的 5 轮真实
    bug（基准值不对、跨进程环境不同步、连接断了还续约、进程被看门狗/OOM 硬杀
    导致来不及续约、连去了别的 Chrome 实例还照样续约）——本质问题是"用时间
    租约猜一条连接还活不活着"这件事本身永远会有猜错的窗口。改成结构性方案：
    daemon 每次真正(重新)连上 browserd 管的共享 Chrome 时，(重新)开一条挂在
    browserd `/cdp-clients/heartbeat` 的常驻连接，daemon 不管以什么方式死
    （正常退出/看门狗 os._exit(1)/OOM），操作系统关掉这条连接，browserd 立刻
    知道，不用再猜任何时长。见 `_restart_cdp_heartbeat` 和 browserd
    `CDPClientHeartbeat` 的注释。

    心跳必须绑定"当前这条 CDP 连接"而不是"daemon 进程"本身，否则 Chrome
    被 chrome shutdown 关掉、或者崩溃后重连，旧心跳会继续挂着掩护一个跟它
    毫无关系的新 Chrome 实例（Codex review 后续又抓到的问题）——这里只锁
    源码级不变量：① `browser_for()` 必须只在真正(重新)连上 `CDP_DEFAULT`
    的那个分支里调 `_restart_cdp_heartbeat()`（--cdp 指向别的 Chrome 实例、
    或者复用已有连接不重连的场景都不该触发）；② 旧的租约相关符号
    （`mark_cdp_client_lease`、`idle_seconds` 续约、`_ensure_cdp_heartbeat`）
    必须已经被删掉，不能残留一半新一半旧。
    """
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    browser_for_start = source.index("    def browser_for(self, cdp: str):")
    browser_for_end = source.index("    def run(self, verb, flags, pos):", browser_for_start)
    browser_for_body = source[browser_for_start:browser_for_end]

    reconnect_start = browser_for_body.index("if self._browser is None:")
    reconnect_body = browser_for_body[reconnect_start:]
    assert "if cdp == CDP_DEFAULT:" in reconnect_body, (
        f"只有真正(重新)建立连接的分支里才该判断要不要挂心跳，got:\n{reconnect_body}"
    )
    assert "self._restart_cdp_heartbeat()" in reconnect_body, (
        f"真正(重新)连上 CDP_DEFAULT 时应该调用 self._restart_cdp_heartbeat()，got:\n{reconnect_body}"
    )
    assert "mark_cdp_client_lease" not in source and "_ensure_cdp_heartbeat" not in source, (
        "旧的基于 TTL 的租约机制、以及只在 daemon 生命周期起一次的旧版心跳，都应该被彻底删掉"
    )


def test_chrome_cli_browser_for_clears_stale_browser_cdp_session_on_reconnect() -> None:
    """复现了 Codex review 抓到的真实 bug：`_all_target_infos()` 用模块级全局
    `_browser_cdp`（跟 `Session._browser_endpoint` 是完全不同的两个东西，
    只是曾经撞过名——已经改名规避这个混淆）缓存一条绑定在某个具体 `browser`
    对象上的 browser 级 CDP 会话。`browser_for()` 换端点时会关掉旧的
    `self._browser` 并连一个新的，但如果不清这个模块级缓存，`resolve_page_ids()`
    的下一次调用会拿着一条连着已关闭 browser 的会话去查 `Target.getTargets`，
    读到空结果甚至可能挂起，命令看起来就像"标签全部消失"——这是之前
    `browser_for()` 从不真的换端点重连这个旧 bug 顺带掩盖掉的一个更早就
    存在的缓存失效问题，修好那个旧 bug 之后这个才会真的暴露出来。

    验证：`browser_for()` 因为端点不匹配触发重连时，模块级 `_browser_cdp`
    会被清空。
    """
    out = _run_snippet(
        "\n"
        "class FakeBrowserConn:\n"
        "    def is_connected(self):\n"
        "        return True\n"
        "    def close(self):\n"
        "        pass\n"
        "class FakeChromium:\n"
        "    def connect_over_cdp(self, cdp, timeout=None):\n"
        "        return FakeBrowserConn()\n"
        "class FakePw:\n"
        "    def __init__(self):\n"
        "        self.chromium = FakeChromium()\n"
        "s = m.Session()\n"
        "s._pw = FakePw()\n"
        "s.browser_for('cdp-A')\n"
        "m._browser_cdp = 'fake-cached-session'\n"  # 模拟 _all_target_infos 已经缓存过一次
        "s.browser_for('cdp-B')\n"
        "print('module_browser_cdp=', m._browser_cdp)\n",
        "test-sess",
    )
    assert "module_browser_cdp= None" in out, (
        f"browser_for() 因端点变化重连时应该清掉模块级 _browser_cdp 缓存，got: {out}"
    )


def test_chrome_cli_browser_for_invalidates_heartbeat_when_leaving_default_endpoint() -> None:
    """复现了 Codex review 抓到的真实 bug：daemon 先连了共享 Chrome（心跳
    generation 变成 1），后面一条命令换成 `--cdp <私有实例>`——`browser_for()`
    会关掉共享 Chrome 那条连接，但只有"重连回 `CDP_DEFAULT`"这个分支才会让
    心跳失效（`_restart_cdp_heartbeat` 里递增 generation），"切去自定义端点"
    根本不会走那个分支。结果是：共享 Chrome 的连接已经被主动关掉了，但它的
    心跳还在原地挂着继续计数，这段时间里如果有别的直连 CDP 的客户端连上共享
    Chrome，会被这条早就不对应任何连接的心跳顶替掉，`hibernateTick` 可能因此
    冻结那个客户端正在用的标签。

    验证：从 `CDP_DEFAULT` 切到别的端点时，`_heartbeat_generation` 必须递增
    （不管这次是不是重连回默认端点，只要"刚关掉的连接原来是默认端点"这个
    条件成立，心跳就该失效）。
    """
    out = _run_snippet(
        "\n"
        "class FakeBrowserConn:\n"
        "    def __init__(self):\n"
        "        self.closed = False\n"
        "    def is_connected(self):\n"
        "        return not self.closed\n"
        "    def close(self):\n"
        "        self.closed = True\n"
        "class FakeChromium:\n"
        "    def connect_over_cdp(self, cdp, timeout=None):\n"
        "        return FakeBrowserConn()\n"
        "class FakePw:\n"
        "    def __init__(self):\n"
        "        self.chromium = FakeChromium()\n"
        "import threading\n"
        "class FakeThread:\n"
        "    def __init__(self, target=None, args=(), daemon=None):\n"
        "        pass\n"
        "    def start(self):\n"
        "        pass\n"
        "threading.Thread = FakeThread\n"
        "s = m.Session()\n"
        "s._pw = FakePw()\n"
        "s.browser_for(m.CDP_DEFAULT)\n"
        "gen_after_default = s._heartbeat_generation\n"
        "s.browser_for('cdp-private')\n"
        "gen_after_switch = s._heartbeat_generation\n"
        "print('after_default=', gen_after_default, 'after_switch=', gen_after_switch)\n",
        "test-sess",
    )
    assert "after_default= 1" in out, f"连上默认端点应该起心跳、generation 变成 1，got: {out}"
    assert "after_switch= 2" in out, (
        f"切去自定义端点时应该让心跳失效（generation 继续往前走），不能停在切换前的值，got: {out}"
    )


def test_chrome_cli_restart_cdp_heartbeat_bumps_generation_each_call() -> None:
    """`_restart_cdp_heartbeat` 每次调用都必须递增 `_heartbeat_generation`，
    这是让旧心跳线程发现自己过期、主动退出而不是继续重连的唯一信号（见
    `_cdp_heartbeat_loop` 注释）——如果编号不递增，Chrome 重启后旧心跳就会
    继续被当成"这条连接还活着"的证据，白白挂着掩护一个已经不存在的连接。
    """
    out = _run_snippet(
        "\n"
        "import sys, threading\n"
        "class FakeThread:\n"
        "    def __init__(self, target=None, args=(), daemon=None):\n"
        "        pass\n"
        "    def start(self):\n"
        "        pass\n"
        "sys.modules['threading'].Thread = FakeThread\n"
        "s = m.Session()\n"
        "gens = []\n"
        "s._restart_cdp_heartbeat()\n"
        "gens.append(s._heartbeat_generation)\n"
        "s._restart_cdp_heartbeat()\n"
        "gens.append(s._heartbeat_generation)\n"
        "print(gens)\n",
        "test-sess",
    )
    assert out == "[1, 2]", f"每次调用都应该让编号往前走一格，got: {out}"


def test_chrome_cli_restart_cdp_heartbeat_noop_without_session() -> None:
    """没有 SESSION_ID（沙盒外裸跑 chrome-cli，比如本地开发直连测试用的
    Chrome）时不该起心跳——没有 session 概念，browserd 那边也没法归属这条
    心跳是谁的，编号也不该往前走（不然下次真的有 session 时，第一次心跳的
    编号就不是从 1 开始，虽然无伤大雅，但也没道理凭空跳号）。
    """
    out = _run_snippet(
        "\n"
        "s = m.Session()\n"
        "s._restart_cdp_heartbeat()\n"
        "print('generation=', s._heartbeat_generation)\n",
        None,
    )
    assert "generation= 0" in out, f"没有 SESSION_ID 时不该起心跳、也不该动编号，got: {out}"


def test_chrome_cli_browser_for_reconnects_when_cdp_endpoint_changes() -> None:
    """复现了 Codex review 抓到的真实 bug：`browser_for()` 之前只判断缓存的
    连接"是否还连着"，不判断这次要连的 `cdp` 跟缓存连接是不是同一个端点——
    同一个 daemon 会话里先后混用默认 Chrome 和 `--cdp` 自定义端点时（比如先
    `chrome new`、再 `chrome --cdp <私有实例> new`），后一条命令会悄悄复用前
    一条连的那个缓存连接对象，实际操作到的完全不是它要求的那台 Chrome——
    agent 以为在操作 A，实际动的是 B。这个缓存 bug 还连带影响
    `_ensure_cdp_heartbeat` 的心跳开关判断（`run()` 里靠 `cdp == CDP_DEFAULT`
    判断"这次是不是在用共享 Chrome"，端点跟缓存连接对不上时这个判断也会跟着错）。

    用假的 playwright 对象验证：同一个 cdp 连续调用两次复用同一条缓存连接；
    换一个不同的 cdp 调用会先关掉旧连接再重新连接。
    """
    out = _run_snippet(
        "\n"
        "class FakeBrowserConn:\n"
        "    def __init__(self, cdp):\n"
        "        self.cdp = cdp\n"
        "        self.closed = False\n"
        "    def is_connected(self):\n"
        "        return not self.closed\n"
        "    def close(self):\n"
        "        self.closed = True\n"
        "class FakeChromium:\n"
        "    def __init__(self):\n"
        "        self.connect_calls = []\n"
        "    def connect_over_cdp(self, cdp, timeout=None):\n"
        "        self.connect_calls.append(cdp)\n"
        "        return FakeBrowserConn(cdp)\n"
        "class FakePw:\n"
        "    def __init__(self):\n"
        "        self.chromium = FakeChromium()\n"
        "s = m.Session()\n"
        "s._pw = FakePw()\n"
        "b1 = s.browser_for('cdp-A')\n"
        "b2 = s.browser_for('cdp-A')\n"
        "b3 = s.browser_for('cdp-B')\n"
        "print(s._pw.chromium.connect_calls)\n"
        "print('reused_same_endpoint=', b1 is b2)\n"
        "print('old_closed_on_switch=', b1.closed)\n"
        "print('new_endpoint=', b3.cdp)\n",
        "test-sess",
    )
    assert "['cdp-A', 'cdp-B']" in out, f"同一端点连续调用不该重复 connect_over_cdp，got: {out}"
    assert "reused_same_endpoint= True" in out, f"同一端点应该复用缓存连接，got: {out}"
    assert "old_closed_on_switch= True" in out, f"换端点时应该先关掉旧连接，got: {out}"
    assert "new_endpoint= cdp-B" in out, f"换端点后应该连到新端点，got: {out}"


def test_chrome_cli_current_tid_tracks_most_recent_set() -> None:
    """_set_current 只在拿到有效 target id 时覆盖，空值不清空已有指针。

    这是"连开两个标签，操作落到最新标签而非最老标签"这个 bug 的根治点：
    _current_tid 必须能被正确更新、且不会被无效值意外清空。
    """
    out = _run_snippet(
        "m._set_current('AAA'); m._set_current(None); m._set_current('BBB'); "
        "print(m._current_tid)",
        "tid-test",
    )
    assert out == "BBB"


def test_chrome_cli_record_path_is_absolute_and_bypasses_daemon() -> None:
    """录屏路径必须在 CLI 侧解析成绝对路径。

    相对路径要相对**智能体自己的 cwd**，而 browserd 是另一个进程、cwd 不同，交给它
    解析会把视频落到意料之外的地方。另外录屏不走 playwright daemon（不需要 CDP 连接）。
    """
    assert CHROME_CLI is not None
    src = Path(CHROME_CLI).read_text()
    assert "os.path.abspath(raw)" in src
    assert "/record/start" in src
    # record 在 daemon_request_with_retry 之前分流
    assert src.index('if verb == "record":') < src.index("resp = daemon_request_with_retry(")


def test_chrome_cli_shutdown_bypasses_daemon() -> None:
    """chrome shutdown 不该经 playwright daemon——马上要关的就是那个 CDP 连接
    背后的 Chrome，走 daemon 拿 CDP 连接反而本末倒置，直接 HTTP 打 browserd。"""
    assert CHROME_CLI is not None
    src = Path(CHROME_CLI).read_text()
    assert "/shutdown" in src
    assert src.index('if verb == "shutdown":') < src.index("resp = daemon_request_with_retry(")


def test_chrome_cli_shutdown_confirm_flag_forwarded() -> None:
    """--confirm 必须原样透传给 browserd 的 confirm=1，不能本地悄悄吞掉——
    browserd 靠这个参数判断"是不是已经跟用户确认过、可以强关"。"""
    out = _run_snippet(
        "import urllib.request\n"
        "captured = {}\n"
        "class FakeResp:\n"
        "    def __enter__(self):\n"
        "        return self\n"
        "    def __exit__(self, *a):\n"
        "        return False\n"
        "    def read(self):\n"
        "        return b'{\"data\": {\"ok\": true, \"wasRunning\": true}}'\n"
        "def fake_urlopen(req, timeout=None):\n"
        "    captured['url'] = req.full_url\n"
        "    return FakeResp()\n"
        "urllib.request.urlopen = fake_urlopen\n"
        "m.shutdown_verb({'confirm': True})\n"
        "print('confirm=1' in captured['url'])",
        None,
    )
    assert out.splitlines()[-1] == "True"


def test_chrome_cli_activates_tab_while_recording() -> None:
    """录屏期间必须把被操作的标签前置。

    Chrome 不渲染后台标签，screencast 对着后台标签一帧都不出——录的就是前台那个。
    所以「有人在看」的判定必须把 recording 算进去，否则没人打开面板时录屏会一直
    停在最初那个标签上，智能体后面的操作全录不到。
    """
    assert CHROME_CLI is not None
    src = Path(CHROME_CLI).read_text()
    assert 'data.get("recording")' in src
    assert "browserd_viewers" not in src, "已由 browserd_watching 取代"


def test_chrome_cli_new_tab_activates_before_navigating() -> None:
    """`chrome new <url>` 必须先前置新标签再导航。

    新页一建出来 Chrome 就把旧标签挪到后台不再渲染，而 browserd 的前台记录要等
    activate 才更新。反过来的话整个导航过程既不在旧标签也不在新标签，录屏里只剩
    加载完成后的静态结果——而"页面是怎么打开的"往往正是这一步要证明的东西。
    """
    assert CHROME_CLI is not None
    src = Path(CHROME_CLI).read_text()
    branch = src[src.index('elif verb == "new":') :]
    branch = branch[: branch.index('elif verb == "close":')]
    # 认领已经挪进候选循环里按 claim_tab(cid) 逐个尝试（见并发多会话认领竞态的
    # 修复），不再是循环结束后单独一行 claim_tab(new_id)，但"认领要排在前置之前"
    # 这个不变量不变。
    assert branch.index("claim_tab(cid)") < branch.index("activate_tab_id(new_id)"), (
        "前置要排在登记归属之后，否则录制跟过来时标签还无主"
    )
    assert branch.index("activate_tab_id(new_id)") < branch.index("np.goto("), (
        "前置要排在导航之前，否则导航过程录不到"
    )


def test_chrome_cli_new_is_blocked_by_top_level_takeover_gate() -> None:
    """`chrome new` 不走 pick()（它操作的是还不存在的新页面，不是"挑一个已有的"），
    require_no_human_control 那道默认挡够不着它——之前单独在 new 分支里补了一次
    检查，现在收敛到 execute_verb 分发最顶层的 VERBS_SAFE_DURING_TAKEOVER 检查
    （跟 new/_focus()/human_read_scroll/shared_screenshot 这几处各自单独发现、
    各自单独补检查是同一个根因：动词的实现选择不调用 pick() 就会静默逃过
    READ_ONLY_PICK_VERBS 那张网，见 PR #1755）。锁两条：① new 不在安全名单里；
    ② 顶层检查确实排在 execute_verb 最前面，早于 new 分支本身。"""
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")

    assert "new" not in {"url", "title", "text", "attr", "html", "wait", "screenshot", "shot", "pdf", "tabs"}, (
        "健全性检查：new 不该被误列进安全名单"
    )

    exec_verb_start = source.index("def execute_verb(")
    new_branch_start = source.index('elif verb == "new":', exec_verb_start)
    gate_idx = source.index("VERBS_SAFE_DURING_TAKEOVER", exec_verb_start)
    assert exec_verb_start < gate_idx < new_branch_start, (
        "顶层接管检查必须排在 execute_verb 最前面，早于包括 new 在内的所有动词分支"
    )

    out = _run_snippet(
        "m.session_human_active = lambda: True\n"
        "print('new' in m.VERBS_SAFE_DURING_TAKEOVER)",
        None,
    )
    assert out == "False", "new 会创建新页面并抢前台，接管期间必须被顶层检查挡住"


def test_chrome_cli_execute_verb_blocks_mutating_verb_before_touching_browser() -> None:
    """execute_verb 顶层检查要在碰 browser（browser.contexts）之前就拦下来——
    传 browser=None 也不该因为空指针异常而不是 ChromeError 崩溃，直接证明检查
    确实排在最前面，不依赖任何真实浏览器状态。"""
    out = _run_snippet(
        "m.session_human_active = lambda: True\n"
        "blocked = False\n"
        "try:\n"
        "    m.execute_verb(None, 'goto', {}, ['http://example.com'], 5000)\n"
        "except m.ChromeError:\n"
        "    blocked = True\n"
        "print(blocked)",
        None,
    )
    assert out == "True"


def test_chrome_cli_execute_verb_allows_read_only_verb_during_takeover() -> None:
    """反向确认：安全名单里的动词（tabs）不该被顶层检查拦住——顶层检查要能走到
    这个动词本身的逻辑（这里用 browser=None 会在 tabs 分支内部因为访问
    browser.contexts 抛 AttributeError，用这个来证明确实穿过了顶层检查，没有
    在最前面就被 ChromeError 拦下）。"""
    out = _run_snippet(
        "m.session_human_active = lambda: True\n"
        "hit_takeover_guard = False\n"
        "try:\n"
        "    m.execute_verb(None, 'tabs', {}, [], 5000)\n"
        "except m.ChromeError:\n"
        "    hit_takeover_guard = True\n"
        "except Exception:\n"
        "    pass\n"
        "print(hit_takeover_guard)",
        None,
    )
    assert out == "False", "tabs 是安全名单里的动词，不该被顶层接管检查拦住"


def test_chrome_cli_is_shared_cdp_scopes_to_default_endpoint() -> None:
    """is_shared_cdp(flags) 只对没传 --cdp、或传的地址就是默认端点的调用判真——
    这是接管检查该不该生效的判据（见 is_shared_cdp 的注释）。"""
    out = _run_snippet(
        "print(m.is_shared_cdp({}))\n"
        "print(m.is_shared_cdp({'cdp': m.CDP_DEFAULT}))\n"
        "print(m.is_shared_cdp({'cdp': 'http://127.0.0.1:9333'}))",
        None,
    )
    assert out.splitlines() == ["True", "True", "False"]


def test_chrome_cli_is_shared_cdp_normalizes_equivalent_spellings() -> None:
    """复现 Codex review 抓到的两轮真实 bug：is_shared_cdp 一开始是原始字符串
    比较，--cdp http://localhost:9222（localhost 就是 127.0.0.1）或
    --cdp http://127.0.0.1:9222/（多一个结尾斜杠）这类跟 CDP_DEFAULT 实际
    指向同一个共享 Chrome、只是拼写不同的地址，会被误判成"私有实例"；补了
    scheme/host 归一化之后，又漏了 Playwright connect_over_cdp 同样接受的
    ws://host:port/devtools/browser/<uuid> 这种浏览器级 WebSocket 端点——
    scheme 和 path 都跟 CDP_DEFAULT 不一样，但连的是同一个 Chrome。判断身份
    只该看 host:port，不看 scheme/path。这几种写法都该判真。"""
    out = _run_snippet(
        "print(m.is_shared_cdp({'cdp': 'http://localhost:9222'}))\n"
        "print(m.is_shared_cdp({'cdp': 'http://127.0.0.1:9222/'}))\n"
        "print(m.is_shared_cdp({'cdp': 'HTTP://LOCALHOST:9222'}))\n"
        "print(m.is_shared_cdp({'cdp': 'ws://127.0.0.1:9222/devtools/browser/abc-123'}))\n"
        "print(m.is_shared_cdp({'cdp': 'http://192.168.1.5:9222'}))",
        None,
    )
    assert out.splitlines() == ["True", "True", "True", "True", "False"], (
        "前四个是 CDP_DEFAULT 的等价写法，该判真；最后一个是真的不同地址，该判假"
    )


def test_chrome_cli_execute_verb_takeover_gate_skips_private_cdp() -> None:
    """复现 Codex review 抓到的真实 bug：顶层接管检查之前不看这次调用连的是
    共享 browserd 管理的 Chrome 还是 `--cdp <地址>` 指定的私有实例，接管共享
    浏览器会连带误伤跟它完全无关的私有自动化任务。带上跟 CDP_DEFAULT 不同的
    --cdp 时，即使 session_human_active() 为真，顶层检查也不该拦下来。"""
    out = _run_snippet(
        "m.session_human_active = lambda: True\n"
        "hit_takeover_guard = False\n"
        "try:\n"
        "    m.execute_verb(None, 'goto', {'cdp': 'http://127.0.0.1:9333'}, ['http://example.com'], 5000)\n"
        "except m.ChromeError:\n"
        "    hit_takeover_guard = True\n"
        "except Exception:\n"
        "    pass\n"
        "print(hit_takeover_guard)",
        None,
    )
    assert out == "False", "连的是私有 --cdp 端点时，共享浏览器的接管状态不该拦住它"


def test_chrome_cli_session_human_active_reads_manual_control_status() -> None:
    """session_human_active 用在还没有具体标签可查的场景（chrome new 建标签
    之前），直接查 /manual-control/status，不依赖 /tabs 里已经有标签。"""
    out = _run_snippet(
        "import io, json, urllib.request\n"
        "class FakeResp(io.BytesIO):\n"
        "    def __enter__(self): return self\n"
        "    def __exit__(self, *a): return False\n"
        "urllib.request.urlopen = lambda req, timeout=None: FakeResp("
        "json.dumps({'data': {'active': True}}).encode())\n"
        "print(m.session_human_active())",
        None,
    )
    assert out == "True"


def test_chrome_cli_session_human_active_fails_open_when_browserd_unreachable() -> None:
    """browserd 查不到时必须保可用，不能把 chrome new 永久锁死。"""
    out = _run_snippet(
        "import urllib.request\n"
        "def raise_os_error(req, timeout=None): raise OSError('unreachable')\n"
        "urllib.request.urlopen = raise_os_error\n"
        "print(m.session_human_active())",
        None,
    )
    assert out == "False"


def test_chrome_cli_human_read_scroll_checks_takeover_before_scrolling() -> None:
    """复现 Codex review 抓到的真实 bug：human_read_scroll 之前不管接管与否
    都会 scrollIntoView，把用户正在看的位置拽走——这个滚动纯粹是"让围观镜像
    看清"，接管期间围观的就是用户本人，不该替他挪画面。human_read_scroll 是
    execute_verb 内部的闭包，不能直接 import 调用，改用源码级断言：接管检查
    必须排在 scrollIntoView 之前。"""
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    fn_start = source.index("def human_read_scroll(page, selector):")
    fn_end = source.index("def _dom_fingerprint(page):", fn_start)
    body = source[fn_start:fn_end]
    guard_idx = body.index("browserd_watching() or (is_shared_cdp(flags) and session_human_active())")
    scroll_idx = body.index("scrollIntoView")
    assert guard_idx < scroll_idx, (
        "session_human_active() 检查必须排在 scrollIntoView 之前，"
        "不能等滚动这个副作用发生了才检查"
    )


def test_chrome_cli_shared_screenshot_rejects_device_emulation_during_takeover() -> None:
    """复现 Codex review 抓到的真实 bug：--device 截图会临时把共享标签页切成
    手机布局/UA/触摸模式，接管期间会在用户眼皮底下把页面重新排版。只读动词本身
    不该被一刀切拒绝，但这个会动画面的变体必须挡。"""
    out = _run_snippet(
        "m.session_human_active = lambda: True\n"
        "blocked = False\n"
        "try:\n"
        "    m.shared_screenshot(None, None, {'mobile': True}, [], 5000)\n"
        "except m.ChromeError:\n"
        "    blocked = True\n"
        "print(blocked)",
        None,
    )
    assert out == "True"


def test_chrome_cli_shared_screenshot_rejects_explicit_viewport_during_takeover() -> None:
    """--viewport 直接改共享 tab 尺寸（代码里本来就写着"会踩镜像视口，慎用"），
    跟 --device 是同一类可视化副作用，接管期间同样要挡。"""
    out = _run_snippet(
        "m.session_human_active = lambda: True\n"
        "blocked = False\n"
        "try:\n"
        "    m.shared_screenshot(None, None, {'viewport': '800x600'}, [], 5000)\n"
        "except m.ChromeError:\n"
        "    blocked = True\n"
        "print(blocked)",
        None,
    )
    assert out == "True"


def test_chrome_cli_shared_screenshot_plain_call_not_gated_by_takeover_check() -> None:
    """普通截图（不带 --device/--viewport）不该被这道新检查拦住——它本身是只读
    动词，接管期间照样该放行，只是不能再动画面。这里只验证"是否命中同一道拒绝"，
    不跑真实截图逻辑，用一个必然在拒绝检查之后才会触发的 AttributeError 兜底
    区分（fmt = image_type(path) 之前的路径不需要真实 ctx/page）。"""
    out = _run_snippet(
        "m.session_human_active = lambda: True\n"
        "hit_takeover_guard = False\n"
        "try:\n"
        "    m.shared_screenshot(None, None, {}, ['out.png'], 5000)\n"
        "except m.ChromeError as e:\n"
        "    hit_takeover_guard = '手动操作浏览器' in str(e)\n"
        "except Exception:\n"
        "    pass\n"
        "print(hit_takeover_guard)",
        None,
    )
    assert out == "False", "不带 --device/--viewport 的普通截图不该被接管检查拦住"


def test_chrome_cli_human_active_on_checks_matching_tab_only() -> None:
    """human_active_on 必须按标签 id 精确匹配，不能把别的标签的活跃状态错当成
    目标标签的——这是"人操作标签 A 不该拦住智能体操作标签 B"这个不变量的根基。"""
    out = _run_snippet(
        "m.browserd_tabs = lambda scoped=False: ["
        "  {'id': 'tab-a', 'humanActive': True},"
        "  {'id': 'tab-b', 'humanActive': False},"
        "]; "
        "print(m.human_active_on('tab-a'), m.human_active_on('tab-b'), "
        "m.human_active_on('tab-missing'), m.human_active_on(None))",
        None,
    )
    assert out == "True False False False"


def test_chrome_cli_human_active_on_fails_open_when_browserd_unreachable() -> None:
    """browserd 查不到（None）时必须保可用，不能把智能体永久锁死。"""
    out = _run_snippet(
        "m.browserd_tabs = lambda scoped=False: None; "
        "print(m.human_active_on('tab-a'))",
        None,
    )
    assert out == "False"


def test_chrome_cli_require_no_human_control_blocks_only_active_tab() -> None:
    """require_no_human_control 对活跃标签必须抛 ChromeError 拒绝执行，
    对非活跃/无标签信息的页面必须放行，不能一刀切。"""
    out = _run_snippet(
        "from types import SimpleNamespace\n"
        "m.browserd_tabs = lambda scoped=False: [{'id': 'tab-a', 'humanActive': True}]\n"
        "active_page = SimpleNamespace(_blade_tinfo=('tab-a', ''))\n"
        "idle_page = SimpleNamespace(_blade_tinfo=('tab-b', ''))\n"
        "no_info_page = SimpleNamespace()\n"
        "blocked = False\n"
        "try:\n"
        "    m.require_no_human_control(active_page)\n"
        "except m.ChromeError:\n"
        "    blocked = True\n"
        "m.require_no_human_control(idle_page)\n"
        "m.require_no_human_control(no_info_page)\n"
        "print(blocked)",
        None,
    )
    assert out == "True"


def test_chrome_cli_mutating_verbs_are_not_read_only() -> None:
    """人工接管检查（require_no_human_control）不再要求每个会改变页面状态的
    动词分支自己调用一次——统一收在 pick() 内部的 _focus() 出口，只有落在
    READ_ONLY_PICK_VERBS 里的动词才会跳过。这次真实踩过旧模式的坑：upload/
    download/hover/back/forward 加进来时都漏了单独调用 require_no_human_control，
    review 抓到才发现——改成"默认挡、显式声明只读才放行"，新增动词只要还走
    pick() 就自动继承保护，不用再指望每个分支自己记得调一次。

    这里锁两条不变量：① 已知会改变页面状态的动词一个都不能被误列进
    READ_ONLY_PICK_VERBS（否则会被当成只读、悄悄跳过保护）；② _focus() 内部
    确实统一调用了 require_no_human_control，不是一段已经被删掉的死代码。
    """
    out = _run_snippet(
        "mutating = {'goto', 'reload', 'click', 'fill', 'type', 'select', 'press', 'eval',"
        " 'close', 'upload', 'download', 'hover', 'back', 'forward'}\n"
        "leaked = sorted(mutating & m.READ_ONLY_PICK_VERBS)\n"
        "print(leaked)",
        None,
    )
    assert out == "[]", f"这些动词被误列进 READ_ONLY_PICK_VERBS，会跳过人工接管检查: {out}"

    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    focus_start = source.index("def _focus(p):")
    focus_end = source.index('if flags.get("tab") is not None:', focus_start)
    assert "require_no_human_control(" in source[focus_start:focus_end], (
        "_focus() 应该统一调用 require_no_human_control，不能被悄悄删掉"
    )


def test_chrome_cli_chrome_paths_match_browserd() -> None:
    """chrome CLI 和 browserd 必须认同一批 Playwright 目录布局。

    Playwright 的目录名按架构分叉：arm64 装成 `chrome-linux/`（`headless_shell`
    带下划线），amd64 装成 `chrome-headless-shell-linux64/` 与 `chrome-linux64/`。
    browserd 的 chromeExecutable() 四条都探，chrome CLI 之前只探 `-linux64` 那两条，
    于是 arm64 沙盒上 `chrome --fresh` 一路落到 shutil.which()，而镜像里 chromium
    并不在 PATH 上（playwright install 装进 /opt/blade/playwright），最终报"找不到
    Chrome 可执行文件"——共享实例照常能用，只有 --fresh 这一条路不通，是典型的
    "改了一个入口漏了另一个"。这里直接对着 browserd 的源码比，两边加路径时不会
    再各加各的。
    """
    assert CHROME_CLI is not None
    cli_source = CHROME_CLI.read_text(encoding="utf-8")
    browserd_source = (
        Path(__file__).parents[1] / "browserd" / "browser.go"
    ).read_text(encoding="utf-8")

    # browserd 用 filepath.Join("chromium_headless_shell-*", "chrome-linux", ...) 拼，
    # chrome CLI 用完整 glob 字符串，比不了字面量，改成比"目录段 + 文件名"这组元组。
    browserd_layouts = set(
        re.findall(
            r'filepath\.Join\(playwrightRoot, "([^"]+)", "([^"]+)", "([^"]+)"\)',
            browserd_source,
        )
    )
    assert browserd_layouts, "没能从 browserd/browser.go 里解析出 Chrome 候选路径"

    cli_layouts = set(
        re.findall(
            r'"/opt/blade/playwright/([^/"]+)/([^/"]+)/([^/"]+)"',
            cli_source,
        )
    )
    missing = sorted(browserd_layouts - cli_layouts)
    assert not missing, (
        "chrome CLI 的 chrome_executable() 少了 browserd 支持的 Chrome 目录布局，"
        f"这些架构上 --fresh 会报找不到 Chrome: {missing}"
    )


def test_chrome_cli_fresh_screenshot_ignores_https_errors() -> None:
    """`--fresh` 那台一次性私有 Chrome 也要能截自签名 HTTPS 的图。

    共享实例靠 browserd launchArgs 的 --ignore-certificate-errors 解决，
    fresh_screenshot 是另一条自己 launch 的入口——漏了它的症状不是报错而是
    "共享实例打得开、--fresh 截图报 net::ERR_CERT_AUTHORITY_INVALID"，属于本仓库
    最高频的"改了一个入口漏了另一个"。这里用假 playwright 抓 new_context 的入参，
    直接锁住 ignore_https_errors 真的传下去了。
    """
    out = _run_snippet(
        "import sys, types\n"
        "seen = {}\n"
        "class FakePage:\n"
        "    def goto(self, *a, **k): pass\n"
        "    def wait_for_timeout(self, *a, **k): pass\n"
        "    def screenshot(self, *a, **k): pass\n"
        "class FakeContext:\n"
        "    def new_page(self): return FakePage()\n"
        "class FakeBrowser:\n"
        "    def new_context(self, **kwargs):\n"
        "        seen.update(kwargs)\n"
        "        return FakeContext()\n"
        "    def close(self): pass\n"
        "class FakeChromium:\n"
        "    def launch(self, **kwargs): return FakeBrowser()\n"
        "class FakePW:\n"
        "    chromium = FakeChromium()\n"
        "    def __enter__(self): return self\n"
        "    def __exit__(self, *a): return False\n"
        "mod = types.ModuleType('playwright.sync_api')\n"
        "mod.sync_playwright = lambda: FakePW()\n"
        "pkg = types.ModuleType('playwright'); pkg.sync_api = mod\n"
        "sys.modules['playwright'] = pkg; sys.modules['playwright.sync_api'] = mod\n"
        "m.chrome_executable = lambda: '/fake/chrome'\n"
        "m.log = lambda *a, **k: None\n"
        "m.fresh_screenshot({'goto': 'https://intranet.example/'}, ['/tmp/x.png'], 5000)\n"
        "print(seen.get('ignore_https_errors'))",
        None,
    )
    assert out == "True", (
        "fresh_screenshot 必须给 new_context 传 ignore_https_errors=True，"
        f"否则自签名 HTTPS 截不了图；实际拿到 {out!r}"
    )


def test_chrome_cli_focus_skips_activation_during_takeover() -> None:
    """复现 Codex review 抓到的真实 bug：_focus() 之前不管接管与否都会
    activate_tab_id 把标签顶到前台——读动词（text/screenshot/pdf）完全不挡，
    写动词也是先顶前台、后面才被 require_no_human_control 拒绝，顶前台这个
    副作用已经发生了。跟用户接管时前端不再跟随 agent 标签广播（见
    BrowserMirror.tsx 的 followPausedRef）的承诺对不上。

    锁两条：① session_human_active() 的检查要排在 activate_tab_id 调用之前；
    ② 这条检查跟 browserd_watching() 一起挡住 activate_tab_id 本身，不是只挡
    read_only 判断之外的分支——接管期间读写动词都不该顶用户的标签。"""
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    focus_start = source.index("def _focus(p):")
    focus_end = source.index('if flags.get("tab") is not None:', focus_start)
    focus_body = source[focus_start:focus_end]

    activate_idx = focus_body.index("activate_tab_id(")
    guard_idx = focus_body.index("browserd_watching() and not (is_shared_cdp(flags) and session_human_active())")
    assert guard_idx < activate_idx, (
        "session_human_active() 检查必须排在 activate_tab_id 调用之前，"
        "不能等前置这个副作用发生了才检查"
    )


def test_chrome_cli_help_documents_reload_and_default_tab() -> None:
    """帮助文本同步更新：reload 动词 + 默认 tab 语义变化都要在 help 里体现，
    不能只改代码不改文档（避免 LLM 仍按旧 help 的"默认第一个"心智模型操作）。"""
    result = subprocess.run(
        [sys.executable, str(CHROME_CLI), "help"],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert "chrome reload" in result.stdout
    assert "当前操作的 tab" in result.stdout


def test_chrome_cli_contenteditable_fill_and_type_keep_human_typing_semantics() -> None:
    """contenteditable div/span 要像普通输入框一样先 focus，再按 fill/type 语义输入。

    回归 #932：旧实现用 locator.fill() 清空 contenteditable，失败后又落到
    page.fill() 的同一条不支持路径。这里让 fake 的 fill 明确失败，证明新路径不再
    依赖 value setter；同时锁住 fill 会清空、type 会追加，以及短文本仍逐字延迟输入。
    """
    out = _run_snippet(
        "from types import SimpleNamespace\n"
        "calls = []\n"
        "class FakeLocator:\n"
        "    first = property(lambda self: self)\n"
        "    def __init__(self, contenteditable, input_type=None, fill_supported=False):\n"
        "        self.contenteditable = contenteditable; self.input_type = input_type; self.fill_supported = fill_supported\n"
        "    def wait_for(self, **kwargs): calls.append(('visible', kwargs.get('state')))\n"
        "    def bounding_box(self, **kwargs): return None\n"
        "    def evaluate(self, script, clear=False):\n"
        "        calls.append(('selection', clear, 'range.selectNodeContents(el)' in script))\n"
        "        native_guard = 'el.matches(\"input, textarea\")' in script\n"
        "        calls.append(('native-guard', native_guard))\n"
        "        editable = self.contenteditable and not (self.input_type is not None and native_guard)\n"
        "        return {'editable': editable, 'selected': editable and clear}\n"
        "    def get_attribute(self, name): return self.input_type if name == 'type' else None\n"
        "    def fill(self, text, **kwargs):\n"
        "        if not self.fill_supported: raise RuntimeError('value setter unsupported')\n"
        "        calls.append(('fill', text))\n"
        "    def press(self, key, **kwargs): calls.append(('press', key))\n"
        "    def press_sequentially(self, text, **kwargs): calls.append(('type', text, kwargs.get('delay')))\n"
        "class FakePage:\n"
        "    def __init__(self, contenteditable, input_type=None, fill_supported=False):\n"
        "        self.loc = FakeLocator(contenteditable, input_type, fill_supported)\n"
        "        self.mouse = SimpleNamespace(); self.url = 'about:blank'\n"
        "    def locator(self, selector): return self.loc\n"
        "    def click(self, selector, **kwargs): calls.append(('focus', selector))\n"
        "    def fill(self, selector, text, **kwargs): raise RuntimeError('page.fill unsupported')\n"
        "    def type(self, selector, text, **kwargs): raise RuntimeError('page.type unsupported')\n"
        "    def on(self, *args): pass\n"
        "class FakeContext:\n"
        "    def __init__(self, page): self.pages = [page]\n"
        "    def on(self, *args): pass\n"
        "    def add_init_script(self, *args): pass\n"
        "def run(tag, verb, contenteditable=True, input_type=None, fill_supported=False):\n"
        "    calls.clear(); page = FakePage(contenteditable, input_type, fill_supported)\n"
        "    ctx = FakeContext(page); browser = SimpleNamespace(contexts=[ctx])\n"
        "    m.session_pages = lambda browser, ctx: [page]\n"
        "    m.resolve_page_ids = lambda browser, ctx: {id(page): ('tab-1', '')}\n"
        "    m._load_current = lambda: None\n"
        "    m._mru_page = lambda pages, tid_of: pages[0]\n"
        "    m.browserd_watching = lambda: False\n"
        "    m.require_no_human_control = lambda page: None\n"
        "    m.execute_verb(browser, verb, {}, ['#' + tag, '新内容'], 5000)\n"
        "    print(tag, verb, calls)\n"
        "for tag in ('div', 'span'):\n"
        "    run(tag, 'fill')\n"
        "    run(tag, 'type')\n"
        "run('input', 'fill', False, 'text', True)\n"
        "run('input', 'type', False, 'text', True)\n"
        "run('date', 'type', False, 'date', True)\n"
        "run('nested-date', 'type', True, 'date', True)\n",
        None,
    )
    lines = out.splitlines()
    for tag in ("div", "span"):
        fill = next(line for line in lines if line.startswith(f"{tag} fill "))
        append = next(line for line in lines if line.startswith(f"{tag} type "))
        assert "('focus', '#" + tag + "')" in fill
        assert "('selection', True, True)" in fill
        assert "('press', 'Backspace')" in fill
        assert "('type', '新内容', 55)" in fill
        assert "('selection', False, True)" in append
        assert "('press'," not in append
        assert "('type', '新内容', 55)" in append
    input_fill = next(line for line in lines if line.startswith("input fill "))
    input_append = next(line for line in lines if line.startswith("input type "))
    date_type = next(line for line in lines if line.startswith("date type "))
    nested_date_type = next(line for line in lines if line.startswith("nested-date type "))
    assert "('fill', '')" in input_fill and "('type', '新内容', 55)" in input_fill
    assert "('fill'," not in input_append and "('type', '新内容', 55)" in input_append
    assert "('fill', '新内容')" in date_type and "('type'," not in date_type
    assert "('native-guard', True)" in nested_date_type
    assert "('fill', '新内容')" in nested_date_type and "('type'," not in nested_date_type


def test_chrome_cli_type_keeps_invisible_and_unsupported_errors_distinct() -> None:
    """不可见目标由快速预检报错；可见但不可编辑的目标保留类型错误。"""
    out = _run_snippet(
        "from types import SimpleNamespace\n"
        "class FakeLocator:\n"
        "    first = property(lambda self: self)\n"
        "    def __init__(self, visible): self.visible = visible\n"
        "    def wait_for(self, **kwargs):\n"
        "        if not self.visible: raise RuntimeError('hidden')\n"
        "    def bounding_box(self, **kwargs): return None\n"
        "    def evaluate(self, script, clear=False): return {'editable': False, 'selected': False}\n"
        "    def get_attribute(self, name): return None\n"
        "    def press_sequentially(self, text, **kwargs): raise RuntimeError('unsupported input type')\n"
        "class FakePage:\n"
        "    def __init__(self, visible):\n"
        "        self.loc = FakeLocator(visible); self.mouse = SimpleNamespace(); self.url = 'about:blank'\n"
        "    def locator(self, selector): return self.loc\n"
        "    def click(self, selector, **kwargs): pass\n"
        "    def type(self, selector, text, **kwargs): raise RuntimeError('unsupported input type')\n"
        "    def on(self, *args): pass\n"
        "class FakeContext:\n"
        "    def __init__(self, page): self.pages = [page]\n"
        "    def on(self, *args): pass\n"
        "    def add_init_script(self, *args): pass\n"
        "def run(visible):\n"
        "    page = FakePage(visible); ctx = FakeContext(page); browser = SimpleNamespace(contexts=[ctx])\n"
        "    m.session_pages = lambda browser, ctx: [page]\n"
        "    m.resolve_page_ids = lambda browser, ctx: {id(page): ('tab-1', '')}\n"
        "    m._load_current = lambda: None; m._mru_page = lambda pages, tid_of: pages[0]\n"
        "    m.browserd_watching = lambda: False; m.require_no_human_control = lambda page: None\n"
        "    try: m.execute_verb(browser, 'type', {}, ['#target', 'x'], 5000)\n"
        "    except Exception as exc: print(type(exc).__name__, str(exc).splitlines()[0])\n"
        "run(False)\n"
        "run(True)\n",
        None,
    )
    hidden, unsupported = out.splitlines()
    assert hidden.startswith("ChromeError 选择器 '#target' 在 2500ms 内一直不可见")
    assert unsupported == "RuntimeError unsupported input type"

    source = CHROME_CLI.read_text(encoding="utf-8")
    human_type = source.split("    def human_type(", 1)[1].split("    def human_read_scroll(", 1)[0]
    assert "range.selectNodeContents(el)" in human_type
    assert 'loc.press("Control+A")' not in human_type


def test_chrome_cli_html_serializes_shadow_dom() -> None:
    """`chrome html` 必须带上 Web Component 内部结构。

    outerHTML / page.content() 都不含 Shadow DOM，agent 看不到内部元素就写不出
    选择器，只能改用 eval 手动赋 value——那进不去组件状态。序列化逻辑本身在真实
    Chromium 上验证过（open shadow root → <template shadowrootmode="open">），
    这里只守住它没被改回 outerHTML。
    """
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    assert "DEEP_HTML_JS" in source
    assert "shadowrootmode" in source
    assert "node.shadowRoot" in source
    assert "e => e.outerHTML" not in source
    # <template> 的子节点挂在 content 上，漏了它会比 outerHTML 少输出内容。
    assert "node.content.childNodes" in source


def test_chrome_cli_select_shim_skips_multiple_select() -> None:
    """select shim 必须放过 <select multiple>，不能全局接管。

    shim 一旦注册就对整个会话生命周期内的所有页面生效（ctx.add_init_script），
    弹出层的选中逻辑是单值赋值——对 multiple select 会清空其余已选项。不放过
    的话，任何页面上的原生多选下拉只要这个会话用过一次 chrome select，就会被
    静默降级成只能单选。
    """
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    assert "select.multiple" in source
    # openFor 本身要挡：防御性兜底，即便调用方漏判也不接管多选。
    assert "select.disabled || select.multiple" in source
    # 两个全局监听入口都要挡，缺一个多选下拉还是会被半路接管。
    assert "if (select.multiple) return" in source
    assert "!active.multiple" in source


def test_chrome_cli_select_shim_skips_disabled_options() -> None:
    """popup 不能让被禁用的选项可点。

    真实用户点不中 disabled 的 <option>（或所属 disabled 的 <optgroup>），
    弹出层如果不做这个判断，chrome select --option 就能替智能体选中一个
    页面本身就不允许选的选项，绕过表单自身的可用性约束。
    """
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    assert "opt.disabled" in source
    assert "OPTGROUP" in source
    assert "if (isDisabled) return;" in source


def test_chrome_cli_select_shim_uses_index_not_value() -> None:
    """popup 的选中逻辑必须按 index 定位被点击的 option，不能用 select.value = opt.value。

    同一个 <select> 里如果有两个选项 value 相同、文本不同（比如分组下拉里的同值
    项），浏览器解析 select.value 赋值时只认第一个 value 匹配的选项，跟用户实际
    点的那个对不上，change 处理器读到的 selectedIndex 也是错的。
    """
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    assert "select.selectedIndex = index" in source
    assert "select.value = opt.value;" not in source


def test_chrome_cli_select_not_idempotent() -> None:
    """select 不进 IDEMPOTENT_VERBS：它触发的 change 处理器可能有副作用
    （筛选/排序/提交表单），daemon 连接在请求已发出后断开重连时不能盲目重试，
    要跟 click/press 一样交给 agent 自己判断。"""
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    verbs_block = source.split("\nVERBS = {", 1)[1].split("}", 1)[0]
    verbs = {v.strip(' "\n') for v in verbs_block.split(",") if v.strip(' "\n')}
    assert "select" in verbs  # 动词本身还在，只是不该被自动重试

    idempotent_block = source.split("IDEMPOTENT_VERBS = {", 1)[1].split("}", 1)[0]
    idempotent_verbs = {v.strip(' "\n') for v in idempotent_block.split(",") if v.strip(' "\n')}
    assert "select" not in idempotent_verbs
    assert "click" not in idempotent_verbs  # 对照：click 一直就不在里面


def test_chrome_cli_select_snapshots_tabs_for_new_tab_detection() -> None:
    """select 分支必须像 click/press 一样在动作前快照 tab id/page 集合并传给
    check_outcome，否则 change 处理器里 window.open 或 target=_blank 提交打开
    的新标签会打印 ok 但没人认领，停留在旧页面上。"""
    assert CHROME_CLI is not None
    source = CHROME_CLI.read_text(encoding="utf-8")
    branch = source[source.index('elif verb == "select":') :]
    branch = branch[: branch.index('elif verb == "press":')]
    assert "before = all_tab_ids()" in branch
    assert "pages_before = {id(pg) for pg in ctx.pages}" in branch
    assert 'check_outcome(p, "select", before, pages_before, before_url, before_fp)' in branch


def test_chrome_cli_exposes_business_verbs_in_help() -> None:
    """帮助里必须能查到这几个动词。

    智能体不一定读得到技能正文，很多时候就是直接敲 --help。`--confirm` 就吃过这个亏：
    功能一直有、只写在技能里，帮助一个字没提。
    """
    assert CHROME_CLI is not None
    out = subprocess.run(
        [sys.executable, str(CHROME_CLI), "--help"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    for verb in ("chrome upload", "chrome download", "chrome hover", "chrome back"):
        assert verb in out, verb
    assert "--confirm" in out


def test_chrome_cli_registers_business_verbs() -> None:
    """动词要真的注册进 VERBS，否则会被当成未知命令。"""
    assert CHROME_CLI is not None
    text = CHROME_CLI.read_text(encoding="utf-8")
    for verb in ("upload", "download", "hover", "back", "forward"):
        assert f'"{verb}"' in text.split("BOOLEAN_FLAGS")[0], verb


def test_chrome_cli_history_navigation_does_not_depend_on_navigation_events() -> None:
    """历史前进后退不能依赖任何导航事件，且三种走法各等各的。

    命中 bfcache 时页面从内存恢复，不发网络请求，load 和 commit 都不会来——等哪个都
    可能空等满 timeout（第一版等 load 实测空等 15 秒）。判据只能是"地址变没变"。
    但"不等事件"不等于"一律短等"：真要重走网络时 commit 可能比探测窗口慢得多，
    那种情况必须把调用方给的 --timeout 用满，不能拿探测窗口当上限腰斩掉。
    """
    assert CHROME_CLI is not None
    text = CHROME_CLI.read_text(encoding="utf-8")
    # 截到下一个动词分支为止，不要按固定长度切——加几行注释就会把断言切没
    segment = text.split('elif verb in ("back", "forward")')[1].split('elif verb == "close"')[0]
    # 导航调用只接住"等事件超时"：事件不来是常态，不是失败。页面关闭、CDP 断开、
    # 协议错误必须原样抛出——一并吞掉就会走进地址轮询、以"导航没落地"结案，真实
    # 故障被盖掉，Session.run 那层也拿不到可诊断的原因
    probe = segment.split("no_history = go(")[1][:200]
    assert "except PlaywrightTimeoutError:" in probe
    assert "except Exception:" not in probe
    # 判据是地址，不是返回值也不是事件
    assert "now == before_url" in segment
    # 探测窗口只用来分辨"事件来不来"，不能拿它当等待上限
    assert "_HISTORY_PROBE_MS" in segment
    # 探测超时（可能是 bfcache，也可能是慢导航）时，上限是调用方的 timeout
    assert "started + timeout_ms" in segment
    # 没有可回退的历史时立即返回，不拿 timeout 干等
    assert "no_history" in segment and "deadline = started" in segment
    # 等满了还没落地必须报失败：那是"导航发出去了但没到"，跟"没有历史"是两回事，
    # 共用那句提示会让调用方以为已经到头、就此收手，而页面之后还会在它背后换掉
    assert "raise ChromeError(" in segment
    # 轮询地址不能经过页面自身：导航卡住时 page.evaluate 会阻塞到它落地，
    # deadline 插不进去，--timeout 形同虚设（实测挂 30 秒就等满 30 秒）
    assert "_all_target_infos(browser)" in segment
    # 连"解析不出 target id"那条退路也不能碰页面自身（同 URL 的标签页会被
    # resolve_page_ids 故意跳过，这条路真会走到）：退到本地缓存的 page.url，
    # 不能退到 _live_url——那是页面自身的 CDP 往返，一样会被卡住的导航阻塞
    assert "_live_url(" not in segment
    assert "return p.url" in segment
    # 轮询期间标签页没了要立刻报出来：跟"这一拍没读到"必须分开，当成"地址没变"
    # 会一路等到 timeout 再以"导航没落地"结案，同样是把故障盖掉
    assert "_TARGET_GONE" in segment


def test_chrome_cli_verbs_raise_instead_of_exiting() -> None:
    """execute_verb 里报错只能 raise ChromeError，不能调 die()。

    execute_verb 跑在常驻 daemon 里，die() 抛的 SystemExit 不是 Exception，
    _daemon_handle 捕不到，整个 daemon 会退出——客户端只看到一句"daemon 不可用"，
    真正的诊断信息全丢了，而且非幂等动词（download 已经点过）不会被自动重试。
    """
    assert CHROME_CLI is not None
    text = CHROME_CLI.read_text(encoding="utf-8")
    body = text.split("def execute_verb(")[1].split("\nclass Session:")[0]
    code = [ln for ln in body.split("\n") if not ln.lstrip().startswith("#")]
    assert not [ln for ln in code if "die(" in ln]


def test_chrome_cli_outcome_checks_have_baseline_shot() -> None:
    """凡是调 check_outcome 的动词，动作前必须先静默截 BEFORE_SHOT。

    check_outcome 判不出变化时会让智能体比对 BEFORE_SHOT / AFTER_SHOT 两张图。
    分支里不截基线的话，daemon 是新起的就没有这个文件，daemon 是复用的就是上一条
    命令留下的无关画面——两种都不会报错，只会让智能体照着错的图下结论。
    upload / hover 这类只改 input 值或 CSS 的动作，几乎必然走到这一步。
    """
    assert CHROME_CLI is not None
    text = CHROME_CLI.read_text(encoding="utf-8")
    body = text.split("def execute_verb(")[1].split("\nclass Session:")[0]
    branches = re.split(r"\n    (?:el)?if verb ", body)[1:]
    missing = [
        b.split("\n")[0].strip(" :")
        for b in branches
        if "check_outcome(" in b and "_snapshot_silent(p, BEFORE_SHOT)" not in b
    ]
    assert not missing, missing


def test_chrome_cli_reports_dialog_even_when_command_fails() -> None:
    """命令失败时也要把 JS 对话框内容报出来。

    对话框恰恰最常让命令失败：导出按钮先弹「确定导出全部数据？」，默认取消后
    download 等不到下载而报错。只报「没等到下载」的话智能体会去怀疑选择器，而它
    真正需要的是这句确认文案——拿去问用户，再决定要不要加 --confirm 重试。
    所以上报必须挂在 Session.run 的 finally 上，不能写在 execute_verb 末尾。
    """
    assert CHROME_CLI is not None
    text = CHROME_CLI.read_text(encoding="utf-8")
    run_body = text.split("    def run(self, verb, flags, pos):")[1].split("\n    def close(")[0]
    assert re.search(r"finally:\s*\n\s+report_dialog_if_any\(\)", run_body)
    verb_body = text.split("def execute_verb(")[1].split("\ndef report_dialog_if_any")[0]
    assert "report_dialog_if_any()" not in verb_body, "已由 finally 统一上报，不要再报一次"

    out = _run_snippet(
        "m._last_dialog = {'type': 'confirm', 'message': '确定导出全部数据？'}; "
        "m._accept_dialog = False; m.report_dialog_if_any()",
        None,
    )
    assert "确定导出全部数据？" in out
    assert "已默认取消" in out and "--confirm" in out
