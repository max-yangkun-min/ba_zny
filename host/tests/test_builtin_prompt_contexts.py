from __future__ import annotations

from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.network_env import NetworkEnv
from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    Present,
    AssembledPrompt,
    Unavailable,
)
from blade_agent.host.sessions import ContextBuilder, JsonlHistoryStore, MODES, ModeId


def _skill(skill_id: str, path: str) -> Any:
    return SimpleNamespace(
        skill_id=skill_id,
        description=f"{skill_id} description",
        md_path=path,
        source_kind="container",
    )


async def _assemble(builder: PromptBuilder, **kwargs: Any) -> AssembledPrompt:
    result = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt="base",
        sandbox_agents_md="stable agents",
        today=date(2026, 8, 17),
        **kwargs,
    )
    assert result.assemble_context is not None
    return await builder.assemble(result.assemble_context)


def _named_context(
    assembly: AssembledPrompt,
    name: str,
) -> AssembledContext:
    return next(item for item in assembly.contexts if item.name == name)


def _append_entries(
    store: JsonlHistoryStore,
    entries: tuple[dict[str, Any], ...],
    tip: str | None,
) -> str | None:
    for entry in entries:
        tip = store.append(entry, branch_tip=tip)
    return tip


@pytest.mark.asyncio
async def test_skill_catalog_lifecycle_changed_retained_removed_and_rehydrated(
    tmp_path: Path,
) -> None:
    builder = PromptBuilder()
    projector = ContextProjector()
    store = JsonlHistoryStore(tmp_path / "session")
    context_builder = ContextBuilder(store)
    first_assembly = await _assemble(
        builder,
        skills=[_skill("alpha", "/skills/alpha/SKILL.md")],
    )
    first_context = _named_context(first_assembly, "skill-catalog")
    assert isinstance(first_context.result, Present)
    assert first_context.result.value.source.kind == "skill-catalog"
    assert first_context.result.value.source.form == "catalog"
    assert first_context.result.value.source.key == "available-skills"

    initial = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(first_context,),
        branch_tip=None,
    )
    assert initial.projected[0].reason == "initial"
    tip = _append_entries(store, initial.history_entries, None)

    unchanged = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(first_context,),
        branch_tip=tip,
    )
    assert unchanged.projected[0].action == "retained"
    assert unchanged.history_entries == ()

    changed_assembly = await _assemble(
        builder,
        skills=[_skill("alpha", "/resynced/alpha/SKILL.md")],
    )
    changed_context = _named_context(changed_assembly, "skill-catalog")
    changed = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(changed_context,),
        branch_tip=tip,
    )
    assert (changed.projected[0].action, changed.projected[0].reason) == (
        "published",
        "changed",
    )

    tip = _append_entries(store, changed.history_entries, tip)

    empty_assembly = await _assemble(builder, skills=[])
    empty_context = _named_context(empty_assembly, "skill-catalog")
    assert isinstance(empty_context.result, Absent)
    removed = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(empty_context,),
        branch_tip=tip,
    )
    assert removed.projected[0].action == "removed"

    rehydrate_store = JsonlHistoryStore(tmp_path / "rehydrate")
    rehydrate_builder = ContextBuilder(rehydrate_store)
    first = projector.project(
        session_id="session-2",
        context_builder=rehydrate_builder,
        expected=(first_context,),
        branch_tip=None,
    )
    first_tip = _append_entries(rehydrate_store, first.history_entries, None)
    assert first_tip is not None
    compaction_tip = rehydrate_store.append(
        {
            "kind": "compaction",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
            "data": {
                "summary_range": {
                    "start_entry_id": first_tip,
                    "end_entry_id": first_tip,
                }
            },
        },
        branch_tip=first_tip,
    )
    rehydrated = projector.project(
        session_id="session-2",
        context_builder=rehydrate_builder,
        expected=(first_context,),
        branch_tip=compaction_tip,
    )
    assert rehydrated.projected[0].reason == "rehydrated"


