from __future__ import annotations

import asyncio
from datetime import date
import hashlib
from pathlib import Path
import threading
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.core.runtime.types import AgentLoopResult, ToolSpec
from blade_agent.host.llm.compat import DEFAULT_COMPAT
from blade_agent.host.llm.messages import prepare_messages_for_request
from blade_agent.host.instructions.reader import LocalInstructionFileSystem
from blade_agent.host.instructions.types import InstructionDiscoveryConfig
from blade_agent.host.network_env import NetworkEnv
from blade_agent.host.orchestrator import ChatOrchestrator, ChatRequest, PromptBuilder
from blade_agent.host.orchestrator.chat_hooks import ForcedCompactionContextRehydrator
from blade_agent.host.orchestrator.open_step import open_step
from blade_agent.host.projections import ProjectionBuilder
from blade_agent.host.prompting.context_projector import (
    ContextProjection,
    ContextProjector,
    PriorContextState,
    canonical_json,
    context_revision,
    latest_visible_context_entries,
    prior_context_state,
)
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    ContextServices,
    AssemblyTrace,
    ContextSource,
    ContextValue,
    Present,
    AssembledPrompt,
    Unavailable,
)
from blade_agent.host.sessions import (
    ContextBuilder,
    JsonlHistoryStore,
    MODES,
    ModeId,
    SessionManager,
)
from blade_agent.host.sessions.compaction import (
    CompactionConfig,
    Compactor,
    TokenCountResult,
)
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.cut_point import find_cut_point
from blade_agent.host.sessions.compaction.summarizer import Summarizer
from blade_agent.host.solutions import SolutionRegistry
from blade_agent.host.skills.registry import SkillMeta
from blade_agent.host.tool_host import ToolRegistry


def _value(content: str) -> ContextValue:
    return ContextValue(
        content=content,
        source=ContextSource(
            kind="test-context",
            form="snapshot",
            key="test-baseline",
            data={"fixture": True},
        ),
        display={"title": "测试上下文"},
    )


def _expected(result: Present | Absent | Unavailable) -> tuple[AssembledContext, ...]:
    return (AssembledContext(name="test-context", order=100, result=result),)


def _append_projection(
    store: JsonlHistoryStore,
    entries: tuple[dict[str, Any], ...],
    branch_tip: str | None,
) -> str | None:
    tip = branch_tip
    for entry in entries:
        tip = store.append(entry, branch_tip=tip)
    return tip


def _assembly(*items: AssembledContext) -> AssembledPrompt:
    return AssembledPrompt(
        system_prompt="system",
        contexts=tuple(items),
        trace=AssemblyTrace(system_sections=(), contexts=()),
    )


