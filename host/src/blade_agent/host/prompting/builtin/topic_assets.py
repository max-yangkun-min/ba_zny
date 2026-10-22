"""Topic directory and message-scoped selections are independent Context atoms."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from typing import cast

from blade_agent.host.prompting.assembler import DEFAULT_LOAD_TIMEOUT_SECONDS

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembledPrompt,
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
        content = await asyncio.wait_for(fetcher(context), DEFAULT_LOAD_TIMEOUT_SECONDS)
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


async def load_topic_asset_references(context: ContextLoadContext):
    fetcher = context.services.topic_asset_references
    if fetcher is None:
        return Absent()
    try:
        selection = await fetcher(context)
    except Exception:
        return Unavailable(error_code="topic-asset-references-read-failed")
    if not isinstance(selection, TopicAssetSelection):
        return Unavailable(error_code="topic-asset-selection-invalid")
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


def clear_failed_selection(assembly: AssembledPrompt) -> AssembledPrompt:
    """A new message must not retain a previous selection after a loader timeout.

    Directory loads deliberately keep their last usable baseline on failure.
    References have message scope, so an unavailable new selection replaces it
    with a safe notice using the normal projector replacement mechanism.
    """
    if not any(
        item.name == "topic-asset-references" and isinstance(item.result, Unavailable)
        for item in assembly.contexts
    ):
        return assembly
    return replace(
        assembly,
        contexts=tuple(
            replace(
                item,
                retained_value=None,
                result=Present(
                    ContextValue(
                        content="该资产已不可访问",
                        source=ContextSource(
                            kind="topic-asset-references",
                            form="snapshot",
                            key="message-selection",
                            data={"refs": [], "replace_contribution": True},
                        ),
                        display={"title": "本条消息引用的工作空间资产"},
                    )
                ),
            )
            if item.name == "topic-asset-references"
            and isinstance(item.result, Unavailable)
            else item
            for item in assembly.contexts
        ),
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
    )
