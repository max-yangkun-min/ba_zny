"""已连接手机的 Context atom 与 sandbox-phone Skill。

验收点来自需求 6：无手机时不能产生空注入、手机集合不变时不重复注入、
内容只写模型猜不到的事实（名字/序列号/版本）、Skill 能整篇被读到。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.prompting.builtin.connected_phones import (
    _connected_phones_result,
    load_connected_phones,
)
from blade_agent.host.prompting.types import Absent, ContextLoadContext, Present, Unavailable

REPO_ROOT = Path(__file__).resolve().parents[2]


class _Services:
    def __init__(self, content: str | None) -> None:
        self.connected_phones = self._fetch
        self._content = content

    async def _fetch(self, _ctx: ContextLoadContext) -> str | None:
        return self._content


def _context(services: object) -> ContextLoadContext:
    return ContextLoadContext(  # type: ignore[call-arg]
        snapshot=None,
        session_id="s1",
        user_id="u1",
        loop_name="root",
        start_reason="user_message",
        services=services,
    )


def test_absent_without_phones() -> None:
    assert isinstance(_connected_phones_result(None), Absent)
    assert isinstance(_connected_phones_result(""), Absent)


def test_unchanged_is_not_reinjected() -> None:
    result = _connected_phones_result("__UNCHANGED__")
    assert isinstance(result, Unavailable)
    assert result.error_code == "connected-phones-unchanged"


def test_unavailable_is_reported_not_masked() -> None:
    result = _connected_phones_result("__UNAVAILABLE__")
    assert isinstance(result, Unavailable)
    assert result.error_code == "connected-phones-unavailable"


def test_present_uses_diff_form() -> None:
    result = _connected_phones_result("+ name: Pixel 8; adb_serial: SN-1; android: 15")
    assert isinstance(result, Present)
    source = result.value.source
    assert (source.kind, source.form, source.key) == (
        "runtime-context",
        "diff",
        "connected-phones",
    )
    assert result.value.display["title"] == "已连接的手机"


@pytest.mark.asyncio
async def test_loader_without_fetcher_is_absent() -> None:
    class NoPhonesServices:
        connected_phones = None

    assert isinstance(await load_connected_phones(_context(NoPhonesServices())), Absent)


@pytest.mark.asyncio
async def test_loader_failure_is_unavailable() -> None:
    class Broken:
        async def connected_phones(self, _ctx: ContextLoadContext) -> str:
            raise RuntimeError("boom")

    assert isinstance(await load_connected_phones(_context(Broken())), Unavailable)


@pytest.mark.asyncio
async def test_loader_passes_content_through() -> None:
    content = "+ name: Pixel 8; adb_serial: SN-1; android: 15"
    result = await load_connected_phones(_context(_Services(content)))
    assert isinstance(result, Present)
    assert result.value.content == content


def test_skill_stays_within_read_limit() -> None:
    """SKILL.md 加上行号前缀后必须小于 Read 的 20000 字符阈值。

    Read 返回的是带 `%6d\\t` 前缀的文本（每行多 7 个字符，行间另有换行），
    所以要按真实编号格式计算，而不是只看文件大小。
    """
    path = REPO_ROOT / "builtin" / "skills" / "sandbox-phone" / "SKILL.md"
    text = path.read_text(encoding="utf-8")
    lines = text.split("\n")
    rendered = sum(len(line) + 7 for line in lines) + max(len(lines) - 1, 0)
    assert rendered < 20000, f"sandbox-phone SKILL.md 渲染后 {rendered} 字符，超过 20000"


def test_skill_does_not_duplicate_adb_basics() -> None:
    """Skill 只写模型猜不到的部分。

    逐步命令清单和 adb 常识写进去只会腐烂，而模型本来就会。这里只校验最容易
    越界的那一类：把 `adb devices` 的每个子命令都列一遍。
    """
    path = REPO_ROOT / "builtin" / "skills" / "sandbox-phone" / "SKILL.md"
    text = path.read_text(encoding="utf-8")
    assert "adb --help" not in text
    assert "adb shell pm list packages" not in text


@pytest.mark.asyncio
async def test_async_fetcher_is_awaited() -> None:
    """注入的取数器可能是 async 的。

    手机那段要顺带问一次沙盒拿 adb 地址，那是 IO，只能是 async。曾经用
    `asyncio.to_thread` 去包它，拿到的是没被 await 的 coroutine，最后在
    json 序列化时炸成 "Object of type coroutine is not JSON serializable"——
    整轮对话直接 500。
    """

    async def fetcher(_ctx: ContextLoadContext) -> str:
        return "+ name: Pixel 8; adb_serial: SN-1; adb_address: 127.0.0.1:6433"

    class AsyncFetcher:
        connected_phones = staticmethod(fetcher)

    result = await load_connected_phones(_context(AsyncFetcher()))
    assert isinstance(result, Present)
    assert "127.0.0.1:6433" in result.value.content
