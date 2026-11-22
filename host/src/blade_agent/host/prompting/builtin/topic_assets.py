"""Topic directory and message-scoped selections are independent Context atoms."""

from __future__ import annotations

import asyncio
from typing import cast

from blade_agent.host.prompting.assembler import DEFAULT_LOAD_TIMEOUT_SECONDS

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    ContextLoadContext,
    ContextSource,
    ContextValue,
    JsonValue,
    Present,
    Unavailable,
)
from blade_agent.host.topic_assets import TopicAssetSelection

TOPIC_ASSET_REFERENCES_ORDER = 369


async def load_topic_assets(context: ContextLoadContext):
    fetcher = context.services.topic_assets
    if fetcher is None:
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="chat-group-assets-read-failed")
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="topic-assets", form="diff", key="chat-group-assets"
            ),
            display={"title": "工作空间资产"},
        )
    )


async def load_frozen_topic_assets(context: ContextLoadContext):
    try:
        return await asyncio.wait_for(load_topic_assets(context), DEFAULT_LOAD_TIMEOUT_SECONDS)
    except TimeoutError:
        return Unavailable(error_code="chat-group-assets-read-failed")


async def load_topic_asset_references(context: ContextLoadContext):
    fetcher = context.services.topic_asset_references
    if fetcher is None:
        return Absent()
    selection = await fetcher(context)
    if not isinstance(selection, TopicAssetSelection):
        raise ValueError("invalid topic asset selection")
    if not selection.content:
        return Absent()
    return Present(
        ContextValue(
            content=selection.content,
            source=ContextSource(
                kind="topic-asset-references",
                form="snapshot",
                key="message-selection",
                data={
                    "refs": cast(JsonValue, [ref.to_dict() for ref in selection.refs]),
                    "replace_contribution": True,
                },
            ),
            display={"title": "本条消息引用的工作空间资产"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="chat-group-assets",
        order=346,
        load=load_topic_assets,
        update_format="diff",
    )
    registry.context(
        name="topic-asset-references",
        order=TOPIC_ASSET_REFERENCES_ORDER,
        load=load_topic_asset_references,
        failure_policy="fail",
        timeout_seconds=None,
    )
