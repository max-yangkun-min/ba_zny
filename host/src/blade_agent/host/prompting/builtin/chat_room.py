"""协同空间的房间现场，作为一条可去重的 Context contribution。

内置智能体被协同空间叫醒时，需要知道：它在哪个房间、还有谁、以及**它还没读过的
那些消息**。这些是平台给的运行时信息，不是用户说的话。

早期实现把这些拼成一段字符串交给 ``engine.chat`` 当用户输入。那有三个问题：

1. 平台指令被持久化成「用户说过的话」，之后回溯历史会看到用户从没说过的东西；
2. 每轮都重复注入同一份名单和工具说明，无法去重；
3. 房间消息的作者边界被拍平成一个字符串，模型分不清哪句话是谁说的。

所以走标准通道：房间消息本体仍然由调用方作为这一轮的内容传入（它确实就是「谁说了
什么」，是这一轮要处理的东西），而**房间现场**（房间标识、成员名单、以及怎么说话
的说明）由这里贡献。``form="diff"``：名单没变就不产生新的注入。
"""

from __future__ import annotations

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


async def load_chat_room(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.chat_room
    if fetcher is None:
        # 续跑沿用上一版：这一轮没带房间现场不代表智能体已经离开空间。
        if context.previous_value is not None:
            return Present(context.previous_value)
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="chat-room-context-failed")
    if not content or not str(content).strip():
        return Absent()
    return Present(
        ContextValue(
            content=str(content),
            source=ContextSource(
                kind="chat-room",
                form="diff",
                key="room-membership",
            ),
            display={"title": "协同空间"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="chat-room",
        order=366,
        load=load_chat_room,
    )
