"""Atomic root-loop step opening above ``agent_loop``."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from blade_agent.host.prompting.context_projector import (
    ContextProjection,
    ContextProjector,
    with_persisted_entry_ids,
)
from blade_agent.host.prompting.types import AssembledPrompt
from blade_agent.host.projections._context import emit_context_entry
from blade_agent.core.events import EventHandler


@dataclass(frozen=True, slots=True)
class OpenStepResult:
    assembly: AssembledPrompt
    projection: ContextProjection
    branch_tip: str | None
    user_entry_id: str | None
    history: list[dict[str, Any]]


async def open_step(
    *,
    session_id: str,
    assemble: Callable[[], Awaitable[AssembledPrompt]],
    projector: ContextProjector,
    context_builder: Any,
    history_store: Any,
    branch_tip: str | None,
    direct_user_entry: dict[str, Any] | None,
    event_handler: EventHandler | None = None,
) -> OpenStepResult:
    """Assemble, project, append Contexts, then append the direct user message."""
    assembly = await assemble()
    projection = await asyncio.to_thread(
        projector.project,
        session_id=session_id,
        context_builder=context_builder,
        expected=assembly.contexts,
        branch_tip=branch_tip,
    )
    current_tip = branch_tip
    persisted_context_ids: dict[str, str] = {}
    for entry in projection.history_entries:
        entry_id = history_store.append(entry, branch_tip=current_tip)
        current_tip = entry_id
        contribution_name = entry.get("data", {}).get("contribution_name")
        if isinstance(contribution_name, str):
            persisted_context_ids[contribution_name] = entry_id
        emit_context_entry(
            event_handler,
            session_id=session_id,
            entry_id=entry_id,
            entry=entry,
        )
    projection = with_persisted_entry_ids(projection, persisted_context_ids)

    user_entry_id = None
    if direct_user_entry is not None:
        user_entry_id = history_store.append(
            direct_user_entry,
            branch_tip=current_tip,
        )
        current_tip = user_entry_id

    history = await asyncio.to_thread(
        context_builder.build_llm_context,
        branch_tip=current_tip,
    )
    return OpenStepResult(
        assembly=assembly,
        projection=projection,
        branch_tip=current_tip,
        user_entry_id=user_entry_id,
        history=history,
    )
