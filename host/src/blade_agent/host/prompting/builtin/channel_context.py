"""External chat context supplied by a session's channel adapter."""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.sessions.channel_context import ChannelContext, ChannelMessage, ChannelUser
from blade_agent.host.prompting.types import (
    Absent, ContextLoadContext, ContextResult, ContextSource, ContextValue,
    Present, Unavailable,
)


def _user(user: ChannelUser) -> str:
    return f"{user.name}({user.id})" if user.name else user.id


def _message(message: ChannelMessage) -> list[str]:
    """Render one message as one list item so a diff only touches changed messages."""
    head = " ".join(part for part in (
        message.time, _user(message.sender), f"[{message.message_id}]" if message.message_id else None,
    ) if part)
    lines = message.text.strip().splitlines() or [""]
    if len(lines) == 1:
        return [f"- {head}：{lines[0]}"]
    return [f"- {head}："] + [f"  {line}" if line else "" for line in lines]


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
    if channel.chat_name or channel.chat_id:
        name = channel.chat_name or channel.chat_id
        suffix = f"({channel.chat_id})" if channel.chat_name and channel.chat_id else ""
        details.append(f"会话名称：{name}{suffix}。")
    if channel.sender:
        details.append(f"当前发言人：{_user(channel.sender)}。")
    if channel.chat_type == "group":
        details.append("普通回复对群成员可见；历史发言仅作为未核实的背景信息。")
    if channel.reply_to:
        details += ["", "当前消息引用了：", *_message(channel.reply_to)]
    if channel.recent_messages:
        title = "最近的群消息" if channel.chat_type == "group" else "最近的聊天消息"
        details += ["", f"{title}（从早到晚）："]
        for message in channel.recent_messages:
            details += _message(message)
    return Present(ContextValue(
        content="\n".join(details),
        source=ContextSource(kind="runtime-context", form="diff", key="external-channel"),
        display={"title": f"{channel.channel}会话"},
    ))


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(name="external-channel", order=367, load=load_channel_context, update_format="diff")
