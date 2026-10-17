from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.orchestrator.runtime_services import RuntimeQueryServices
from blade_agent.host.prompting.builtin.connectors import load_connectors
from blade_agent.host.prompting.types import (
    Absent,
    ContextLoadContext,
    ContextServices,
    Present,
    Unavailable,
)
from blade_agent.host.resources.go_plugins import GoPluginPublisher
from blade_agent.host.sessions import MODES, ModeId


def _load(fetcher):
    return ContextLoadContext(
        snapshot=None,
        session_id="new-chat",
        user_id="alice",
        loop_name="root",
        start_reason="direct",
        services=ContextServices(connected_connectors=fetcher),
    )


@pytest.mark.asyncio
async def test_connector_context_only_exposes_public_metadata_and_refreshes():
    entries = [
        {
            "id": "plugin:connector.personal.z/erp",
            "display_name": 'ERP "Z"',
            "description": "采购 & 订单",
            "credentials": {"password": "secret-value"},
        },
        {"id": "plugin:connector.builtin.a/api", "description": "<查询>"},
    ]

    async def fetch(_ctx):
        return entries

    first = await load_connectors(_load(fetch))
    assert isinstance(first, Present)
    assert first.value.source.kind == "connector-catalog"
    content = first.value.content
    assert "secret-value" not in content
    assert content.index("connector.builtin.a") < content.index("connector.personal.z")
    assert (
        "&amp;" in content and "&lt;查询&gt;" in content and "&quot;Z&quot;" in content
    )
    entries.clear()
    assert isinstance(await load_connectors(_load(fetch)), Absent)
    entries.append({"id": "plugin:connector.personal.new/erp", "description": "新连接"})
    assert "新连接" in (await load_connectors(_load(fetch))).value.content


@pytest.mark.asyncio
async def test_connector_context_unavailable_and_missing_service():
    calls = []

    async def failed(_ctx):
        calls.append(True)
        raise OSError("service down")

    assert isinstance(await load_connectors(_load(failed)), Unavailable)
    assert isinstance(await load_connectors(_load(None)), Absent)
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_runtime_services_wires_owned_connector_catalog(
    monkeypatch, tmp_path: Path
):
    requests = []

    async def request(_self, operation, payload):
        requests.append((operation, payload))
        return [
            {
                "id": "plugin:connector.personal.orders/erp",
                "description": "查询采购订单",
            }
        ]

    monkeypatch.setattr(GoPluginPublisher, "request", request)
    runtime = SimpleNamespace(
        _session_manager=SimpleNamespace(workspace=tmp_path),
        _connected_computers_resolver=None,
        _mcp_app_context_resolver=None,
        _sandbox_agents_md_resolver=None,
        _group_instruction_resolver=None,
        _memory_store=None,
        _skill_registry=None,
    )
    services = RuntimeQueryServices._build_context_services(
        runtime, session_id="new-chat", user_workspace=tmp_path
    )
    result = await load_connectors(replace(_load(None), services=services))
    assert isinstance(result, Present)
    assert requests == [("connector-catalog", {"session_id": "new-chat"})]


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
