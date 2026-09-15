"""Injection policy (``refresh`` / ``once``): registration, transitions, evidence.

The projector's verdict must be a pure function of the branch history, so every
assertion here is written against persisted entries or the model-visible slice
rather than against projector-internal state.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.host.orchestrator.chat_hooks import ForcedCompactionContextRehydrator
from blade_agent.host.orchestrator.open_step import OpenStepResult, open_step
from blade_agent.host.prompting.assembler import PromptAssembler
from blade_agent.host.prompting.context_projector import (
    ContextProjection,
    ContextProjector,
)
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    AssembledPrompt,
    AssemblyTrace,
    ContextLoadContext,
    ContextSource,
    ContextValue,
    InjectionPolicy,
    Present,
)
from blade_agent.host.projections import ProjectionBuilder
from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore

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


def _expected(
    result: Any,
    *,
    policy: InjectionPolicy = "once",
) -> tuple[AssembledContext, ...]:
    return (
        AssembledContext(name=NAME, order=100, result=result, injection_policy=policy),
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
        session_id=SESSION,
        user_id="user-1",
        loop_name="root",
        start_reason="user",
    )


def _decisions(projection: ContextProjection) -> list[tuple[str, str]]:
    return [(item.action, item.reason) for item in projection.projected]


def _append_new_entries(
    store: JsonlHistoryStore,
    projection: ContextProjection,
    tip: str | None,
) -> str | None:
    for entry in projection.history_entries:
        tip = store.append(entry, branch_tip=tip)
    return tip


def _loop(
    store: JsonlHistoryStore,
    builder: ContextBuilder,
    projector: ContextProjector,
    expected: tuple[AssembledContext, ...],
    *,
    tip: str | None,
) -> tuple[ContextProjection, str | None]:
    """One logical loop: project once against the branch, then append what changed."""
    projection = projector.project(
        session_id=SESSION,
        context_builder=builder,
        expected=expected,
        branch_tip=tip,
    )
    return projection, _append_new_entries(store, projection, tip)


def _visible_contexts(builder: ContextBuilder, tip: str | None) -> list[str]:
    return [
        str(message.get("content"))
        for message in builder.build_llm_context(branch_tip=tip)
        if message.get("_context")
    ]


def _context_entries(store: JsonlHistoryStore, tip: str | None) -> list[dict[str, Any]]:
    return [
        entry for entry in store.entries(branch_tip=tip) if entry.get("kind") == "context"
    ]


class _Recorder:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


def _fold_context_out(
    store: JsonlHistoryStore,
    *,
    entry_id: str,
    branch_tip: str | None,
) -> str:
    """Append an ordinary compaction entry that folds one Context entry out."""
    return store.append(
        {
            "kind": "compaction",
            "loop_name": "root",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
            "data": {
                "summary_range": {"start_entry_id": entry_id, "end_entry_id": entry_id}
            },
        },
        branch_tip=branch_tip,
    )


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
async def test_once_injects_only_after_a_successful_load(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    attempts: list[str] = []

    async def load(_load_context: ContextLoadContext) -> Present:
        attempts.append("load")
        if len(attempts) == 1:
            raise RuntimeError("第一次读取失败")
        return _present("正文一")

    assembler, _calls = _registry(load)

    async def assemble(load_context: ContextLoadContext) -> AssembledPrompt:
        return await assembler.assemble_contexts(load_context, system=_system())

    async def loop(branch_tip: str | None) -> OpenStepResult:
        return await open_step(
            session_id=SESSION,
            assemble=assemble,
            projector=projector,
            context_builder=builder,
            history_store=store,
            branch_tip=branch_tip,
            direct_user_entry=None,
        )

    failed = await loop(None)
    assert _decisions(failed.projection) == [("retained", "unavailable")]
    assert failed.projection.errors[0].error_code == "context-load-failed"
    assert failed.projection.history_entries == ()
    assert _context_entries(store, failed.branch_tip) == []

    # 失败没有消耗 once，也没有写历史：下一个 loop 仍然可以注入。
    recovered = await loop(failed.branch_tip)
    assert _decisions(recovered.projection) == [("published", "initial")]
    assert attempts == ["load", "load"]
    assert len(_context_entries(store, recovered.branch_tip)) == 1


@pytest.mark.asyncio
async def test_once_holds_the_first_value_across_loads_and_removal(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    state: dict[str, Any] = {"mode": "present", "content": "正文一"}

    async def load(_load_context: ContextLoadContext) -> Any:
        mode = str(state["mode"])
        if mode == "absent":
            return Absent()
        if mode == "fail":
            raise RuntimeError("资料库不可用")
        return _present(str(state["content"]))

    assembler, calls = _registry(load)

    async def assemble(load_context: ContextLoadContext) -> AssembledPrompt:
        return await assembler.assemble_contexts(load_context, system=_system())

    async def loop(branch_tip: str | None) -> OpenStepResult:
        return await open_step(
            session_id=SESSION,
            assemble=assemble,
            projector=projector,
            context_builder=builder,
            history_store=store,
            branch_tip=branch_tip,
            direct_user_entry=None,
        )

    first = await loop(None)
    assert _decisions(first.projection) == [("published", "initial")]

    # 同一 source identity 换了内容也不再注入：模型手里的还是第一次那份。
    state["content"] = "正文二"
    consumed = await loop(first.branch_tip)
    assert _decisions(consumed.projection) == [("retained", "once-consumed")]
    assert consumed.projection.history_entries == ()
    assert _visible_contexts(builder, consumed.branch_tip) == [
        _visible_contexts(builder, first.branch_tip)[0]
    ]
    assert "正文二" not in _visible_contexts(builder, consumed.branch_tip)[0]

    # 读取失败保留最近一次成功值，不写历史，也不消耗 once。
    state["mode"] = "fail"
    failed = await loop(consumed.branch_tip)
    assert _decisions(failed.projection) == [("retained", "unavailable")]
    assert failed.projection.errors[0].error_code == "context-load-failed"
    assert failed.projection.history_entries == ()
    visible_after_failure = _visible_contexts(builder, failed.branch_tip)
    assert len(visible_after_failure) == 1
    assert "正文一" in visible_after_failure[0]

    # 明确移除后，once 允许同一 identity 再次注入。
    state["mode"] = "absent"
    removed = await loop(failed.branch_tip)
    assert _decisions(removed.projection) == [("removed", "removed")]

    state["mode"] = "present"
    restored = await loop(removed.branch_tip)
    assert _decisions(restored.projection) == [("published", "restored")]
    visible_after_restore = _visible_contexts(builder, restored.branch_tip)
    assert len(visible_after_restore) == 3
    assert "has been removed" in visible_after_restore[1]
    assert visible_after_restore[-1].startswith(
        "Refresh reason: the source was explicitly removed earlier and is provided again."
    )
    assert "正文二" in visible_after_restore[-1]
    assert calls == [1, 1, 1, 1, 1]


def test_refresh_republishes_with_a_model_visible_reason(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()

    initial, tip = _loop(
        store,
        builder,
        projector,
        _expected(_present("正文一"), policy="refresh"),
        tip=None,
    )
    assert _decisions(initial) == [("published", "initial")]
    first_entry_id = _context_entries(store, tip)[0]["id"]

    changed, tip = _loop(
        store,
        builder,
        projector,
        _expected(_present("正文二"), policy="refresh"),
        tip=tip,
    )
    assert _decisions(changed) == [("published", "changed")]
    assert changed.projected[0].supersedes_entry_id == first_entry_id
    visible = _visible_contexts(builder, tip)
    assert visible[-1].startswith(
        "Refresh reason: the previous snapshot for this context key no longer applies."
    )
    assert "正文一" in visible[0]
    assert "正文二" in visible[-1]

    removed, tip = _loop(
        store, builder, projector, _expected(Absent(), policy="refresh"), tip=tip
    )
    assert _decisions(removed) == [("removed", "removed")]

    restored, tip = _loop(
        store,
        builder,
        projector,
        _expected(_present("正文三"), policy="refresh"),
        tip=tip,
    )
    assert _decisions(restored) == [("published", "restored")]
    # 机器可读原因逐条落在历史条目上，流式与历史读的是同一批条目。
    assert [entry["data"]["reason"] for entry in _context_entries(store, tip)] == [
        "initial",
        "changed",
        "removed",
        "restored",
    ]


@pytest.mark.parametrize(
    ("policy", "expected"),
    [
        ("once", [("published", "initial"), ("retained", "once-consumed")]),
        ("refresh", [("published", "initial"), ("published", "initial")]),
    ],
    ids=["once", "refresh"],
)
def test_sibling_contributions_claiming_one_identity_do_not_double_inject(
    tmp_path: Path, policy: InjectionPolicy, expected: list[tuple[str, str]]
) -> None:
    """两个来源声明同一 (kind, key) 时，once 只让模型看到第一个成功快照。"""
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    expected_contexts = (
        AssembledContext(
            name="first", order=10, result=_present("正文一"), injection_policy=policy
        ),
        AssembledContext(
            name="second", order=20, result=_present("正文二"), injection_policy=policy
        ),
    )

    projection, tip = _loop(store, builder, projector, expected_contexts, tip=None)

    assert _decisions(projection) == expected
    published = [decision for decision in expected if decision[0] == "published"]
    assert len(_context_entries(store, tip)) == len(published)
    visible = _visible_contexts(builder, tip)
    assert "正文一" in visible[0]
    if policy == "once":
        assert len(visible) == 1
    else:
        # refresh 行为不变：按 order 各自发布，后者在正文里声明取代同 key 的快照。
        assert len(visible) == 2 and "正文二" in visible[1]


@pytest.mark.parametrize("field", ["key", "kind"], ids=["key", "kind"])
def test_once_publishes_again_when_the_source_identity_changes(
    tmp_path: Path, field: str
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()

    first, tip = _loop(
        store, builder, projector, _expected(_present("正文一")), tip=None
    )
    assert _decisions(first) == [("published", "initial")]

    other, tip = _loop(
        store,
        builder,
        projector,
        _expected(_present("正文一", **{field: "other"})),
        tip=tip,
    )

    assert _decisions(other) == [("published", "initial")]
    assert other.projected[0].visible_entry_id is None
    assert other.projected[0].supersedes_entry_id is None
    # 旧 identity 的条目不被误撤回，两条各自可见。
    assert len(_context_entries(store, tip)) == 2
    assert len(_visible_contexts(builder, tip)) == 2


def test_once_replacement_source_supersedes_previous_contribution(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    replacement = {"replace_contribution": True}

    first, tip = _loop(
        store,
        builder,
        projector,
        _expected(_present("选择 A", key="a", data=replacement)),
        tip=None,
    )
    second, tip = _loop(
        store,
        builder,
        projector,
        _expected(_present("选择 B", key="b", data=replacement)),
        tip=tip,
    )

    assert _decisions(first) == [("published", "initial")]
    assert _decisions(second) == [("published", "changed")]
    assert second.projected[0].supersedes_entry_id is not None
    visible = _visible_contexts(builder, tip)
    assert len(visible) == 2
    assert "选择 B" in visible[-1]


def test_once_uniqueness_comes_from_branch_history_not_process_memory(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    publisher = ContextProjector()

    first, tip = _loop(
        store, builder, publisher, _expected(_present("正文一")), tip=None
    )
    assert _decisions(first) == [("published", "initial")]

    # 另一个 worker / 重启后的进程：全新 projector，只拿到同一份分支历史。
    restarted = ContextProjector()
    second = restarted.project(
        session_id=SESSION,
        context_builder=builder,
        expected=_expected(_present("正文一")),
        branch_tip=tip,
    )

    assert _decisions(second) == [("retained", "unchanged")]
    assert second.history_entries == ()
    assert [entry["data"]["action"] for entry in _context_entries(store, tip)] == [
        "published"
    ]


def test_branch_change_recomputes_prior_without_process_memory(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    # 故意复用同一个 projector 实例，让它已经"见过"这个 session 和 identity。
    projector = ContextProjector()
    first, _tip = _loop(
        store, builder, projector, _expected(_present("正文一")), tip=None
    )
    assert _decisions(first) == [("published", "initial")]

    # 同 session 的另一条分支上什么都没发布过；进程内记忆在这里必须不起作用。
    other_builder = ContextBuilder(JsonlHistoryStore(tmp_path / "other-branch"))
    moved = projector.project(
        session_id=SESSION,
        context_builder=other_builder,
        expected=_expected(_present("正文一")),
        branch_tip=None,
    )

    assert _decisions(moved) == [("published", "initial")]
    assert moved.projected[0].visible_entry_id is None


@pytest.mark.asyncio
async def test_failed_load_restores_a_folded_out_value_and_keeps_the_error(
    tmp_path: Path,
) -> None:
    """失败保留对两种 policy 都是同一条 Projector 规则。

    条目被压缩折出可见切片后，失败轮次把上一成功值恢复回可见历史（不是新内容），
    同时把失败留在 errors 里；once 只按"模型现在看得到什么"判断，因此之后成功的
    新内容仍被抑制——这正是 once 的"同一会话固定快照"契约。
    """
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    state: dict[str, Any] = {"mode": "present", "content": "正文一"}

    async def load(_load_context: ContextLoadContext) -> Any:
        if state["mode"] == "fail":
            raise RuntimeError("资料库不可用")
        return _present(str(state["content"]))

    assembler, _calls = _registry(load)

    async def assemble(load_context: ContextLoadContext) -> AssembledPrompt:
        return await assembler.assemble_contexts(load_context, system=_system())

    async def loop(branch_tip: str | None) -> OpenStepResult:
        return await open_step(
            session_id=SESSION,
            assemble=assemble,
            projector=projector,
            context_builder=builder,
            history_store=store,
            branch_tip=branch_tip,
            direct_user_entry=None,
        )

    first = await loop(None)
    assert _decisions(first.projection) == [("published", "initial")]
    published_revision = first.projection.history_entries[0]["data"]["revision"]
    context_id = first.projection.projected[0].entry_id
    assert context_id is not None
    folded = _fold_context_out(store, entry_id=context_id, branch_tip=first.branch_tip)

    state["mode"] = "fail"
    failed = await loop(folded)
    assert _decisions(failed.projection) == [("published", "rehydrated")]
    assert failed.projection.errors[0].error_code == "context-load-failed"
    assert len(failed.projection.history_entries) == 1
    restored = failed.projection.history_entries[0]
    # 恢复的是上一成功值的同一条 revision：失败轮次不提交任何新内容。
    assert restored["data"]["revision"] == published_revision
    assert restored["data"]["full_content"] == "正文一"
    assert restored["message"]["content"].startswith(
        "Refresh reason: the previous snapshot is no longer in the visible history."
    )

    state["mode"] = "present"
    state["content"] = "正文二"
    later = await loop(failed.branch_tip)
    assert _decisions(later.projection) == [("retained", "once-consumed")]
    assert len(_visible_contexts(builder, later.branch_tip)) == 1


@pytest.mark.asyncio
async def test_once_is_rehydrated_without_reloading_within_the_same_loop(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()

    async def load(_load_context: ContextLoadContext) -> Present:
        return _present("正文一")

    assembler, calls = _registry(load)

    async def assemble(load_context: ContextLoadContext) -> AssembledPrompt:
        return await assembler.assemble_contexts(load_context, system=_system())

    opened = await open_step(
        session_id=SESSION,
        assemble=assemble,
        projector=projector,
        context_builder=builder,
        history_store=store,
        branch_tip=None,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "run"},
        },
    )
    assert calls == [1]
    context_id = opened.projection.projected[0].entry_id
    assert context_id is not None

    compaction_id = _fold_context_out(
        store, entry_id=context_id, branch_tip=opened.branch_tip
    )
    assert all(
        entry.get("kind") != "context"
        for entry in builder.build_llm_context_entries(branch_tip=compaction_id)
    )

    captured: list[ContextProjection] = []
    tip_ref: list[str | None] = [compaction_id]
    rehydrator = ForcedCompactionContextRehydrator(
        session_id=SESSION,
        history_store=store,
        context_builder=builder,
        projector=ContextProjector(),
        current_branch_tip_ref=tip_ref,
        assembly=opened.assembly,
        on_projection=captured.append,
    )
    output = await rehydrator.rehydrate_messages(
        [
            {"role": "system", "content": "system"},
            *builder.build_llm_context(branch_tip=compaction_id),
        ]
    )

    # 同一 logical loop 内的压缩恢复复用 assembly，不重新 load。
    assert calls == [1]
    assert _decisions(captured[0]) == [("published", "rehydrated")]
    restored = [message for message in output.messages if message.get("_context")]
    assert len(restored) == 1
    assert "Refresh reason: the previous snapshot is no longer in the visible history." in str(
        restored[0]["content"]
    )
    assert "正文一" in str(restored[0]["content"])


@pytest.mark.asyncio
async def test_cancelled_load_writes_no_context_entry(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)

    async def load(_load_context: ContextLoadContext) -> Present:
        raise asyncio.CancelledError()

    assembler, _calls = _registry(load)

    async def assemble(load_context: ContextLoadContext) -> AssembledPrompt:
        return await assembler.assemble_contexts(load_context, system=_system())

    with pytest.raises(asyncio.CancelledError):
        await open_step(
            session_id=SESSION,
            assemble=assemble,
            projector=ContextProjector(),
            context_builder=builder,
            history_store=store,
            branch_tip=None,
            direct_user_entry=None,
        )

    assert store.entries() == []


@pytest.mark.asyncio
async def test_once_injection_has_one_projection_for_stream_and_history(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    recorder = _Recorder()

    async def load(_load_context: ContextLoadContext) -> Present:
        return _present("正文一")

    assembler, _calls = _registry(load)

    async def assemble(load_context: ContextLoadContext) -> AssembledPrompt:
        return await assembler.assemble_contexts(load_context, system=_system())

    opened = await open_step(
        session_id=SESSION,
        assemble=assemble,
        projector=ContextProjector(),
        context_builder=builder,
        history_store=store,
        branch_tip=None,
        direct_user_entry=None,
        event_handler=recorder,
    )

    assert [event.type for event in recorder.events] == ["context:entry"]
    entry = recorder.events[0].payload["entry"]
    assert "full_content" not in entry["data"]
    assert entry["data"]["reason"] == "initial"

    streamed = ProjectionBuilder().on_event(recorder.events[0])
    historical = ProjectionBuilder().from_history(
        SimpleNamespace(
            entries=lambda **_: store.entries(branch_tip=opened.branch_tip)
        )
    )

    assert streamed is not None
    assert len(historical) == 1
    assert streamed.model_dump(mode="json") == historical[0].model_dump(mode="json")
    assert streamed.context_action == "published"
    assert "正文一" in str(streamed.context_content)