@pytest.mark.asyncio
async def test_runtime_context_changes_on_cwd_but_retains_same_day(
    tmp_path: Path,
) -> None:
    builder = PromptBuilder(network_env_getter=lambda: NetworkEnv.OFFLINE)
    projector = ContextProjector()
    store = JsonlHistoryStore(tmp_path / "session")
    context_builder = ContextBuilder(store)
    first_assembly = await _assemble(
        builder,
        cwd="$HOME/first",
        workspace_tree=".\n└── first.txt",
    )
    first_context = _named_context(first_assembly, "runtime-context")
    assert isinstance(first_context.result, Present)
    assert first_context.result.value.source.kind == "runtime-context"
    assert first_context.result.value.source.form == "snapshot"
    assert first_context.result.value.source.key == "session-runtime"
    initial = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(
            first_context,
            _named_context(first_assembly, "workspace-context"),
        ),
        branch_tip=None,
    )
    tip = _append_entries(store, initial.history_entries, None)

    same_day = await _assemble(
        builder,
        cwd="$HOME/first",
        workspace_tree=".\n└── first.txt",
    )
    retained = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(
            _named_context(same_day, "runtime-context"),
            _named_context(same_day, "workspace-context"),
        ),
        branch_tip=tip,
    )
    assert retained.projected[0].action == "retained"
    assert retained.history_entries == ()

    visible_tools_changed = await _assemble(
        builder,
        cwd="$HOME/first",
        workspace_tree=".\n└── first.txt",
        tools=[
            ToolSpec(
                name="search:WebSearch",
                display_name="搜索",
                description="搜索资料",
                parameters={},
            )
        ],
    )
    changed_tools = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(_named_context(visible_tools_changed, "runtime-context"),),
        branch_tip=tip,
    )
    assert (changed_tools.projected[0].action, changed_tools.projected[0].reason) == (
        "published",
        "changed",
    )

    moved = await _assemble(
        builder,
        cwd="$HOME/second",
        workspace_tree=".\n└── first.txt",
    )
    changed = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=(
            _named_context(moved, "runtime-context"),
            _named_context(moved, "workspace-context"),
        ),
        branch_tip=tip,
    )
    assert changed.projected[0].action == "retained"
    assert (changed.projected[1].action, changed.projected[1].reason) == ("published", "changed")


@pytest.mark.asyncio
async def test_main_and_child_render_their_own_visible_skill_catalogs() -> None:
    builder = PromptBuilder()
    main = await _assemble(
        builder,
        skills=[_skill("main-skill", "/skills/main/SKILL.md")],
    )
    child = await _assemble(
        builder,
        skills=[_skill("child-skill", "/skills/child/SKILL.md")],
        is_child_agent=True,
    )
    main_context = _named_context(main, "skill-catalog").result
    child_context = _named_context(child, "skill-catalog").result
    assert isinstance(main_context, Present)
    assert isinstance(child_context, Present)
    assert "main-skill" in str(main_context.value.content)
    assert "child-skill" not in str(main_context.value.content)
    assert "child-skill" in str(child_context.value.content)
    assert "main-skill" not in str(child_context.value.content)
    assert "<available_skills>" not in main.system_prompt
    assert "<available_skills>" not in child.system_prompt


@pytest.mark.asyncio
async def test_skill_catalog_render_failure_is_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import blade_agent.host.skills.prompt_contribution as contribution

    builder = PromptBuilder()
    result = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        skills=[_skill("broken", "/skills/broken/SKILL.md")],
    )
    assert result.assemble_context is not None

    def fail(*_args: Any, **_kwargs: Any) -> str:
        raise OSError("temporary")

    monkeypatch.setattr(contribution, "build_skills_prompt", fail)
    rendered = contribution.render_skill_catalog(result.assemble_context)

    assert isinstance(rendered, Unavailable)
    assert rendered.error_code == "skill-catalog-render-failed"
