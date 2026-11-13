from __future__ import annotations

from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.network_env import NetworkEnv
from blade_agent.host.orchestrator.runtime_services import WorkspaceTreeScan
from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    AssembledPrompt,
    ContextServices,
    Present,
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


def _constant_fetcher(value: Any) -> Any:
    async def fetch(_context: Any) -> Any:
        return value

    return fetch


def _workspace_tree_fetcher(tree: str | None, scan_failed: bool) -> Any:
    async def fetch(_context: Any) -> WorkspaceTreeScan:
        return WorkspaceTreeScan(tree=tree, scan_failed=scan_failed)

    return fetch


async def _assemble(builder: PromptBuilder, **kwargs: Any) -> AssembledPrompt:
    services = ContextServices(
        sandbox_agents_md=_constant_fetcher(kwargs.pop("sandbox_agents_md", None)),
        workspace_tree=_workspace_tree_fetcher(
            kwargs.pop("workspace_tree", None),
            kwargs.pop("workspace_tree_scan_failed", False),
        ),
        environment_keys=_constant_fetcher(kwargs.pop("available_env_keys", ())),
    )
    result = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING],
        base_prompt="base",
        **{"today": date(2026, 8, 17), **kwargs},
    )
    assert result.assemble_context is not None
    return await builder.assemble(result.assemble_context, services=services)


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
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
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

    rehydrate_store = JsonlHistoryStore(tmp_path / "rehydrate", local_writes=True)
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
    retained_after_range = projector.project(
        session_id="session-2",
        context_builder=rehydrate_builder,
        expected=(first_context,),
        branch_tip=compaction_tip,
    )
    assert retained_after_range.projected[0].reason == "unchanged"
    assert retained_after_range.history_entries == ()

    rangeless_tip = rehydrate_store.append(
        {
            "kind": "compaction",
            "message": {
                "role": "user",
                "content": "<compaction-summary>summary</compaction-summary>",
            },
            "data": {},
        },
        branch_tip=first_tip,
    )
    rehydrated = projector.project(
        session_id="session-2",
        context_builder=rehydrate_builder,
        expected=(first_context,),
        branch_tip=rangeless_tip,
    )
    assert rehydrated.projected[0].reason == "rehydrated"


@pytest.mark.asyncio
async def test_one_change_publishes_only_its_own_atom(tmp_path: Path) -> None:
    """拆分的核心不变量：改一处只重发一处，其余原子全部 retained。

    拆分前 cwd、目录树、环境变量、日期共用一个 session-workspace revision，
    动其中任何一个都会让整块重新发布。
    """
    builder = PromptBuilder(network_env_getter=lambda: NetworkEnv.OFFLINE)
    projector = ContextProjector()
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    context_builder = ContextBuilder(store)

    baseline_kwargs: dict[str, Any] = {
        "cwd": "$HOME/first",
        "workspace_tree": ".\n└── first.txt",
        "available_env_keys": ("DEMO_TOKEN",),
        "skills": [_skill("alpha", "/skills/alpha/SKILL.md")],
    }

    first = await _assemble(builder, **baseline_kwargs)
    present_names = [
        item.name for item in first.contexts if isinstance(item.result, Present)
    ]
    assert {
        "runtime-environment-variables",
        "runtime-working-directory",
        "skill-catalog",
        "workspace-directory-tree",
    } <= set(present_names)

    # Existing sessions must persist removals, even though model replay already
    # hides the two retired platform reminders.
    retired_tip = None
    for name, kind, key in (("date-info", "date-info", "today"),
                            ("runtime-web-capabilities", "runtime-context", "web-capabilities")):
        retired_tip = store.append({
            "id": f"old:{name}", "kind": "context",
            "source": {"kind": kind, "key": key, "form": "snapshot"},
            "data": {"contribution_name": name, "action": "published", "full_content": "old reminder", "revision": "old"},
            "message": {"role": "user", "content": "old reminder"},
        }, branch_tip=retired_tip)
    initial = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=first.contexts,
        branch_tip=retired_tip,
    )
    assert {item.name for item in initial.projected if item.action == "removed"} == {
        "date-info", "runtime-web-capabilities",
    }
    assert {item.reason for item in initial.projected if item.action == "published"} == {"initial"}
    tip = _append_entries(store, initial.history_entries, retired_tip)

    async def _publish_names(**overrides: Any) -> list[str]:
        assembly = await _assemble(builder, **{**baseline_kwargs, **overrides})
        projection = projector.project(
            session_id="session-1",
            context_builder=context_builder,
            expected=assembly.contexts,
            branch_tip=tip,
        )
        for item in projection.projected:
            assert item.action in {"published", "retained"}
        return [
            item.name for item in projection.projected if item.action == "published"
        ]

    assert await _publish_names() == []
    assert await _publish_names(cwd="$HOME/second") == ["runtime-working-directory"]
    assert await _publish_names(workspace_tree=".\n└── second.txt") == [
        "workspace-directory-tree"
    ]
    assert await _publish_names(available_env_keys=("DEMO_TOKEN", "EXTRA")) == [
        "runtime-environment-variables"
    ]
    assert await _publish_names(today=date(2026, 8, 18)) == []
    assert await _publish_names(
        tools=[
            ToolSpec(
                name="search:WebSearch",
                display_name="搜索",
                description="搜索资料",
                parameters={},
            )
        ]
    ) == []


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


@pytest.mark.asyncio
async def test_tree_scan_failure_retains_instead_of_removing(tmp_path: Path) -> None:
    """扫描失败要保留上一版目录树，不能当成"工作区已空"产出 removed。

    挂载短暂不可用或权限抖动时，`build_workspace_tree()` 扫不出结果。把它当成
    确认为空，投影器会追加一条 removed 告诉模型之前那份目录结构不再适用；
    下一轮扫描成功又要整个重发一遍，正是本次改动要消除的那种重复。
    """
    builder = PromptBuilder(network_env_getter=lambda: NetworkEnv.OFFLINE)
    projector = ContextProjector()
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    context_builder = ContextBuilder(store)

    first = await _assemble(
        builder,
        cwd="$HOME/first",
        workspace_tree=".\n└── first.txt",
    )
    initial = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=first.contexts,
        branch_tip=None,
    )
    tip = _append_entries(store, initial.history_entries, None)

    scan_failed = await _assemble(
        builder,
        cwd="$HOME/first",
        workspace_tree=None,
        workspace_tree_scan_failed=True,
    )
    tree_result = _named_context(scan_failed, "workspace-directory-tree").result
    assert isinstance(tree_result, Unavailable)

    projection = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=scan_failed.contexts,
        branch_tip=tip,
    )
    tree_projected = next(
        item for item in projection.projected if item.name == "workspace-directory-tree"
    )
    assert tree_projected.action == "retained"
    assert projection.history_entries == ()

    emptied = await _assemble(builder, cwd="$HOME/first", workspace_tree=None)
    assert isinstance(
        _named_context(emptied, "workspace-directory-tree").result, Absent
    )
    removed = projector.project(
        session_id="session-1",
        context_builder=context_builder,
        expected=emptied.contexts,
        branch_tip=tip,
    )
    assert next(
        item.action
        for item in removed.projected
        if item.name == "workspace-directory-tree"
    ) == "removed"