@pytest.mark.parametrize(
    ("name", "kind", "form", "key"),
    [
        ("agent-instructions", "agent-instructions", "instructions", "baseline"),
        ("skill-catalog", "skill-catalog", "catalog", "available-skills"),
        ("runtime-context", "runtime-context", "snapshot", "session-runtime"),
    ],
    ids=["instructions", "skills", "runtime"],
)
def test_context_lifecycle_matrix_covers_tool_result_and_refresh(
    tmp_path: Path,
    name: str,
    kind: str,
    form: str,
    key: str,
) -> None:
    """All durable Context contributors share one projector state machine."""
    store = JsonlHistoryStore(tmp_path / name)
    builder = ContextBuilder(store)
    projector = ContextProjector()
    order = {"agent-instructions": 100, "skill-catalog": 200, "runtime-context": 300}[name]

    def assembled(content: str | None) -> tuple[AssembledContext, ...]:
        return (
            AssembledContext(
                name=name,
                order=order,
                result=(
                    Absent()
                    if content is None
                    else Present(
                        ContextValue(
                            content=content,
                            source=ContextSource(kind=kind, form=form, key=key),
                            display={"title": name},
                        )
                    )
                ),
            ),
        )

    initial = projector.project(
        session_id="matrix",
        context_builder=builder,
        expected=assembled("v1"),
        branch_tip=None,
    )
    assert [(item.action, item.reason) for item in initial.projected] == [
        ("published", "initial")
    ]
    tip = _append_projection(store, initial.history_entries, None)

    # The hook runs after a closed tool result; the next projection must not
    # publish a duplicate while the contributor is unchanged.
    tool_id = store.append(
        {
            "kind": "tool_result",
            "data": {"tool_call_id": "matrix-call", "content": "done"},
        },
        branch_tip=tip,
    )

    retained = projector.project(
        session_id="matrix",
        context_builder=builder,
        expected=assembled("v1"),
        branch_tip=tool_id,
    )
    assert retained.projected[0].action == "retained"
    assert retained.history_entries == ()

    changed = projector.project(
        session_id="matrix",
        context_builder=builder,
        expected=assembled("v2"),
        branch_tip=tool_id,
    )
    assert (changed.projected[0].action, changed.projected[0].reason) == (
        "published",
        "changed",
    )
    changed_tip = _append_projection(store, changed.history_entries, tool_id)

    removed = projector.project(
        session_id="matrix",
        context_builder=builder,
        expected=assembled(None),
        branch_tip=changed_tip,
    )
    assert removed.projected[0].action == "removed"
    removed_tip = _append_projection(store, removed.history_entries, changed_tip)

    # Repeated refresh/rebuild sees the tombstone as the visible state and
    # emits no second removal.
    refreshed = projector.project(
        session_id="matrix",
        context_builder=ContextBuilder(store),
        expected=assembled(None),
        branch_tip=removed_tip,
    )
    assert refreshed.projected[0].action == "retained"
    assert refreshed.history_entries == ()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("contributor", "source_kind"),
    [
        ("agent-instructions-workspace-files", "agent-instructions"),
        ("skill-catalog", "skill-catalog"),
        ("runtime-working-directory", "runtime-context"),
    ],
    ids=["instructions-hook", "skills-hook", "cwd-hook"],
)
async def test_real_prompt_contributor_changes_publish_on_next_user_input(
    tmp_path: Path,
    contributor: str,
    source_kind: str,
) -> None:
    """The lifecycle matrix must exercise the real PromptBuilder contributors."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    instructions = workspace / "AGENTS.md"
    instructions.write_text("instructions-v1", encoding="utf-8")
    skill_path = "/skills/alpha/SKILL.md"
    state: dict[str, Any] = {
        "skills": [
            SkillMeta(
                skill_id="alpha",
                description="alpha description",
                md_path=skill_path,
                source_kind="container",
            )
        ],
        "cwd": str(workspace),
        "tree": ".\n└── first.txt",
        "tools": (),
    }
    prompt_builder = PromptBuilder(network_env_getter=lambda: NetworkEnv.OFFLINE)

    def instruction_config() -> InstructionDiscoveryConfig:
        fs = LocalInstructionFileSystem()
        return InstructionDiscoveryConfig(
            host_file_system=fs,
            workspace_file_system=fs,
            workspace_root=workspace,
            workspace_cwd=workspace,
            workspace_visible_root="/workspace",
        )

    async def assemble(_load_context=None) -> AssembledPrompt:
        result = prompt_builder.build_prompt(
            mode=MODES[ModeId.EXECUTING],
            session_id="real-contributor",
            base_prompt="base",
            today=date(2026, 8, 21),
            cwd=state["cwd"],
            user_workspace=workspace,
            tools=state["tools"],
            skills=state["skills"],
            instruction_config=instruction_config(),
        )
        assert result.assemble_context is not None
        return await prompt_builder.assemble(result.assemble_context)

    def context_for(assembly: AssembledPrompt) -> AssembledContext:
        return next(item for item in assembly.contexts if item.name == contributor)

    store = JsonlHistoryStore(tmp_path / "session")
    context_builder = ContextBuilder(store)
    projector = ContextProjector()
    first = await open_step(
        session_id="real-contributor",
        assemble=assemble,
        projector=projector,
        context_builder=context_builder,
        history_store=store,
        branch_tip=None,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "first"},
        },
    )
    first_context = context_for(first.assembly)
    assert isinstance(first_context.result, Present)
    assert first_context.result.value.source.kind == source_kind
    if contributor == "agent-instructions-workspace-files":
        assert "instructions-v1" in first_context.result.value.content
    elif contributor == "skill-catalog":
        assert "alpha" in first_context.result.value.content
    else:
        assert str(workspace) in first_context.result.value.content
    if contributor == "agent-instructions-workspace-files":
        instructions.write_text("instructions-v2", encoding="utf-8")
    elif contributor == "skill-catalog":
        state["skills"] = [
            SkillMeta(
                skill_id="alpha",
                description="alpha description",
                md_path="/skills/resynced/SKILL.md",
                source_kind="container",
            )
        ]
    else:
        state["cwd"] = str(tmp_path / "changed-workspace")
        state["tools"] = (
            ToolSpec(
                name="search:WebSearch",
                display_name="搜索",
                description="搜索资料",
                parameters={},
            ),
        )

    tool_tip = store.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "tool",
                "tool_call_id": "call-1",
                "content": "done",
            },
        },
        branch_tip=first.branch_tip,
    )
    assert store.entries(branch_tip=tool_tip)[-1]["id"] == tool_tip

    changed = await open_step(
        session_id="real-contributor",
        assemble=assemble,
        projector=projector,
        context_builder=context_builder,
        history_store=store,
        branch_tip=tool_tip,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "second"},
        },
    )
    changed_item = next(
        item for item in changed.projection.projected if item.name == contributor
    )
    assert (changed_item.action, changed_item.reason) == ("published", "changed")

    if contributor == "agent-instructions-workspace-files":
        instructions.unlink()
    elif contributor == "skill-catalog":
        state["skills"] = []
    else:
        # 只要会话有工作目录，这个原子就恒为 Present，构造不出 Absent。
        # removed 转换由说明文件和技能目录两个用例覆盖。
        return

    removed = await open_step(
        session_id="real-contributor",
        assemble=assemble,
        projector=projector,
        context_builder=context_builder,
        history_store=store,
        branch_tip=changed.branch_tip,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "third"},
        },
    )
    removed_item = next(
        item for item in removed.projection.projected if item.name == contributor
    )
    assert removed_item.action == "removed"


def test_projector_state_machine_and_context_history_shape(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()

    empty = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Absent()),
        branch_tip=None,
    )
    assert empty.projected == ()
    assert empty.history_entries == ()

    initial = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("版本一"))),
        branch_tip=None,
    )
    assert [(item.action, item.reason) for item in initial.projected] == [
        ("published", "initial")
    ]
    assert initial.history_entries[0]["source"] == {
        "kind": "test-context",
        "form": "snapshot",
        "key": "test-baseline",
        "version": 1,
        "data": {"fixture": True},
    }
    assert initial.history_entries[0]["data"]["contribution_name"] == "test-context"
    tip_v1 = _append_projection(store, initial.history_entries, None)
    assert tip_v1 is not None

    visible_messages = builder.build_llm_context(branch_tip=tip_v1)
    assert visible_messages == [
        {
            "role": "user",
            "content": (
                "Refresh reason: this context key is provided for the first time.\n"
                "Current context snapshot. This snapshot supersedes earlier "
                "snapshots with the same context key.\n\n版本一"
            ),
            "_context": True,
            "_entry_id": tip_v1,
        }
    ]
    assert "source" not in visible_messages[0]
    assert "data" not in visible_messages[0]

    retained = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("版本一"))),
        branch_tip=tip_v1,
    )
    assert retained.projected[0].action == "retained"
    assert retained.history_entries == ()

    changed = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("版本二"))),
        branch_tip=tip_v1,
    )
    assert (changed.projected[0].action, changed.projected[0].reason) == (
        "published",
        "changed",
    )
    assert changed.projected[0].supersedes_entry_id == tip_v1
    tip_v2 = _append_projection(store, changed.history_entries, tip_v1)

    unavailable = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Unavailable("temporary-read-error")),
        branch_tip=tip_v2,
    )
    assert unavailable.projected[0].action == "retained"
    assert unavailable.errors[0].error_code == "temporary-read-error"
    assert unavailable.history_entries == ()

    removed = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Absent()),
        branch_tip=tip_v2,
    )
    assert removed.projected[0].action == "removed"
    assert removed.history_entries[0]["message"]["content"] == (
        "This context (test-context / test-baseline) has been removed. "
        "Earlier snapshots with the same context key no longer apply."
    )
    removed_tip = _append_projection(store, removed.history_entries, tip_v2)
    removed_again = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Absent()),
        branch_tip=removed_tip,
    )
    assert removed_again.projected[0].action == "retained"
    assert removed_again.history_entries == ()


def test_revision_is_stable_canonical_json_with_unescaped_chinese() -> None:
    source = ContextSource(
        kind="测试",
        form="snapshot",
        key="基线",
        data={"ignored": "不参与 revision"},
    )
    canonical = canonical_json(
        {
            "source": {
                "version": 1,
                "key": "基线",
                "kind": "测试",
                "form": "snapshot",
            },
            "content": {"乙": 2, "甲": 1},
        }
    )
    expected = "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    assert "测试" in canonical
    assert "\\u6d4b" not in canonical
    assert context_revision(source, {"甲": 1, "乙": 2}) == expected


def test_context_internal_marker_is_not_sent_to_provider() -> None:
    prepared = prepare_messages_for_request(
        [{"role": "user", "content": "context", "_context": True}],
        DEFAULT_COMPAT,
    )

    assert prepared == [{"role": "user", "content": "context"}]


def test_projector_queries_visible_history_once_per_projection(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    delegate = ContextBuilder(store)

    class CountingContextBuilder:
        calls = 0
        branch_calls = 0

        def build_llm_context_entries(
            self, *, branch_tip: str | None = None
        ) -> list[dict[str, Any]]:
            self.calls += 1
            return delegate.build_llm_context_entries(branch_tip=branch_tip)

        def branch_entries(
            self, *, branch_tip: str | None = None
        ) -> list[dict[str, Any]]:
            self.branch_calls += 1
            return delegate.branch_entries(branch_tip=branch_tip)

    builder = CountingContextBuilder()
    ContextProjector().project(
        session_id="session-1",
        context_builder=builder,
        expected=(
            AssembledContext(
                name="one",
                order=100,
                result=Present(_value("one")),
            ),
            AssembledContext(
                name="two",
                order=200,
                result=Present(
                    ContextValue(
                        content="two",
                        source=ContextSource(
                            kind="test-two",
                            form="snapshot",
                            key="test-two",
                        ),
                        display={},
                    )
                ),
            ),
        ),
        branch_tip=None,
    )

    assert builder.calls == 1
    # 原始分支历史每次投影也只读一次，与来源数量无关。
    assert builder.branch_calls == 1


def test_projector_distinguishes_same_key_with_different_kinds(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()

    def assembled(name: str, order: int, kind: str, content: str) -> AssembledContext:
        return AssembledContext(
            name=name,
            order=order,
            result=Present(
                ContextValue(
                    content=content,
                    source=ContextSource(
                        kind=kind,
                        form="snapshot",
                        key="shared-key",
                    ),
                    display={},
                )
            ),
        )

    first = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=(
            assembled("one", 100, "kind-one", "one-v1"),
            assembled("two", 200, "kind-two", "two-v1"),
        ),
        branch_tip=None,
    )
    tip = _append_projection(store, first.history_entries, None)
    first_ids = [entry["id"] for entry in store.entries()]

    second = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=(
            assembled("one", 100, "kind-one", "one-v1"),
            assembled("two", 200, "kind-two", "two-v2"),
        ),
        branch_tip=tip,
    )

    assert [(item.name, item.action) for item in second.projected] == [
        ("one", "retained"),
        ("two", "published"),
    ]
    assert second.projected[1].supersedes_entry_id == first_ids[1]
    tip = _append_projection(store, second.history_entries, tip)

    third = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=(
            assembled("one", 100, "kind-one", "one-v2"),
            assembled("two", 200, "kind-two", "two-v2"),
        ),
        branch_tip=tip,
    )

    assert [(item.name, item.action) for item in third.projected] == [
        ("one", "published"),
        ("two", "retained"),
    ]
    assert third.projected[0].supersedes_entry_id == first_ids[0]


def test_projector_rehydrates_only_from_visible_history_and_respects_branch_tip(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    initial = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("旧值"))),
        branch_tip=None,
    )
    old_tip = _append_projection(store, initial.history_entries, None)
    assert old_tip is not None
    compaction_tip = store.append(
        {
            "kind": "compaction",
            "loop_name": "root",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
            "data": {
                "summary_range": {
                    "start_entry_id": old_tip,
                    "end_entry_id": old_tip,
                }
            },
        },
        branch_tip=old_tip,
    )
    assert all(
        entry.get("kind") != "context"
        for entry in builder.build_llm_context_entries(branch_tip=compaction_tip)
    )
    assert any(entry.get("kind") == "context" for entry in store.all_entries())
    assert prior_context_state(
        context_builder=builder, branch_tip=old_tip
    ).for_contribution("test-context").model_visible
    compacted_prior = prior_context_state(
        context_builder=builder, branch_tip=compaction_tip
    ).for_contribution("test-context")
    assert compacted_prior.baseline_available
    assert not compacted_prior.model_visible

    rehydrated = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("旧值"))),
        branch_tip=compaction_tip,
    )
    assert rehydrated.projected[0].reason == "rehydrated"

    # 换个从未见过这个 session 的 projector（进程重启 / 另一个 worker 等价），
    # 结论必须一样：恢复判定只来自历史，不来自进程内记忆。
    cold_projector = ContextProjector()
    cold = cold_projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("旧值"))),
        branch_tip=compaction_tip,
    )
    assert cold.projected[0].reason == "rehydrated"

    rewound = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("新值"))),
        branch_tip=old_tip,
    )
    assert rewound.projected[0].reason == "changed"
    assert rewound.projected[0].supersedes_entry_id == old_tip


@pytest.mark.asyncio
async def test_rewind_reprojects_current_instruction_file_from_selected_branch(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    instructions = workspace / "AGENTS.md"
    instructions.write_text("authoritative version one", encoding="utf-8")
    store = JsonlHistoryStore(tmp_path / "session")
    context_builder = ContextBuilder(store)
    projector = ContextProjector()
    prompt_builder = PromptBuilder()
    skill = SkillMeta(
        skill_id="fixture/rewind",
        description="回溯兼容能力",
        md_path="/runtime/skills/fixture/rewind/SKILL.md",
        source_kind="container",
    )

    async def _sandbox_agents_md(_ctx: Any) -> str:
        return instructions.read_text(encoding="utf-8")

    async def assemble_current(_load_context=None) -> AssembledPrompt:
        prompt = prompt_builder.build_prompt(
            mode=MODES[ModeId.EXECUTING],
            session_id="rewind-session",
            base_prompt="base",
            skills=[skill],
            today=date(2026, 8, 17),
            cwd=str(workspace),
            user_workspace=workspace,
        )
        assert prompt.assemble_context is not None
        return await prompt_builder.assemble(
            prompt.assemble_context,
            services=ContextServices(sandbox_agents_md=_sandbox_agents_md),
        )

    first = await open_step(
        session_id="rewind-session",
        assemble=assemble_current,
        projector=projector,
        context_builder=context_builder,
        history_store=store,
        branch_tip=None,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "first request"},
        },
    )
    first_chain = store.entries(branch_tip=first.branch_tip)
    first_instruction = next(
        entry
        for entry in first_chain
        if entry.get("kind") == "context"
        and entry.get("data", {}).get("contribution_name") == "sandbox-description"
    )
    first_assistant = store.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "first answer"},
        },
        branch_tip=first.branch_tip,
    )
    abandoned_user = store.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "abandoned request"},
        },
        branch_tip=first_assistant,
    )
    abandoned_assistant = store.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "abandoned answer"},
        },
        branch_tip=abandoned_user,
    )
    assert store.active_branch == abandoned_assistant

    instructions.write_text("authoritative version two", encoding="utf-8")
    rewound = await open_step(
        session_id="rewind-session",
        assemble=assemble_current,
        projector=projector,
        context_builder=context_builder,
        history_store=store,
        branch_tip=first_assistant,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "continue from rewind"},
        },
    )

    # rewind 后只有沙盒说明真的换了版本，其余原子一律 retained。
    projected = {
        item.name: (item.action, item.reason)
        for item in rewound.projection.projected
    }
    assert projected["sandbox-description"] == ("published", "changed")
    assert {
        action for name, (action, _reason) in projected.items()
        if name != "sandbox-description"
    } == {"retained"}
    rewound_chain = store.entries(branch_tip=rewound.branch_tip)
    assert abandoned_user not in {entry["id"] for entry in rewound_chain}
    assert abandoned_assistant not in {entry["id"] for entry in rewound_chain}
    changed_instruction = rewound_chain[-2]
    assert changed_instruction["kind"] == "context"
    assert changed_instruction["parent_id"] == first_assistant
    assert changed_instruction["data"]["supersedes_entry_id"] == first_instruction["id"]
    assert "authoritative version two" in changed_instruction["message"]["content"]
    assert rewound_chain[-1]["message"]["content"] == "continue from rewind"


@pytest.mark.asyncio
async def test_open_step_persists_contexts_before_direct_user_on_real_parent_chain(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    contexts = tuple(
        AssembledContext(
            name=f"test-{order}",
            order=order,
            result=Present(
                ContextValue(
                    content=f"context-{order}",
                    source=ContextSource(
                        kind=f"test-{order}",
                        form="snapshot",
                        key=f"key-{order}",
                    ),
                    display={},
                )
            ),
        )
        for order in (100, 200, 300)
    )

    async def assemble(_load_context=None) -> AssembledPrompt:
        return _assembly(*contexts)

    class Recorder:
        def __init__(self) -> None:
            self.events: list[Event] = []

        def on_event(self, item: Event) -> None:
            self.events.append(item)

    recorder = Recorder()

    opened = await open_step(
        session_id="session-1",
        assemble=assemble,
        projector=projector,
        context_builder=builder,
        history_store=store,
        branch_tip=None,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "direct user"},
        },
        event_handler=recorder,
    )
    chain = store.entries(branch_tip=opened.branch_tip)

    assert [entry["kind"] for entry in chain] == [
        "context",
        "context",
        "context",
        "message",
    ]
    assert [entry["data"]["order"] for entry in chain[:3]] == [100, 200, 300]
    assert chain[0]["parent_id"] is None
    assert [entry["parent_id"] for entry in chain[1:]] == [
        chain[0]["id"],
        chain[1]["id"],
        chain[2]["id"],
    ]
    assert opened.user_entry_id == chain[-1]["id"]
    assert [item.entry_id for item in opened.projection.projected] == [
        entry["id"] for entry in chain[:3]
    ]
    assert [item.type for item in recorder.events] == [
        "context:entry",
        "context:entry",
        "context:entry",
    ]
    assert [item.payload["entry"]["id"] for item in recorder.events] == [
        entry["id"] for entry in chain[:3]
    ]
    assert all("message" in item.payload["entry"] for item in recorder.events)
    assert recorder.events[1].payload["entry"]["message"]["content"].endswith(
        "context-200"
    )
    assert [message.get("_context", False) for message in opened.history] == [
        True,
        True,
        True,
        False,
    ]

    continuation_store = JsonlHistoryStore(tmp_path / "continuation")
    continuation = await open_step(
        session_id="session-2",
        assemble=assemble,
        projector=ContextProjector(),
        context_builder=ContextBuilder(continuation_store),
        history_store=continuation_store,
        branch_tip=None,
        direct_user_entry=None,
    )
    assert continuation.user_entry_id is None
    assert [entry["kind"] for entry in continuation_store.entries()] == [
        "context",
        "context",
        "context",
    ]


@pytest.mark.asyncio
async def test_open_step_projects_and_builds_history_off_event_loop() -> None:
    event_loop_thread = threading.get_ident()
    projection_threads: list[int] = []
    history_threads: list[int] = []

    prior_threads: list[int] = []

    class RecordingProjector:
        def prior_state(self, **_kwargs: Any) -> PriorContextState:
            prior_threads.append(threading.get_ident())
            return PriorContextState()

        def project(self, **_kwargs: Any) -> ContextProjection:
            projection_threads.append(threading.get_ident())
            return ContextProjection(projected=(), history_entries=(), errors=())

    class RecordingContextBuilder:
        def build_llm_context(self, *, branch_tip: str | None) -> list[dict[str, Any]]:
            assert branch_tip is None
            history_threads.append(threading.get_ident())
            return []

    class EmptyHistoryStore:
        def append(self, *_args: Any, **_kwargs: Any) -> str:
            raise AssertionError("no entries should be appended")

    result = await open_step(
        session_id="session-threading",
        assemble=lambda _load_context=None: asyncio.sleep(0, result=_assembly()),
        projector=RecordingProjector(),  # type: ignore[arg-type]
        context_builder=RecordingContextBuilder(),
        history_store=EmptyHistoryStore(),
        branch_tip=None,
        direct_user_entry=None,
    )

    assert result.history == []
    assert prior_threads and prior_threads[0] != event_loop_thread
    assert projection_threads and projection_threads[0] != event_loop_thread
    assert history_threads and history_threads[0] != event_loop_thread


@pytest.mark.asyncio
async def test_chat_orchestrator_opens_contexts_before_user_on_real_jsonl_chain(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    registry = PromptRegistry()
    system_render_count = 0

    def render_system(_context: Any) -> str:
        nonlocal system_render_count
        system_render_count += 1
        return "system"

    async def render_context(_context: Any) -> Present:
        return Present(_value("chat baseline"))

    registry.section(name="test-system", order=100, render=render_system)
    registry.context(name="test-context", order=100, render=render_context)
    prompt_builder = PromptBuilder(registry=registry.freeze())
    session_manager = SessionManager(
        tmp_path / "workspace",
        default_model="test-model",
    )
    session_id = "session-atomic"
    session_manager.create_session(session_id, "intent", user_id="user-1")
    captured: dict[str, Any] = {}

    async def fake_agent_loop(**kwargs: Any) -> AgentLoopResult:
        captured.update(kwargs)
        await kwargs["system_prompt_resolver"]()
        await kwargs["system_prompt_resolver"]()
        kwargs["on_entry"]({"role": "assistant", "content": "done"})
        return AgentLoopResult(output="done", turns_used=1)

    monkeypatch.setattr(
        "blade_agent.host.orchestrator.chat.agent_loop",
        fake_agent_loop,
    )
    orchestrator = ChatOrchestrator(
        llm=type("LLM", (), {"default_model": "test-model"})(),
        session_manager=session_manager,
        tool_registry=ToolRegistry(),
        prompt_builder=prompt_builder,
        solution_registry=SolutionRegistry.scan_builtin(),
    )

    result = await orchestrator.chat(ChatRequest(session_id=session_id, message="hello"))
    chain = session_manager.history_store(session_id).entries()

    assert result.output == "done"
    assert system_render_count == 2
    assert [entry["kind"] for entry in chain] == [
        "context",
        "message",
        "message",
    ]
    assert chain[1]["parent_id"] == chain[0]["id"]
    assert chain[2]["parent_id"] == chain[1]["id"]
    assert [message.get("_context", False) for message in captured["history"]] == [
        True,
        False,
    ]
    assert [message["_entry_id"] for message in captured["history"]] == [
        chain[0]["id"],
        chain[1]["id"],
    ]
    assert captured["decision_trace_resolver"]() == {
        "assembly": {
            "system_sections": [
                {
                    "name": "test-system",
                    "order": 100,
                    "status": "included",
                    "chars": len("system"),
                }
            ],
            "contexts": [
                {
                    "name": "test-context",
                    "order": 100,
                    "status": "present",
                    "chars": len("chat baseline"),
                    "source_kind": "test-context",
                    "source_form": "snapshot",
                    "source_key": "test-baseline",
                    "error_code": None,
                    "injection_policy": "refresh",
                }
            ],
        },
        "projection": {
            "contexts": [
                {
                    "name": "test-context",
                    "order": 100,
                    "action": "published",
                    "reason": "initial",
                    "revision": chain[0]["data"]["revision"],
                    "visible_entry_id": None,
                    "supersedes_entry_id": None,
                    "entry_id": chain[0]["id"],
                }
            ],
            "errors": [],
        },
    }


@pytest.mark.asyncio
async def test_forced_rehydrator_keeps_user_turn_context_after_tool_result(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    initial = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("runtime-v1"))),
        branch_tip=None,
    )
    tip = _append_projection(store, initial.history_entries, None)
    user_id = store.append(
        {"kind": "message", "message": {"role": "user", "content": "run"}},
        branch_tip=tip,
    )
    assistant_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "Bash", "arguments": "{}"},
                    }
                ],
            },
        },
        branch_tip=user_id,
    )
    tool_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "tool",
                "tool_call_id": "call-1",
                "content": "done",
            },
        },
        branch_tip=assistant_id,
    )

    tip_ref: list[str | None] = [tool_id]
    rehydrator = ForcedCompactionContextRehydrator(
        session_id="session-1",
        history_store=store,
        context_builder=builder,
        projector=projector,
        current_branch_tip_ref=tip_ref,
        assembly=_assembly(*_expected(Present(_value("runtime-v1")))),
    )
    output = await rehydrator.rehydrate_messages(
        [
            {"role": "system", "content": "system"},
            *builder.build_llm_context(branch_tip=tool_id),
        ]
    )
    chain = store.entries(branch_tip=tip_ref[0])
    assert chain[-1]["id"] == tool_id
    assert chain[-1]["parent_id"] == assistant_id
    context_messages = [message for message in output.messages if message.get("_context")]
    assert len(context_messages) == 1
    assert "runtime-v1" in context_messages[0]["content"]
    assert "runtime-v2" not in str(output.messages)


@pytest.mark.asyncio
async def test_forced_rehydrate_rebuilds_archive_only_tip_with_context_builder(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "archive-only")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    initial = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("stable context"))),
        branch_tip=None,
    )
    context_id = _append_projection(store, initial.history_entries, None)
    user_id = store.append(
        {"kind": "message", "message": {"role": "user", "content": "request"}},
        branch_tip=context_id,
    )
    assistant_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "Read", "arguments": "{}"},
                    }
                ],
            },
        },
        branch_tip=user_id,
    )
    tool_id = store.append(
        {
            "kind": "message",
            "message": {
                "role": "tool",
                "tool_call_id": "call-1",
                "content": "very large tool result",
            },
        },
        branch_tip=assistant_id,
    )
    archive_id = store.append(
        {
            "kind": "tool_result_archive",
            "data": {
                "archived_tool_calls": [
                    {
                        "entry_id": tool_id,
                        "tool_call_id": "call-1",
                        "replacement_content": "[archived tool result]",
                    }
                ]
            },
        },
        branch_tip=tool_id,
    )

    tip_ref: list[str | None] = [archive_id]
    rehydrator = ForcedCompactionContextRehydrator(
        session_id="session-1",
        history_store=store,
        context_builder=builder,
        projector=projector,
        current_branch_tip_ref=tip_ref,
        assembly=_assembly(*_expected(Present(_value("stable context")))),
    )
    output = await rehydrator.rehydrate_messages(
        [{"role": "system", "content": "system"}],
    )

    assert tip_ref[0] == archive_id
    assert any(message.get("_context") for message in output.messages)
    tool_messages = [message for message in output.messages if message.get("role") == "tool"]
    assert tool_messages == [
        {
            "role": "tool",
            "tool_call_id": "call-1",
            "content": "[archived tool result]",
            "_entry_id": tool_id,
        }
    ]


def test_context_messages_do_not_create_compaction_turns_or_summary_text() -> None:
    messages = [
        {"role": "user", "content": f"context-{index}", "_context": True}
        for index in range(3)
    ]
    messages.extend(
        [
            {"role": "user", "content": "turn one"},
            {"role": "assistant", "content": "answer one"},
            {"role": "user", "content": "turn two"},
            {"role": "assistant", "content": "answer two"},
        ]
    )
    cut = find_cut_point(
        messages,
        CompactionConfig(ratio=0.5, context_window=40_000),
        count_tokens=lambda items: len(items) * 10_000,
    )
    assert cut.keep_from_index == 5

    payload = Summarizer(object()).build_user_payload(messages, [])
    assert "context-0" not in payload
    assert "turn one" in payload


def test_forced_compaction_keeps_context_before_current_user(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path / "forced-context-order")
    context_id = store.append(
        {
            "kind": "context",
            "message": {"role": "user", "content": "stable context"},
        }
    )
    old_user_id = store.append(
        {"kind": "message", "message": {"role": "user", "content": "old"}},
        branch_tip=context_id,
    )
    old_assistant_id = store.append(
        {
            "kind": "message",
            "message": {"role": "assistant", "content": "old answer"},
        },
        branch_tip=old_user_id,
    )
    current_user_id = store.append(
        {
            "kind": "message",
            "message": {"role": "user", "content": "current"},
        },
        branch_tip=old_assistant_id,
    )
    forced_tip = store.append(
        {
            "kind": "compaction",
            "message": {"role": "user", "content": "summary"},
            "data": {
                "trigger": "forced_retry",
                "summary_range": {
                    "start_entry_id": context_id,
                    "end_entry_id": old_assistant_id,
                },
            },
        },
        branch_tip=current_user_id,
    )

    messages = ContextBuilder(store).build_llm_context(branch_tip=forced_tip)
    assert [message["content"] for message in messages] == [
        "summary",
        "stable context",
        "current",
    ]


class _FixedTokenCounter:
    def count_messages(self, _messages: list[dict[str, Any]]) -> TokenCountResult:
        return TokenCountResult(tokens=30_000, method="exact")


class _CapturingSummarizer:
    def __init__(self) -> None:
        self.messages: list[dict[str, Any]] = []

    async def summarize(
        self,
        messages: list[dict[str, Any]],
        _archived_files: list[Any],
        *,
        cancel_event: asyncio.Event,
    ) -> str:
        assert not cancel_event.is_set()
        self.messages = messages
        return "summary"


@pytest.mark.asyncio
async def test_compactor_folds_context_but_excludes_it_from_summary_input(
    tmp_path: Path,
) -> None:
    store = JsonlHistoryStore(tmp_path / "session")
    builder = ContextBuilder(store)
    projector = ContextProjector()
    initial = projector.project(
        session_id="session-1",
        context_builder=builder,
        expected=_expected(Present(_value("CONTEXT_SECRET"))),
        branch_tip=None,
    )
    assert initial.projected[0].reason == "initial"
    context_id = _append_projection(store, initial.history_entries, None)
    assert context_id is not None
    first_user = store.append(
        {"kind": "message", "message": {"role": "user", "content": "old user"}},
        branch_tip=context_id,
    )
    first_assistant = store.append(
        {
            "kind": "message",
            "message": {"role": "assistant", "content": "old answer"},
        },
        branch_tip=first_user,
    )
    second_user = store.append(
        {"kind": "message", "message": {"role": "user", "content": "new user"}},
        branch_tip=first_assistant,
    )
    tip = store.append(
        {
            "kind": "message",
            "message": {"role": "assistant", "content": "new answer"},
        },
        branch_tip=second_user,
    )
    summarizer = _CapturingSummarizer()
    compactor = Compactor(
        history_store=store,
        context_builder=builder,
        archiver=Archiver(tmp_path / "session"),
        summarizer=summarizer,  # type: ignore[arg-type]
        config=CompactionConfig(ratio=0.5, context_window=40_000),
        token_counter=_FixedTokenCounter(),
    )

    result = await compactor.run(
        session_id="session-1",
        branch_tip=tip,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    assert all("CONTEXT_SECRET" not in str(message) for message in summarizer.messages)
    assert any(entry.get("kind") == "context" for entry in store.all_entries())
    assert all(
        entry.get("kind") != "context"
        for entry in builder.build_llm_context_entries(branch_tip=result.new_branch_tip)
    )

    async def assemble(_load_context=None) -> AssembledPrompt:
        return _assembly(*_expected(Present(_value("CONTEXT_SECRET"))))

    opened = await open_step(
        session_id="session-1",
        assemble=assemble,
        projector=projector,
        context_builder=builder,
        history_store=store,
        branch_tip=result.new_branch_tip,
        direct_user_entry={
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "next request"},
        },
    )
    assert [(item.action, item.reason) for item in opened.projection.projected] == [
        ("published", "rehydrated")
    ]
    context_messages = [
        message for message in opened.history if message.get("_context")
    ]
    assert len(context_messages) == 1
    assert context_messages[0]["content"].endswith("CONTEXT_SECRET")
    assert opened.history.index(context_messages[0]) < len(opened.history) - 1
    visible_entries = builder.build_llm_context_entries(branch_tip=opened.branch_tip)
    historical = ProjectionBuilder().from_history(
        SimpleNamespace(entries=lambda **_: visible_entries),
    )
    historical_contexts = [turn for turn in historical if turn.kind == "context"]
    assert len(historical_contexts) == 1
    assert historical_contexts[0].context_action == "published"
    assert historical_contexts[0].context_kind == "test-context"
    assert historical_contexts[0].context_content.endswith("CONTEXT_SECRET")


@pytest.mark.asyncio
async def test_retired_identities_are_tombstoned_once_then_stay_quiet(
    tmp_path: Path,
) -> None:
    """跨版本恢复的老会话要撤回拆分前的混合快照，且只撤回一次。

    投影器只遍历当前注册项，所以没有墓碑的话，那些旧快照会永远留在模型可见
    历史里，连用户删掉说明文件之后都撤不回来——它们的 key 再也不会被更新。
    """
    from blade_agent.host.prompting.builtin.retired_contexts import (
        RETIRED_CONTRIBUTION_NAMES,
    )

    store = JsonlHistoryStore(tmp_path / "legacy")
    context_builder = ContextBuilder(store)
    projector = ContextProjector()

    tip = None
    for name in RETIRED_CONTRIBUTION_NAMES:
        tip = store.append(
            {
                "kind": "context",
                "loop_name": "root",
                "source": {"kind": name, "form": "snapshot", "key": "legacy"},
                "message": {"role": "user", "content": f"legacy {name}"},
                "data": {
                    "contribution_name": name,
                    "order": 100,
                    "revision": f"sha256:{name}",
                    "action": "published",
                    "reason": "initial",
                    "supersedes_entry_id": None,
                    "display": {},
                },
            },
            branch_tip=tip,
        )

    expected = tuple(
        AssembledContext(name=name, order=10 + index, result=Absent())
        for index, name in enumerate(RETIRED_CONTRIBUTION_NAMES)
    )
    first = projector.project(
        session_id="legacy-session",
        context_builder=context_builder,
        expected=expected,
        branch_tip=tip,
    )
    assert [item.action for item in first.projected] == ["removed"] * len(expected)
    for entry in first.history_entries:
        tip = store.append(entry, branch_tip=tip)

    # 再来一轮不能重复撤回。
    second = projector.project(
        session_id="legacy-session",
        context_builder=context_builder,
        expected=expected,
        branch_tip=tip,
    )
    assert [item.action for item in second.projected] == ["retained"] * len(expected)
    assert second.history_entries == ()


@pytest.mark.asyncio
async def test_legacy_workspace_snapshot_is_preserved_when_discovery_fails(
    tmp_path: Path,
) -> None:
    """升级首轮扫描失败时保留旧快照，不能丢掉其中的工作区说明。"""
    store = JsonlHistoryStore(tmp_path / "legacy-project")
    tip = store.append(
        {
            "kind": "context",
            "loop_name": "root",
            "source": {
                "kind": "agent-instructions",
                "form": "instructions",
                "key": "workspace",
            },
            "message": {"role": "user", "content": "OLD WORKSPACE\nOLD PROJECT"},
            "data": {
                "contribution_name": "agent-instructions-workspace",
                "order": 520,
                "revision": "sha256:legacy-combined",
                "action": "published",
                "reason": "initial",
                "supersedes_entry_id": None,
                "display": {},
            },
        }
    )
    expected = (
        AssembledContext(
            name="agent-instructions-workspace",
            order=519,
            result=Unavailable(error_code="agent-instructions-discovery-failed"),
        ),
        AssembledContext(
            name="agent-instructions-workspace-files",
            order=520,
            result=Unavailable(error_code="agent-instructions-discovery-failed"),
        ),
        AssembledContext(
            name="agent-instructions-chat-group",
            order=525,
            result=Present(
                ContextValue(
                    content="CURRENT PROJECT",
                    source=ContextSource(
                        kind="agent-instructions",
                        form="instructions",
                        key="chat-group",
                    ),
                    display={},
                )
            ),
        ),
    )

    projection = ContextProjector().project(
        session_id="legacy-project-session",
        context_builder=ContextBuilder(store),
        expected=expected,
        branch_tip=tip,
    )

    assert [(item.name, item.action) for item in projection.projected] == [
        ("agent-instructions-workspace", "retained"),
        ("agent-instructions-workspace-files", "retained"),
        ("agent-instructions-chat-group", "published"),
    ]
    assert [entry["data"]["contribution_name"] for entry in projection.history_entries] == [
        "agent-instructions-chat-group",
    ]


@pytest.mark.asyncio
async def test_successful_workspace_scan_retires_legacy_mixed_snapshot(
    tmp_path: Path,
) -> None:
    """扫描成功时旧混合快照退场，最终只留下移除标记和纯工作区快照。"""
    content = "UNCHANGED WORKSPACE"
    legacy_content = f"{content}\nOLD PROJECT"
    old_source = {
        "kind": "agent-instructions",
        "form": "instructions",
        "key": "workspace",
    }
    store = JsonlHistoryStore(tmp_path / "legacy-workspace")
    tip = store.append(
        {
            "kind": "context",
            "loop_name": "root",
            "source": old_source,
            "message": {"role": "user", "content": legacy_content},
            "data": {
                "contribution_name": "agent-instructions-workspace",
                "order": 520,
                "revision": context_revision(old_source, legacy_content),
                "action": "published",
                "reason": "initial",
                "supersedes_entry_id": None,
                "display": {},
            },
        }
    )
    expected = (
        AssembledContext(
            name="agent-instructions-workspace",
            order=519,
            result=Absent(),
        ),
        AssembledContext(
            name="agent-instructions-workspace-files",
            order=520,
            result=Present(
                ContextValue(
                    content=content,
                    source=ContextSource(
                        kind="agent-instructions",
                        form="instructions",
                        key="workspace-files",
                    ),
                    display={},
                )
            ),
        ),
    )

    projection = ContextProjector().project(
        session_id="legacy-workspace-session",
        context_builder=ContextBuilder(store),
        expected=expected,
        branch_tip=tip,
    )

    assert [(item.name, item.action) for item in projection.projected] == [
        ("agent-instructions-workspace", "removed"),
        ("agent-instructions-workspace-files", "published"),
    ]
    assert [entry["source"]["key"] for entry in projection.history_entries] == [
        "workspace",
        "workspace-files",
    ]
    migrated_tip = _append_projection(store, projection.history_entries, tip)
    visible = ContextBuilder(store).build_llm_context_entries(branch_tip=migrated_tip)
    latest = latest_visible_context_entries(visible)
    assert set(latest) == {
        ("agent-instructions", "workspace"),
        ("agent-instructions", "workspace-files"),
    }
    assert latest[("agent-instructions", "workspace")]["data"]["action"] == "removed"
    workspace_files = latest[("agent-instructions", "workspace-files")]
    assert workspace_files["message"]["content"].endswith(content)
    assert "OLD PROJECT" not in workspace_files["message"]["content"]


def test_latest_visible_context_entries_drops_superseded_identity() -> None:
    selected = {
        "id": "ctx-selected",
        "kind": "context",
        "source": {"kind": "knowledge-base-notes", "key": "selection:3"},
        "data": {"contribution_name": "knowledge-base-notes"},
    }
    cleared = {
        "id": "ctx-cleared",
        "kind": "context",
        "source": {"kind": "knowledge-base-notes", "key": "selection:none"},
        "data": {
            "contribution_name": "knowledge-base-notes",
            "supersedes_entry_id": "ctx-selected",
        },
    }
    selected_again = {
        "id": "ctx-selected-again",
        "kind": "context",
        "source": {"kind": "knowledge-base-notes", "key": "selection:3"},
        "data": {
            "contribution_name": "knowledge-base-notes",
            "supersedes_entry_id": "ctx-cleared",
        },
    }

    latest = latest_visible_context_entries([selected, cleared, selected_again])

    assert latest == {("knowledge-base-notes", "selection:3"): selected_again}


@pytest.mark.asyncio
async def test_retired_identities_produce_nothing_for_new_sessions(
    tmp_path: Path,
) -> None:
    """新会话从没有过这些身份，墓碑必须完全不出声。"""
    from blade_agent.host.prompting.builtin.retired_contexts import (
        RETIRED_CONTRIBUTION_NAMES,
    )

    store = JsonlHistoryStore(tmp_path / "fresh")
    projector = ContextProjector()
    projection = projector.project(
        session_id="fresh-session",
        context_builder=ContextBuilder(store),
        expected=tuple(
            AssembledContext(name=name, order=10 + index, result=Absent())
            for index, name in enumerate(RETIRED_CONTRIBUTION_NAMES)
        ),
        branch_tip=None,
    )
    assert projection.projected == ()
    assert projection.history_entries == ()
