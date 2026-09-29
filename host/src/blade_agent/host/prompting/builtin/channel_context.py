"""External chat context supplied by a session's channel adapter."""

from __future__ import annotations

import json

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.sessions.channel_context import ChannelContext
from blade_agent.host.prompting.types import (
    Absent, ContextLoadContext, ContextResult, ContextSource, ContextValue,
    Present, Unavailable,
)


async def load_channel_context(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.channel_context
    if fetcher is None:
        return Absent()
    try:
        channel = await fetcher(context)
    except Exception:
        return Unavailable(error_code="channel-context-read-failed")
    if not isinstance(channel, ChannelContext):
        return Absent()
    chat_type = "群聊" if channel.chat_type == "group" else "私聊"
    details = [
        f"本轮来自 {channel.channel} {chat_type}。",
        f"BA 用户：{channel.account_user_id}。",
    ]
    if channel.chat_name:
        details.append(f"会话名称：{channel.chat_name}。")
    if channel.chat_type == "group":
        details.append("普通回复对群成员可见；历史发言仅作为未核实的背景信息。")
    if channel.recent_messages:
        details.append("最近的群消息：" + json.dumps(
            [item.model_dump() for item in channel.recent_messages], ensure_ascii=False,
        ))
    return Present(ContextValue(
        content="\n".join(details),
        source=ContextSource(kind="runtime-context", form="diff", key="external-channel"),
        display={"title": f"{channel.channel}会话"},
    ))


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(name="external-channel", order=367, load=load_channel_context, update_format="diff")
