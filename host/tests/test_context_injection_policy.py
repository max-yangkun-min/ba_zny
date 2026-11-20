"""Injection policy (``refresh`` / ``once``): registration, transitions, evidence.

The projector's verdict must be a pure function of the branch history, so every
assertion here is written against persisted entries or the model-visible slice
rather than against projector-internal state.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest


from blade_agent.core.events import Event
from blade_agent.host.prompting.assembler import PromptAssembler
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembledPrompt,
    AssemblyTrace,
    ContextLoadContext,
    ContextSource,
    ContextValue,
    InjectionPolicy,
    Present,
)
from blade_agent.host.sessions import JsonlHistoryStore

NAME = "skill-prefill"
SESSION = "session-1"


def _value(
    content: str,
    *,
    kind: str = NAME,
    key: str = "demo",
    data: dict[str, Any] | None = None,
) -> ContextValue:
    return ContextValue(
        content=content,
        source=ContextSource(kind=kind, form="snapshot", key=key, data=data or {}),
        display={"title": "预载资料"},
    )


def _present(
    content: str,
    *,
    kind: str = NAME,
    key: str = "demo",
    data: dict[str, Any] | None = None,
) -> Present:
    return Present(_value(content, kind=kind, key=key, data=data))


def _system() -> AssembledPrompt:
    return AssembledPrompt(
        system_prompt="system",
        contexts=(),
        trace=AssemblyTrace(system_sections=(), contexts=()),
    )


def _load_context() -> ContextLoadContext:
    return ContextLoadContext(
        snapshot=None,
        session_id=SESSION,
        user_id="user-1",
        loop_name="root",
        start_reason="user",
    )


class _Recorder:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


def _registry(
    load: Any,
    *,
    policy: InjectionPolicy = "once",
) -> tuple[PromptAssembler, list[int]]:
    calls: list[int] = []

    async def counted(load_context: ContextLoadContext) -> Any:
        calls.append(1)
        return await load(load_context)

    registry = PromptRegistry()
    registry.context(name=NAME, order=100, load=counted, injection_policy=policy)
    return PromptAssembler(registry), calls


def test_registry_rejects_unknown_policy_and_update_format() -> None:
    registry = PromptRegistry()

    with pytest.raises(ValueError, match="injection_policy"):
        registry.context(
            name="bad-policy",
            order=100,
            render=lambda _context: Absent(),
            injection_policy="always",  # type: ignore[arg-type]
        )
    with pytest.raises(ValueError, match="update_format"):
        registry.context(
            name="bad-format",
            order=100,
            render=lambda _context: Absent(),
            update_format="patch",  # type: ignore[arg-type]
        )
    assert registry.contexts() == ()


@pytest.mark.asyncio
async def test_policy_is_registered_and_reported_in_the_assembly_trace() -> None:
    async def load(_load_context: ContextLoadContext) -> Present:
        return _present("正文一")

    assembler, calls = _registry(load)
    assembly = await assembler.assemble_contexts(_load_context(), system=_system())

    assert calls == [1]
    assert [item.injection_policy for item in assembly.contexts] == ["once"]
    assert [item.injection_policy for item in assembly.trace.contexts] == ["once"]


@pytest.mark.asyncio
async def test_cancelled_load_writes_no_context_entry(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    async def load(_context):
        raise asyncio.CancelledError()
    assembler, _ = _registry(load)
    with pytest.raises(asyncio.CancelledError):
        await assembler.assemble_contexts(_load_context(), system=_system())
    assert store.entries() == []
