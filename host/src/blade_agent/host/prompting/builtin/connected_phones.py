"""Connected phone metadata as a projected, diff-capable Context atom.

手机接进沙盒之后，``adb devices`` 里就多了一台设备。模型自己猜不到的是**这台
设备属于用户**、叫什么名字、对应哪个序列号——所以只注入这些事实，不注入操作
步骤（那是 ``sandbox-phone`` Skill 的事）。

与 ``connected_computers`` 同一个形态：``form="diff"``，手机集合没变化时不产生
新的注入。
"""
from __future__ import annotations

import inspect

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    ContextLoadContext,
    ContextResult,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)


def _connected_phones_result(content: str | None) -> ContextResult:
    if content == "__UNCHANGED__":
        return Unavailable(error_code="connected-phones-unchanged")
    if content == "__UNAVAILABLE__":
        return Unavailable(error_code="connected-phones-unavailable")
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="runtime-context",
                form="diff",
                key="connected-phones",
            ),
            display={"title": "已连接的手机"},
        )
    )


async def load_connected_phones(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.connected_phones
    if fetcher is None:
        return Absent()
    try:
        content = fetcher(context)
        # 取数器可能在同步上下文里注册（server 侧的差异计算），也可能要在
        # 这里顺带查一次沙盒拿 adb 地址——后者是 IO，只能 await。
        if inspect.isawaitable(content):
            content = await content
    except Exception:
        return Unavailable(error_code="connected-phones-read-failed")
    return _connected_phones_result(content)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="runtime-connected-phones",
        # 紧跟在 remote computers（360）后面：两者都是"用户自己接进来的机器"。
        order=361,
        load=load_connected_phones,
    )
