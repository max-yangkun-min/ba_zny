"""Validated channel facts attached to one incoming message."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class ChannelUser(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=128)
    name: str | None = Field(default=None, max_length=128)


class ChannelMessage(BaseModel):
    """One chat message as the channel shows it; ``text`` is Markdown."""

    model_config = ConfigDict(extra="forbid")

    message_id: str | None = Field(default=None, max_length=128)
    sender: ChannelUser
    # Display label chosen by the channel (it knows the user's time zone).
    time: str | None = Field(default=None, max_length=32)
    text: str = Field(max_length=2000)


class ChannelContext(BaseModel):
    model_config = ConfigDict(extra="forbid")

    channel: str = Field(min_length=1, max_length=64)
    chat_type: Literal["group", "private"]
    chat_id: str | None = Field(default=None, max_length=128)
    chat_name: str | None = Field(default=None, max_length=200)
    account_user_id: str = Field(min_length=1, max_length=128)
    sender: ChannelUser | None = None
    reply_to: ChannelMessage | None = None
    recent_messages: list[ChannelMessage] = Field(default_factory=list, max_length=30)
