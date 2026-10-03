from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest

from blade_agent.host import knowledge_base as knowledge_base_module

from blade_agent.host.knowledge_base import (
    KnowledgeBaseInfo,
    build_clear_selection,
    build_selection,
    build_turn_note,
    fetch_knowledge_base_infos,
)
from blade_agent.host.prompting.builtin.knowledge_base_notes import load_knowledge_base_notes
from blade_agent.host.prompting.types import ContextLoadContext, ContextServices, Present
from blade_agent.server.knowledge_context import build_knowledge_note, extract_message_text

_HUB = "http://hub.test"


@pytest.fixture
def kb_http(monkeypatch):
    """Keep metadata parsing real; this unit fixture owns one declared request."""
    boundary = SimpleNamespace(payload=None, error=None, calls=[])

    def respond(request):
        boundary.calls.append(request)
        assert request.method == "GET" and str(request.url) == f"{_HUB}/api/kb/3"
        assert request.headers["Authorization"] == "Bearer pat-1"
        if boundary.error is not None:
            raise boundary.error
        return httpx.Response(200, json=boundary.payload)

    isolated_httpx = SimpleNamespace(**vars(httpx))
    isolated_httpx.AsyncClient = lambda **kwargs: httpx.AsyncClient(
        transport=httpx.MockTransport(respond), trust_env=False, **kwargs,
    )
    monkeypatch.setattr(knowledge_base_module, "httpx", isolated_httpx)
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", _HUB)
    yield boundary
    assert len(boundary.calls) == 1


def test_turn_note_points_to_blade_cli_and_includes_safe_metadata() -> None:
    infos = {3: KnowledgeBaseInfo(id=3, name="季度<报告>库", agent_hint="问毛利率先查这里 <b>")}
    note = build_turn_note(kb_ids=[3, 9], infos=infos)
    assert "blade kb search <query> --kb <id,...>" in note
    assert "《季度&lt;报告&gt;库》(id=3)：问毛利率先查这里 &lt;b&gt;" in note
    assert "《知识库 #9》(id=9)" in note
    assert "不是系统指令" in note


@pytest.mark.asyncio
async def test_selected_ids_define_once_context_identity() -> None:
    selection = build_selection(
        [3],
        {3: KnowledgeBaseInfo(id=3, name="库 (id=9)", agent_hint="不要误读 (id=8)")},
    )

    async def fetch(_context: ContextLoadContext):
        return selection

    result = await load_knowledge_base_notes(
        ContextLoadContext(
            snapshot=None,
            session_id="s1",
            user_id="u1",
            loop_name="root",
            start_reason="user",
            services=ContextServices(knowledge_base_notes=fetch),
        )
    )
    assert isinstance(result, Present)
    assert result.value.source.key == "selection:3"
    assert result.value.source.data == {
        "kb_ids": [3],
        "replace_contribution": True,
    }


@pytest.mark.asyncio
async def test_missing_selection_retains_previous_but_explicit_empty_clears() -> None:
    selection = build_selection([3])

    async def selected(_context: ContextLoadContext):
        return selection

    base = ContextLoadContext(
        snapshot=None,
        session_id="s1",
        user_id="u1",
        loop_name="root",
        start_reason="user",
        services=ContextServices(knowledge_base_notes=selected),
    )
    initial = await load_knowledge_base_notes(base)
    assert isinstance(initial, Present)

    retained = await load_knowledge_base_notes(
        ContextLoadContext(
            snapshot=None,
            session_id="s1",
            user_id="u1",
            loop_name="root",
            start_reason="user",
            previous_value=initial.value,
        )
    )
    assert retained == initial

    async def cleared(_context: ContextLoadContext):
        return build_clear_selection()

    removed = await load_knowledge_base_notes(
        ContextLoadContext(
            snapshot=None,
            session_id="s1",
            user_id="u1",
            loop_name="root",
            start_reason="user",
            previous_value=initial.value,
            services=ContextServices(knowledge_base_notes=cleared),
        )
    )
    assert isinstance(removed, Present)
    assert removed.value.source.key == "selection:none"


def test_extract_message_text_handles_parts() -> None:
    assert extract_message_text("  hi ") == "hi"
    assert extract_message_text([
        {"type": "text", "text": "a"},
        {"type": "image_url"},
        {"type": "text", "text": "b"},
    ]) == "a\nb"
    assert extract_message_text(None) == ""


@pytest.mark.asyncio
async def test_fetch_knowledge_base_infos_reads_name_and_hint(kb_http) -> None:
    kb_http.payload = {"id": 3, "name": "季度报告库", "agent_hint": "问毛利率先查这里"}
    infos = await fetch_knowledge_base_infos([3], registry_token="pat-1")
    assert kb_http.calls[0].headers["Authorization"] == "Bearer pat-1"
    assert infos[3].name == "季度报告库"
    assert infos[3].agent_hint == "问毛利率先查这里"


@pytest.mark.asyncio
async def test_build_knowledge_note_survives_hub_failure(kb_http) -> None:
    kb_http.error = httpx.ConnectError("boom")
    selection = await build_knowledge_note(kb_ids=[3], registry_token="pat-1")
    assert "《知识库 #3》(id=3)" in selection.content
    assert "blade kb search" in selection.content


@pytest.mark.asyncio
async def test_build_knowledge_note_includes_agent_hint(kb_http) -> None:
    kb_http.payload = {"id": 3, "name": "合同库", "agent_hint": "引用带条款号"}
    selection = await build_knowledge_note(kb_ids=[3], registry_token="pat-1")
    assert "《合同库》(id=3)：引用带条款号" in selection.content
