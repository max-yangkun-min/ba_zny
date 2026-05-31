"""LLM request hooks used by chat orchestration."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import logging
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler
from blade_agent.core.hooks import (
    LlmRequestHookInput,
    LlmRequestHookOutput,
    copy_messages,
)

from ..sessions.compaction import CompactionSkipped
from ..skills import SkillRegistry
from ..tool_host import (
    MutableLoopToolRegistry,
    ToolConflictError,
    ToolRegistry,
    ensure_mcp_providers_for_session_skills,
)
from .chat_compaction import _bind_event_handler

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class CompressLlmRequestHook:
    compactor: Any
    session_id: str
    history_store: Any
    context_builder: Any
    current_branch_tip_ref: list[str | None]
    current_turn_start_entry_id: str | None

    async def prepare_llm_request(
        self,
        request: LlmRequestHookInput,
    ) -> LlmRequestHookOutput | None:
        branch_tip = latest_branch_tip(self.history_store, self.current_branch_tip_ref[0])
        self.current_branch_tip_ref[0] = branch_tip

        archive_large_tool_results = getattr(self.compactor, "archive_large_tool_results", None)
        if not callable(archive_large_tool_results):
            return None
        context_entries = self.context_builder.build_llm_context_entries(branch_tip=branch_tip)
        current_turn_entries = entries_since(context_entries, self.current_turn_start_entry_id)
        if not current_turn_entries:
            return None
        try:
            _bind_event_handler(self.compactor, request.context._event_handler)
            result = archive_large_tool_results(
                session_id=self.session_id,
                branch_tip=branch_tip,
                context_entries=current_turn_entries,
                trigger="auto",
            )
        except CompactionSkipped:
            return None
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception(
                "LLM request hook failed for session %s",
                self.session_id,
            )
            return None
        if result is None:
            return None
        self.current_branch_tip_ref[0] = result.new_branch_tip
        prepared_history = self.context_builder.build_llm_context(
            branch_tip=result.new_branch_tip
        )
        system_messages = [
            message for message in request.messages if message.get("role") == "system"
        ]
        return LlmRequestHookOutput(
            messages=[
                *copy_messages(system_messages),
                *copy_messages(prepared_history),
            ],
        )


_SKILL_LOAD_TOOL_KEYS: dict[str, list[str]] = {
    "Agent": ["skill_id"],
    "GetSkillContent": ["skill_name", "skill_id"],
    "RunSkillTool": ["skill_id"],
}


def extract_skill_ids_from_messages(messages: list[dict[str, Any]]) -> frozenset[str]:
    ids: set[str] = set()
    for msg in messages:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            name = str(fn.get("name", ""))
            base = name.split(":", 1)[-1].strip() if ":" in name else name
            arg_keys = _SKILL_LOAD_TOOL_KEYS.get(base)
            if not arg_keys:
                continue
            try:
                args = json.loads(fn.get("arguments", "{}"))
            except (json.JSONDecodeError, TypeError):
                continue
            for key in arg_keys:
                sid = args.get(key, "")
                if isinstance(sid, str) and sid.strip():
                    ids.add(sid.strip())
    return frozenset(ids)


@dataclass(slots=True)
class McpInjectionLlmRequestHook:
    skill_registry: SkillRegistry
    global_tool_registry: ToolRegistry
    mode_registry: MutableLoopToolRegistry
    session_workspace: Path | None
    _seen_skill_ids: set[str] = field(default_factory=set)
    _injected_providers: set[str] = field(default_factory=set)

    async def prepare_llm_request(
        self, request: LlmRequestHookInput
    ) -> LlmRequestHookOutput | None:
        new_ids = extract_skill_ids_from_messages(request.messages) - self._seen_skill_ids
        if not new_ids:
            return None
        self._seen_skill_ids.update(new_ids)

        await ensure_mcp_providers_for_session_skills(
            skill_registry=self.skill_registry,
            tool_registry=self.global_tool_registry,
            primary_skill_id=None,
            bound_skill_id=None,
            extra_skill_ids=list(new_ids),
            session_workspace=self.session_workspace,
        )

        for provider_name in self.global_tool_registry.mcp_provider_names():
            if provider_name in self._injected_providers:
                continue
            entries = self.global_tool_registry.provider_as_dynamic_entries(provider_name)
            if not entries:
                continue
            try:
                self.mode_registry.load_dynamic_tools(entries)
                logger.debug(
                    "MCP 工具已注入 mode_registry provider=%s count=%d", provider_name, len(entries)
                )
            except ToolConflictError:
                pass
            self._injected_providers.add(provider_name)

        return None


def latest_branch_tip(history_store: Any, branch_tip: str | None) -> str | None:
    active_branch = getattr(history_store, "active_branch", None)
    if isinstance(active_branch, str) and active_branch:
        return active_branch
    return branch_tip


def entries_since(
    entries: list[dict[str, Any]],
    start_entry_id: str | None,
) -> list[dict[str, Any]]:
    if start_entry_id is None:
        return []
    for index, entry in enumerate(entries):
        if entry.get("id") == start_entry_id:
            return entries[index:]
    return []


async def compact_history_before_turn(
    *,
    compactor: Any,
    session_id: str,
    branch_tip: str | None,
    history_store: Any,
    context_builder: Any,
    event_handler: EventHandler | None,
) -> str | None:
    messages = context_builder.build_llm_context(branch_tip=branch_tip)
    history_entries = history_store.entries(branch_tip=branch_tip)
    if not compactor.should_run(messages, history_entries=history_entries):
        return None
    try:
        _bind_event_handler(compactor, event_handler)
        result = await compactor.run(
            session_id=session_id,
            branch_tip=branch_tip,
            cancel_event=asyncio.Event(),
            trigger="auto",
        )
    except CompactionSkipped:
        return None
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception(
            "failed to compact history before chat turn for session %s",
            session_id,
        )
        return None
    return result.new_branch_tip
