"""Run-start Context loading: parallelism, ordering, diff, freeze, redaction."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.orchestrator import PromptBuilder
from blade_agent.host.prompting.assembler import PromptAssembler
from blade_agent.host.prompting.context_projector import (
    ContextProjector,
    context_revision,
    frozen_contexts_from_values,
)
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    AssembledContext,
    AssembledPrompt,
    AssemblyTrace,
    Absent,
    ContextLoadContext,
    ContextSource,
    ContextValue,
    Present,
    PriorContext,
    Unavailable,
)
from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore, SessionManager
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import (
    go_replay_baseline_binary as go_replay_baseline_binary,
    make_context_engine, run_go_context_turn,
)


def _value(content: str, *, kind: str = "test", key: str = "main") -> ContextValue:
    return ContextValue(
        content=content,
        source=ContextSource(kind=kind, form="snapshot", key=key),
        display={"title": "测试"},
    )


def _system() -> AssembledPrompt:
    return AssembledPrompt(
        system_prompt="system",
        contexts=(),
        trace=AssemblyTrace(system_sections=(), contexts=()),
    )


def _load_context() -> ContextLoadContext:
    return ContextLoadContext(
        snapshot=None,
        session_id="session-1",
        user_id="user-1",
        loop_name="root",
        start_reason="user",
    )


def _present(content: str, *, kind: str = "test", key: str = "main") -> Present:
    return Present(_value(content, kind=kind, key=key))


class _VisibleHistory:
    def __init__(self, entries: list[dict[str, Any]] | None = None) -> None:
        self.entries = entries or []

    def build_llm_context_entries(
        self, *, branch_tip: str | None = None
    ) -> list[dict[str, Any]]:
        return list(self.entries)


@pytest.mark.asyncio
async def test_all_sources_enter_load_before_any_completes() -> None:
    registry = PromptRegistry()
    release = asyncio.Event()
    entered: list[str] = []
    barrier = asyncio.Event()

    def make_loader(name: str):
        async def load(_ctx: ContextLoadContext) -> Present:
            entered.append(name)
            if len(entered) == 3:
                barrier.set()
            await release.wait()
            return _present(name, kind=name, key=name)

        return load

    for index, name in enumerate(("a", "b", "c")):
        registry.context(name=name, order=100 + index, load=make_loader(name))
    assembler = PromptAssembler(registry)

    task = asyncio.create_task(
        assembler.assemble_contexts(_load_context(), system=_system())
    )
    await asyncio.wait_for(barrier.wait(), timeout=1)
    assert sorted(entered) == ["a", "b", "c"]
    release.set()
    assembly = await asyncio.wait_for(task, timeout=1)
    assert [item.name for item in assembly.contexts] == ["a", "b", "c"]


@pytest.mark.asyncio
async def test_output_order_is_registry_order_not_completion_order() -> None:
    registry = PromptRegistry()
    completed: list[str] = []

    def make_loader(name: str, delay: float):
        async def load(_ctx: ContextLoadContext) -> Present:
            await asyncio.sleep(delay)
            completed.append(name)
            return _present(name, kind=name, key=name)

        return load

    registry.context(name="slow", order=10, load=make_loader("slow", 0.05))
    registry.context(name="fast", order=20, load=make_loader("fast", 0.0))
    assembler = PromptAssembler(registry)

    assembly = await assembler.assemble_contexts(_load_context(), system=_system())

    assert completed == ["fast", "slow"]
    assert [item.name for item in assembly.contexts] == ["slow", "fast"]


@pytest.mark.asyncio
async def test_slow_source_times_out_without_cancelling_siblings() -> None:
    registry = PromptRegistry()

    async def slow(_ctx: ContextLoadContext) -> Present:
        await asyncio.sleep(5)
        return _present("slow", kind="slow", key="slow")

    async def fast(_ctx: ContextLoadContext) -> Present:
        return _present("fast", kind="fast", key="fast")

    registry.context(name="slow", order=10, load=slow)
    registry.context(name="fast", order=20, load=fast)
    assembler = PromptAssembler(registry, load_timeout_seconds=0.05)

    assembly = await asyncio.wait_for(
        assembler.assemble_contexts(_load_context(), system=_system()), timeout=2
    )

    by_name = {item.name: item.result for item in assembly.contexts}
    assert by_name["fast"] == _present("fast", kind="fast", key="fast")
    assert isinstance(by_name["slow"], Unavailable)
    assert by_name["slow"].error_code == "context-load-timeout"


@pytest.mark.asyncio
async def test_failing_source_keeps_other_sources() -> None:
    registry = PromptRegistry()

    async def broken(_ctx: ContextLoadContext) -> Present:
        raise RuntimeError("boom")

    async def ok(_ctx: ContextLoadContext) -> Present:
        return _present("ok", kind="ok", key="ok")

    registry.context(name="broken", order=10, load=broken)
    registry.context(name="ok", order=20, load=ok)
    assembler = PromptAssembler(registry)

    assembly = await assembler.assemble_contexts(_load_context(), system=_system())

    by_name = {item.name: item.result for item in assembly.contexts}
    assert isinstance(by_name["broken"], Unavailable)
    assert by_name["broken"].error_code == "context-load-failed"
    assert by_name["ok"] == _present("ok", kind="ok", key="ok")


def test_unified_diff_publishes_patch_after_full_snapshot() -> None:
    source = ContextSource(kind="doc", form="snapshot", key="main")
    projector = ContextProjector()
    builder = _VisibleHistory()
    original = "alpha\nbeta\ngamma\n" + "\n".join(f"line {index}" for index in range(20))
    updated = original.replace("beta", "BETA")

    first = AssembledContext(
        name="doc",
        order=100,
        result=Present(
            ContextValue(
                content=original,
                source=source,
                display={"title": "文档"},
            )
        ),
        update_format="diff",
    )
    first_projection = projector.project(
        session_id="s1",
        context_builder=builder,
        expected=(first,),
        branch_tip=None,
    )
    assert len(first_projection.history_entries) == 1
    first_entry = first_projection.history_entries[0]
    assert first_entry["data"]["full_content"] == original
    assert first_entry["data"]["update_format"] == "snapshot"
    assert "alpha" in first_entry["message"]["content"]
    assert first_entry["data"]["revision"] == context_revision(source, original)

    builder.entries = [first_entry]
    prior = projector.prior_state(
        context_builder=builder, branch_tip=None, raw_entries=[first_entry]
    )
    second = AssembledContext(
        name="doc",
        order=100,
        result=Present(
            ContextValue(
                content=updated,
                source=source,
                display={"title": "文档"},
            )
        ),
        update_format="diff",
    )
    second_projection = projector.project(
        session_id="s1",
        context_builder=builder,
        expected=(second,),
        branch_tip=None,
        prior=prior,
        raw_entries=[first_entry],
    )
    assert len(second_projection.history_entries) == 1
    entry = second_projection.history_entries[0]
    assert entry["data"]["update_format"] == "diff"
    assert entry["data"]["full_content"] == updated
    assert entry["data"]["baseline_revision"] == first_entry["data"]["revision"]
    content = entry["message"]["content"]
    assert "-beta" in content and "+BETA" in content
    assert entry["data"]["revision"] == context_revision(source, updated)


def test_compacted_away_baseline_republishes_full_snapshot() -> None:
    source = ContextSource(kind="doc", form="snapshot", key="main")
    projector = ContextProjector()
    full = "alpha\nbeta\ngamma\n"
    entry = {
        "kind": "context",
        "loop_name": "root",
        "source": {"kind": "doc", "form": "snapshot", "key": "main"},
        "message": {"role": "user", "content": full},
        "data": {
            "contribution_name": "doc",
            "order": 100,
            "revision": context_revision(source, full),
            "action": "published",
            "reason": "initial",
            "supersedes_entry_id": None,
            "display": {"title": "文档"},
            "full_content": full,
            "update_format": "diff",
        },
    }
    builder = _VisibleHistory([])
    prior = projector.prior_state(
        context_builder=builder, branch_tip=None, raw_entries=[entry]
    )
    expected = AssembledContext(
        name="doc",
        order=100,
        result=Present(
            ContextValue(
                content="alpha\nBETA\ngamma\n",
                source=source,
                display={"title": "文档"},
            )
        ),
        update_format="diff",
    )

    projection = projector.project(
        session_id="s1",
        context_builder=builder,
        expected=(expected,),
        branch_tip=None,
        prior=prior,
        raw_entries=[entry],
    )

    published = projection.history_entries[0]
    assert published["data"]["update_format"] == "snapshot"
    assert "alpha\nBETA\ngamma" in published["message"]["content"]
    assert projection.projected[0].action == "published"


def test_frozen_contexts_rebuild_present_values() -> None:
    source = ContextSource(kind="doc", form="snapshot", key="main")
    prior = {
        "doc": PriorContext(
            value=ContextValue(content="full", source=source, display={}),
            content="full",
            baseline_available=True,
            order=100,
            update_format="diff",
        ),
        "missing": PriorContext(baseline_available=False, order=200),
    }

    contexts = frozen_contexts_from_values(prior)

    assert len(contexts) == 1
    assert contexts[0].name == "doc"
    assert contexts[0].update_format == "diff"
    assert isinstance(contexts[0].result, Present)


@pytest.mark.process
@pytest.mark.asyncio
@pytest.mark.parametrize("empty", [False, True], ids=["present", "empty"])
async def test_continuation_reuses_frozen_contexts_without_loading(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, empty: bool,
    go_replay_baseline_binary: Path,
) -> None:
    registry = PromptRegistry()
    load_calls: list[str] = []

    async def load_context(_ctx: ContextLoadContext) -> Present | Absent:
        load_calls.append("load")
        return Absent() if empty else _present("frozen baseline", kind="run", key="run")

    registry.context(name="run-context", order=100, load=load_context)
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    session_id = "session-continuation"
    manager.create_session(session_id, "intent", user_id="user-1")
    engine = make_context_engine(tmp_path, manager, prompt_builder=PromptBuilder(registry=registry.freeze()))
    await run_go_context_turn(engine, go_replay_baseline_binary, session_id, "hello", "done", monkeypatch)
    assert load_calls == ["load"]
    assert [entry["kind"] for entry in manager.history_store(session_id).entries()].count("context") == (0 if empty else 1)
    await run_go_context_turn(
        engine, go_replay_baseline_binary, session_id, "answer", "done", monkeypatch,
        run_input={"start_reason": "ask-user-resume"},
    )
    assert load_calls == ["load"], "continuation must not load again"
    entries = manager.history_store(session_id).entries()
    assert [entry["kind"] for entry in entries].count("context") == (0 if empty else 1)
    if not empty:
        assert next(entry for entry in entries if entry["kind"] == "context")["data"]["action"] == "published"


@pytest.mark.parametrize("changed", [False, True], ids=["same-revision", "new-revision"])
def test_compacted_diff_uses_rehydrated_full_baseline(
    tmp_path: Path, changed: bool,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    builder = ContextBuilder(store)
    projector = ContextProjector()
    original = "\n".join(f"line {index}" for index in range(20))
    updated = original.replace("line 10", "updated 10")
    expected = AssembledContext(
        name="doc", order=100, result=_present(original), update_format="diff",
    )

    def publish(item: AssembledContext) -> dict[str, Any]:
        projection = projector.project(
            session_id="s1", context_builder=builder, expected=(item,),
            branch_tip=store.active_branch, raw_entries=store.entries(),
        )
        entry = projection.history_entries[0]
        store.append(entry, branch_tip=store.active_branch)
        return entry

    publish(expected)
    baseline_id = store.active_branch
    expected = replace(expected, result=_present(updated))
    patch = publish(expected)
    assert patch["data"]["update_format"] == "diff"
    assert "line 0\n" not in patch["message"]["content"]
    store.append({
        "kind": "compaction", "loop_name": "root",
        "message": {"role": "user", "content": "summary"},
        "data": {"trigger": "auto", "summary_range": {
            "start_entry_id": baseline_id, "end_entry_id": baseline_id,
        }},
    }, branch_tip=store.active_branch)

    full = updated.replace("line 15", "updated 15") if changed else updated
    visible = builder.build_llm_context_entries(branch_tip=store.active_branch)
    baseline = next(entry for entry in visible if entry.get("data", {}).get("reason") == "compaction_baseline")
    assert original in baseline["message"]["content"]
    projection = projector.project(
        session_id="s1", context_builder=builder,
        expected=(replace(expected, result=_present(full)),),
        branch_tip=store.active_branch, raw_entries=store.entries(),
    )
    if changed:
        restored = projection.history_entries[0]
        assert restored["data"]["update_format"] == "diff"
        assert restored["data"]["baseline_revision"] == patch["data"]["revision"]
        assert restored["data"]["full_content"] == full
    else:
        assert projection.history_entries == ()


@pytest.mark.asyncio
async def test_failed_load_freezes_previous_value_for_compaction_recovery() -> None:
    registry = PromptRegistry()
    calls = 0

    async def unavailable(_ctx: ContextLoadContext) -> Unavailable:
        nonlocal calls
        calls += 1
        return Unavailable(error_code="offline")

    registry.context(name="doc", order=100, load=unavailable)
    previous = _value("last successful full content")
    assembly = await PromptAssembler(registry).assemble_contexts(
        replace(_load_context(), prior={"doc": PriorContext(
            value=previous, content=previous.content, baseline_available=True, order=100,
        )}), system=_system(),
    )
    projection = ContextProjector().project(
        session_id="s1", context_builder=_VisibleHistory(),
        expected=assembly.contexts, branch_tip=None,
    )

    assert calls == 1
    assert assembly.trace.contexts[0].error_code == "offline"
    assert projection.errors[0].error_code == "offline"
    assert projection.history_entries[0]["data"]["full_content"] == previous.content
    assert projection.history_entries[0]["data"]["update_format"] == "snapshot"


@pytest.mark.asyncio
@pytest.mark.parametrize("present", [False, True], ids=["empty", "present"])
@pytest.mark.parametrize("group_changed", [False, True], ids=["frozen", "group-thaw"])
async def test_continuation_reports_actual_frozen_connector_set(present, group_changed):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from blade_agent.host.orchestrator.runtime_services import RuntimeQueryServices
    from blade_agent.host.prompting.types import ContextServices

    value = ContextValue(
        content="frozen connector",
        source=ContextSource(kind="connector-catalog", form="catalog", key="connected-connectors"),
        display={"title": "已连接的服务"},
    )
    prior = {"connector-catalog": PriorContext(value=value, order=532)} if present else {}
    load = replace(
        _load_context(), start_reason="ask-user-resume", prior=prior,
        services=ContextServices(group_workspace=AsyncMock(return_value="new workspace") if group_changed else None),
    )
    assemble = AsyncMock(return_value=_system())
    runtime = SimpleNamespace(_prompt_builder=SimpleNamespace(assemble_contexts=assemble))
    prompt = SimpleNamespace(assemble_context=object(), assembly=_system())

    result = await RuntimeQueryServices._complete_prompt_assembly(runtime, prompt, load)

    assert result.contexts_frozen is not group_changed
    assert assemble.await_count == int(group_changed)
    connectors = [item for item in result.contexts if item.name == "connector-catalog"]
    assert len(connectors) == int(present and not group_changed)
    if connectors:
        assert connectors[0].result.value.content == "frozen connector"
