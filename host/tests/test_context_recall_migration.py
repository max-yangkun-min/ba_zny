"""Recall and runtime sources moved off the user message into Context."""

from __future__ import annotations

from typing import Any

import pytest

from blade_agent.host.prompting.builtin.application_runtime import (
    load_application_runtime,
)
from blade_agent.host.prompting.builtin.knowledge_base_notes import (
    load_knowledge_base_notes,
)
from blade_agent.host.prompting.builtin.memory import load_memory_context
from blade_agent.host.prompting.builtin.skill_recommendations import (
    load_skill_recommendations,
)
from blade_agent.host.prompting.query import user_query
from blade_agent.host.prompting.types import (
    Absent,
    ContextLoadContext,
    ContextServices,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)


def _ctx(
    *,
    query: str | None,
    services: ContextServices | None = None,
    previous: ContextValue | None = None,
) -> ContextLoadContext:
    return ContextLoadContext(
        snapshot=None,
        session_id="session-1",
        user_id="user-1",
        loop_name="root",
        start_reason="user",
        user_message=query,
        user_query=query,
        previous_value=previous,
        services=services or ContextServices(),
    )


def _previous(content: str, kind: str, key: str) -> ContextValue:
    return ContextValue(
        content=content,
        source=ContextSource(kind=kind, form="snapshot", key=key),
        display={},
    )


class _Skill:
    local = False

    def __init__(self, skill_id: str) -> None:
        self.skill_id = skill_id
        self.description = f"{skill_id} description"
        self.installed = True


@pytest.mark.asyncio
async def test_memory_recall_quotes_query_and_source() -> None:
    calls: list[str] = []

    async def recall(ctx: ContextLoadContext) -> dict[str, Any]:
        calls.append(ctx.user_query or "")
        return {"text": "- 用户偏好先给结论"}

    result = await load_memory_context(
        _ctx(query="帮我总结季度数据", services=ContextServices(memory_recall=recall))
    )

    assert calls == ["帮我总结季度数据"]
    assert isinstance(result, Present)
    assert "「帮我总结季度数据」" in result.value.content
    assert "来源：用户记忆" in result.value.content
    assert "用户偏好先给结论" in result.value.content
    assert result.value.source.kind == "memory"


@pytest.mark.asyncio
async def test_memory_without_query_keeps_previous_and_never_recalls() -> None:
    async def recall(_ctx: ContextLoadContext) -> dict[str, Any]:
        raise AssertionError("must not recall without a query")

    previous = _previous("old recall", "memory", "recall")
    result = await load_memory_context(
        _ctx(query=None, services=ContextServices(memory_recall=recall), previous=previous)
    )

    assert result == Present(previous)


@pytest.mark.asyncio
async def test_memory_first_run_without_query_is_absent() -> None:
    result = await load_memory_context(_ctx(query=None))
    assert isinstance(result, Absent)


@pytest.mark.asyncio
async def test_memory_empty_result_marks_query_without_results() -> None:
    async def recall(_ctx: ContextLoadContext) -> dict[str, Any]:
        return {"text": ""}

    result = await load_memory_context(
        _ctx(query="没有结果的查询", services=ContextServices(memory_recall=recall))
    )

    assert isinstance(result, Present)
    assert "「没有结果的查询」" in result.value.content
    assert "未召回相关资料" in result.value.content


@pytest.mark.asyncio
async def test_memory_failure_is_unavailable_not_empty() -> None:
    async def recall(_ctx: ContextLoadContext) -> dict[str, Any]:
        raise RuntimeError("mem0 down")

    result = await load_memory_context(
        _ctx(query="q", services=ContextServices(memory_recall=recall))
    )

    assert isinstance(result, Unavailable)
    assert result.error_code == "memory-recall-failed"


@pytest.mark.asyncio
async def test_skill_recommendations_render_query_and_source() -> None:
    async def recommend(_ctx: ContextLoadContext) -> list[_Skill]:
        return [_Skill("blade/ppt")]

    result = await load_skill_recommendations(
        _ctx(query="做一份 PPT", services=ContextServices(skill_recommendations=recommend))
    )

    assert isinstance(result, Present)
    assert "「做一份 PPT」" in result.value.content
    assert "来源：技能推荐" in result.value.content
    assert 'id="blade/ppt"' in result.value.content
    assert result.value.source.kind == "skill-recommendations"


@pytest.mark.asyncio
async def test_skill_recommendations_without_query_keep_previous() -> None:
    async def recommend(_ctx: ContextLoadContext) -> list[_Skill]:
        raise AssertionError("must not search without a query")

    previous = _previous("old skills", "skill-recommendations", "recall")
    result = await load_skill_recommendations(
        _ctx(
            query=None,
            services=ContextServices(skill_recommendations=recommend),
            previous=previous,
        )
    )

    assert result == Present(previous)


@pytest.mark.asyncio
async def test_application_runtime_reflects_explicit_clear() -> None:
    async def note(_ctx: ContextLoadContext) -> str | None:
        return None

    previous = _previous("old app", "application-runtime", "session-app")
    cleared = await load_application_runtime(
        _ctx(
            query=None,
            services=ContextServices(application_runtime=note),
            previous=previous,
        )
    )
    assert isinstance(cleared, Absent)

    retained = await load_application_runtime(_ctx(query=None, previous=previous))
    assert retained == Present(previous)


@pytest.mark.asyncio
async def test_knowledge_base_notes_reflect_explicit_clear() -> None:
    from blade_agent.host.knowledge_base import KnowledgeBaseSelection

    async def note(_ctx: ContextLoadContext) -> KnowledgeBaseSelection:
        return KnowledgeBaseSelection(kb_ids=(), content="")

    previous = _previous("old kb", "knowledge-base-notes", "selection")
    cleared = await load_knowledge_base_notes(
        _ctx(
            query=None,
            services=ContextServices(knowledge_base_notes=note),
            previous=previous,
        )
    )
    assert isinstance(cleared, Absent)


def test_user_query_extraction_keeps_only_user_text() -> None:
    assert user_query("  帮我看看  ") == "帮我看看"
    assert user_query([{"type": "text", "text": "第一段"}, {"type": "image", "data": "x"}]) == "第一段"
    assert user_query([{"type": "image", "data": "x"}]) is None
    assert user_query("   ") is None
    assert user_query(None) is None
    assert user_query([{"type": "text", "text": "  "}]) is None


@pytest.mark.asyncio
async def test_mcp_app_context_loads_snapshot_once_per_run() -> None:
    from blade_agent.host.prompting.builtin.mcp_app_context import (
        load_mcp_app_context,
    )

    async def snapshot(_ctx: ContextLoadContext) -> str:
        return '<application-context card="abc">state</application-context>'

    result = await load_mcp_app_context(
        _ctx(query=None, services=ContextServices(mcp_app_context=snapshot))
    )

    assert isinstance(result, Present)
    assert result.value.source.kind == "mcp-app-context"
    assert "state" in result.value.content


@pytest.mark.asyncio
async def test_mcp_app_context_absent_without_fetcher() -> None:
    from blade_agent.host.prompting.builtin.mcp_app_context import (
        load_mcp_app_context,
    )

    assert isinstance(await load_mcp_app_context(_ctx(query=None)), Absent)
