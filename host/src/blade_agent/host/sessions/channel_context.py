"""Validated channel facts attached to one incoming message."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class RecentChannelMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sender: str = Field(min_length=1, max_length=128)
    text: str = Field(max_length=300)


class ChannelContext(BaseModel):
    model_config = ConfigDict(extra="forbid")

    channel: str = Field(min_length=1, max_length=64)
    chat_type: Literal["group", "private"]
    chat_name: str | None = Field(default=None, max_length=200)
    account_user_id: str = Field(min_length=1, max_length=128)
    recent_messages: list[RecentChannelMessage] = Field(default_factory=list, max_length=8)
