from types import SimpleNamespace

import pytest

from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.prompting.builtin.connectors import render_connector_guidance
from blade_agent.host.prompting.types import ContextServices, Present
from blade_agent.host.sessions import MODES, ModeId


@pytest.mark.asyncio
async def test_default_catalog_hides_only_resource_entry():
    skills = [
        SimpleNamespace(
            skill_id=name,
            description=name,
            md_path=f"/skills/{name}/SKILL.md",
            source_kind="container",
        )
        for name in ["alpha", "资源调度入口", "beta"]
    ]
    builder = PromptBuilder()
    prompt = builder.build_prompt(
        mode=MODES[ModeId.EXECUTING], base_prompt="base", skills=skills
    )
    assembly = await builder.assemble(
        prompt.assemble_context, services=ContextServices()
    )
    catalog = next(
        item.result for item in assembly.contexts if item.name == "skill-catalog"
    )
    assert isinstance(catalog, Present)
    assert "资源调度入口" not in catalog.value.content
    assert (
        '<skill id="alpha"' in catalog.value.content
        and '<skill id="beta"' in catalog.value.content
    )
    assert len(prompt.assemble_context.skills) == 3


def test_managed_connector_guidance_preserves_reference_ownership():
    context = PromptBuilder().build_prompt(
        mode=MODES[ModeId.EXECUTING], base_prompt="base",
    ).assemble_context
    guidance = render_connector_guidance(context)
    assert guidance is not None
    assert "reference_scope" in guidance
    assert "不可给旧 ID 补上当前身份" in guidance
    assert "避免重复发送" in guidance
