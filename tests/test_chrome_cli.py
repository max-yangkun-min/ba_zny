"""chrome CLI（WP5 LLM 操作通道）的针对性测试。

重点守：① 脚本語法有效且 help/未知动词不依赖 playwright（快路径，沙盒外也能跑）；
② 注入函数把脚本以 0755 打进 /usr/local/bin；③ 脚本源码可被解析定位。
真实驱动（goto/click/断言）在沙盒内对着共享 Chrome 端到端验证，不在单测覆盖。
"""

from __future__ import annotations

import io
import py_compile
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
    m._config = SimpleNamespace(browser_mirror_enabled=True)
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


def _run_snippet(code: str, session: str | None) -> str:
    """在子进程里以给定 BLADE_SESSION_ID 环境加载 chrome 脚本并执行断言代码。"""
    import os

    env = dict(os.environ)
    env.pop("BLADE_CHROME_SOCK", None)
    if session is None:
        env.pop("BLADE_SESSION_ID", None)
    else:
        env["BLADE_SESSION_ID"] = session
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
