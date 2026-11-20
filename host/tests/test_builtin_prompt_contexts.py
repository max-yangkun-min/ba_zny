from __future__ import annotations

from datetime import date
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.orchestrator.runtime_services import WorkspaceTreeScan
from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.prompting.types import (
    AssembledContext,
    AssembledPrompt,
    ContextServices,
    Present,
    Unavailable,
)
from blade_agent.host.sessions import JsonlHistoryStore, MODES, ModeId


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
