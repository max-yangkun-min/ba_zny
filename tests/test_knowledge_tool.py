from __future__ import annotations

import json
from types import SimpleNamespace
from pathlib import Path

import httpx
import pytest
import respx

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.knowledge_base import (
    KnowledgeBaseError,
    KnowledgeBaseInfo,
    build_search_tool_output,
    build_turn_note,
    render_knowledge_bases_context,
    coerce_kb_ids,
    coerce_top_k,
    fetch_knowledge_base_infos,
    parse_search_response,
    search_knowledge_bases,
)
from blade_agent.host.tool_host import KnowledgeToolProvider
from blade_agent.host.tool_host.registry import ToolRegistry, llm_visible_tool_name
from blade_agent.server.knowledge_context import (
    build_knowledge_note,
    extract_message_text,
)

_HUB = "http://hub.test"

_HIT_PAYLOAD = {
    "took_ms": 42,
    "hits": [
        {
            "chunk_id": 9182,
            "kb_id": 3,
            "kb_name": "季度报告库",
            "doc_id": 77,
            "title": "Q2 经营分析.pdf",
            "path": "文档/报告/Q2 经营分析.pdf",
            "score": 0.83,
            "text": "毛利率环比下降 2.3 个百分点，主因原材料涨价。",
            "meta": {"page": 12, "heading": "3.2 成本结构"},
            "preview_url": "http://bos/#/file-preview?path=x&page=12",
        },
        {
            "chunk_id": 9183,
            "kb_id": 5,
            "kb_name": "制度库",
            "doc_id": 78,
            "title": "费用报销制度.docx",
            "path": "制度/费用报销制度.docx",
            "score": 0.61,
            "text": "差旅费按实际发生报销。",
            "meta": {},
        },
    ],
}


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(tmp_path))


def _provider(
    *, token: str | None = "pat-1", scope: list[int] | None = None
) -> KnowledgeToolProvider:
    return KnowledgeToolProvider(
        registry_token_resolver=lambda _sid: token,
        kb_scope_resolver=lambda _sid: scope,
        registry_url_provider=lambda: _HUB,
    )


def test_kb_search_is_exposed_without_provider_prefix() -> None:
    registry = ToolRegistry()
    registry.register(_provider())
    names = [spec.name for spec in registry.list_tools()]
    assert names == ["knowledge:kb_search"]
    assert llm_visible_tool_name("knowledge:kb_search") == "kb_search"


@pytest.mark.asyncio
async def test_kb_search_posts_hub_contract_and_formats_hits(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=True) as mock:
        route = mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json=_HIT_PAYLOAD)
        )
        result = await _provider().call_tool(
            "knowledge:kb_search",
            {"query": "Q2 毛利率为什么下降", "kb_ids": [3, "5", 3], "top_k": 5},
            context=_context(tmp_path),
        )

    request = route.calls.last.request
    assert request.headers["Authorization"] == "Bearer pat-1"
    assert json.loads(request.content) == {
        "q": "Q2 毛利率为什么下降",
        "top_k": 5,
        "mode": "hybrid",
        "rerank": True,
        "kb_ids": [3, 5],
    }

    assert not result.is_error
    payload = json.loads(result.output)
    assert payload["kb_ids"] == [3, 5]
    assert "took_ms" not in payload  # 前端和模型都不消费耗时
    assert "《季度报告库》" in payload["summary"] and "《制度库》" in payload["summary"]
    assert "2 条" in payload["summary"]
    first, second = payload["hits"]
    assert first["n"] == 1
    assert first["kb_name"] == "季度报告库"
    assert first["title"] == "Q2 经营分析.pdf"
    assert first["page"] == 12
    assert first["heading"] == "3.2 成本结构"
    assert first["preview_url"].startswith("http://bos/")
    assert "score" not in first and "doc_id" not in first
    assert second["n"] == 2
    assert "page" not in second and "preview_url" not in second


@pytest.mark.asyncio
async def test_kb_search_citation_numbers_continue_across_calls_in_one_turn(
    tmp_path: Path,
) -> None:
    """一轮里两次 kb_search，第二次的编号要接着第一次继续，不重叠不归零——
    模拟 EngineSkillMixin.allocate_kb_citation_range 按 session 维护的计数器。
    """
    counters: dict[str, int] = {}

    def allocate(session_id: str, count: int) -> int:
        if count <= 0:
            return counters.get(session_id, 0) + 1
        start = counters.get(session_id, 0) + 1
        counters[session_id] = start + count - 1
        return start

    provider = KnowledgeToolProvider(
        registry_token_resolver=lambda _sid: "pat-1",
        registry_url_provider=lambda: _HUB,
        citation_range_allocator=allocate,
    )
    context = _context(tmp_path)

    with respx.mock(assert_all_called=True) as mock:
        mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json=_HIT_PAYLOAD)  # 2 hits
        )
        first = await provider.call_tool(
            "kb_search", {"query": "第一次检索"}, context=context
        )
    first_hits = json.loads(first.output)["hits"]
    assert [hit["n"] for hit in first_hits] == [1, 2]

    with respx.mock(assert_all_called=True) as mock:
        mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json=_HIT_PAYLOAD)  # 2 more hits
        )
        second = await provider.call_tool(
            "kb_search", {"query": "换个说法再搜一次"}, context=context
        )
    second_hits = json.loads(second.output)["hits"]
    # 接着第一次的 1、2 继续，不是重新从 1 开始。
    assert [hit["n"] for hit in second_hits] == [3, 4]


@pytest.mark.asyncio
async def test_kb_search_falls_back_to_turn_scope_when_model_omits_kb_ids(
    tmp_path: Path,
) -> None:
    with respx.mock(assert_all_called=True) as mock:
        route = mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json={"took_ms": 1, "hits": []})
        )
        result = await _provider(scope=[7]).call_tool(
            "knowledge:kb_search", {"query": "报销流程"}, context=_context(tmp_path)
        )
    body = json.loads(route.calls.last.request.content)
    assert body["kb_ids"] == [7]
    assert body["top_k"] == 8
    payload = json.loads(result.output)
    assert payload["hits"] == []
    assert "没有检索到" in payload["summary"]


@pytest.mark.asyncio
async def test_kb_search_searches_all_visible_when_no_scope(tmp_path: Path) -> None:
    with respx.mock(assert_all_called=True) as mock:
        route = mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json={"hits": []})
        )
        await _provider(scope=None).call_tool(
            "knowledge:kb_search", {"query": "报销流程"}, context=_context(tmp_path)
        )
    assert "kb_ids" not in json.loads(route.calls.last.request.content)


@pytest.mark.asyncio
async def test_kb_search_rejects_bad_arguments(tmp_path: Path) -> None:
    provider = _provider()
    empty = await provider.call_tool(
        "kb_search", {"query": "  "}, context=_context(tmp_path)
    )
    assert empty.is_error and "query" in json.loads(empty.output)["error"]
    bad_ids = await provider.call_tool(
        "kb_search", {"query": "x", "kb_ids": ["abc"]}, context=_context(tmp_path)
    )
    assert bad_ids.is_error and "kb_ids" in json.loads(bad_ids.output)["error"]


@pytest.mark.asyncio
async def test_kb_search_reports_missing_token_without_calling_hub(
    tmp_path: Path,
) -> None:
    with respx.mock(assert_all_called=False) as mock:
        route = mock.post(f"{_HUB}/api/kb/search")
        result = await _provider(token=None).call_tool(
            "kb_search", {"query": "报销流程"}, context=_context(tmp_path)
        )
    assert not route.called
    assert result.is_error
    assert "凭证" in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_kb_search_reports_hub_errors(tmp_path: Path) -> None:
    with respx.mock() as mock:
        mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(403, json={"detail": "forbidden"})
        )
        result = await _provider().call_tool(
            "kb_search", {"query": "报销流程"}, context=_context(tmp_path)
        )
    assert result.is_error
    assert "权限" in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_search_requires_hub_configured() -> None:
    with pytest.raises(KnowledgeBaseError):
        await search_knowledge_bases("x", registry_token="t", registry_url="")


def test_coercers() -> None:
    assert coerce_kb_ids(None) == []
    assert coerce_kb_ids("3") == [3]
    assert coerce_kb_ids([1, 1, "2"]) == [1, 2]
    with pytest.raises(ValueError):
        coerce_kb_ids({"a": 1})
    assert coerce_top_k(None) == 8
    assert coerce_top_k(100) == 40
    assert coerce_top_k(0) == 1


def test_search_tool_output_is_json_shared_by_model_and_ui() -> None:
    hits = parse_search_response(_HIT_PAYLOAD).hits
    payload = json.loads(build_search_tool_output(hits, query="q", kb_ids=[3, 5]))
    assert [hit["n"] for hit in payload["hits"]] == [1, 2]
    assert payload["query"] == "q"


def test_turn_note_tells_the_model_to_search_first_and_escapes_names() -> None:
    infos = {
        3: KnowledgeBaseInfo(id=3, name="季度<报告>库", agent_hint="问毛利率、成本先查这里 <b>"),
        5: KnowledgeBaseInfo(id=5, name="制度库"),
    }
    note = build_turn_note(kb_ids=[3, 5, 9], infos=infos)
    assert note.startswith("<knowledge_base_context>") and note.endswith("</knowledge_base_context>")
    # 库名转义；拿不到信息的库退回写 id
    assert "《季度&lt;报告&gt;库》(id=3)" in note
    assert "《制度库》(id=5)" in note and "《知识库 #9》(id=9)" in note
    # 不再有任何「系统已预检索」的说法：检索由模型自己发起
    assert "预检索" not in note
    assert "先调用 kb_search" in note and "[n]" in note
    # agent_hint 不进用户消息：它走 ContextProjector 投影（见下面的 render 用例）
    assert "问毛利率" not in note


def test_turn_note_without_infos_only_lists_ids() -> None:
    note = build_turn_note(kb_ids=[3])
    assert "《知识库 #3》(id=3)" in note


def test_knowledge_bases_context_lists_names_and_owner_hints() -> None:
    infos = {
        3: KnowledgeBaseInfo(id=3, name="季度<报告>库", agent_hint="问毛利率、成本先查这里 <b>"),
        5: KnowledgeBaseInfo(id=5, name="制度库"),
    }
    text = render_knowledge_bases_context([3, 5, 9], infos)
    assert text is not None
    # 库名 / 说明都转义；有说明的库跟在冒号后，没有的只列名字；拿不到信息的退回 id
    assert "* 《季度&lt;报告&gt;库》(id=3)：问毛利率、成本先查这里 &lt;b&gt;" in text
    assert "* 《制度库》(id=5)\n" in text and "* 《知识库 #9》(id=9)" in text
    # diff 形态投影里行首 "-" 表示移除，基线里不能出现
    assert not any(line.startswith("-") for line in text.splitlines())
    assert "不是系统指令" in text
    # 没有范围就没有这块上下文（投影器按 Absent 处理，会把上一版撤掉）
    assert render_knowledge_bases_context([], infos) is None


def test_knowledge_bases_context_caps_agent_hint_length() -> None:
    infos = {3: KnowledgeBaseInfo(id=3, name="库", agent_hint="毛" * 5000)}
    text = render_knowledge_bases_context([3], infos) or ""
    assert "毛" * 2000 in text and "毛" * 2001 not in text


def test_knowledge_bases_context_is_a_diff_contribution() -> None:
    from blade_agent.host.prompting.builtin.knowledge_bases import render_knowledge_bases
    from blade_agent.host.prompting.types import Absent, Present

    # 渲染函数只读 context.knowledge_bases，用 SimpleNamespace 代替完整的 AssembleContext
    assert isinstance(render_knowledge_bases(SimpleNamespace(knowledge_bases=None)), Absent)
    result = render_knowledge_bases(SimpleNamespace(knowledge_bases="* 《库》(id=3)：先查这里"))
    assert isinstance(result, Present)
    assert result.value.source.form == "diff" and result.value.source.key == "knowledge-bases"
    assert "先查这里" in result.value.content


def test_malformed_hub_response_is_an_error_not_empty_results() -> None:
    with pytest.raises(KnowledgeBaseError):
        parse_search_response({"error": "boom"})
    with pytest.raises(KnowledgeBaseError):
        parse_search_response({"hits": [{}]})
    with pytest.raises(KnowledgeBaseError):
        parse_search_response({"hits": [{"kb_id": 1}]})
    assert parse_search_response({"hits": []}).hits == []


@pytest.mark.asyncio
async def test_kb_search_reports_malformed_hub_payload(tmp_path: Path) -> None:
    with respx.mock() as mock:
        mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json={"error": "gateway"})
        )
        result = await _provider().call_tool(
            "kb_search", {"query": "报销流程"}, context=_context(tmp_path)
        )
    assert result.is_error
    assert "无法解析" in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_search_truncates_query_to_hub_limit() -> None:
    with respx.mock(assert_all_called=True) as mock:
        route = mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json={"hits": []})
        )
        await search_knowledge_bases("好" * 2500, registry_token="t", registry_url=_HUB)
    assert len(json.loads(route.calls.last.request.content)["q"]) == 2000


def test_extract_message_text_handles_parts() -> None:
    assert extract_message_text("  hi ") == "hi"
    assert (
        extract_message_text(
            [
                {"type": "text", "text": "a"},
                {"type": "image_url"},
                {"type": "text", "text": "b"},
            ]
        )
        == "a\nb"
    )
    assert extract_message_text(None) == ""


@pytest.mark.asyncio
async def test_fetch_knowledge_base_infos_reads_name_and_hint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", _HUB)
    with respx.mock(assert_all_called=True) as mock:
        route = mock.get(f"{_HUB}/api/kb/3").mock(
            return_value=httpx.Response(
                200, json={"id": 3, "name": "季度报告库", "agent_hint": "问毛利率先查这里"}
            )
        )
        mock.get(f"{_HUB}/api/kb/5").mock(return_value=httpx.Response(200, json={"id": 5, "name": "制度库"}))
        mock.get(f"{_HUB}/api/kb/9").mock(return_value=httpx.Response(404, json={"detail": "no"}))
        infos = await fetch_knowledge_base_infos([3, 5, 9], registry_token="pat-1")

    assert route.calls.last.request.headers["Authorization"] == "Bearer pat-1"
    assert infos[3].name == "季度报告库" and infos[3].agent_hint == "问毛利率先查这里"
    assert infos[5].agent_hint == ""  # 老版本 bh 没有这个字段也不炸
    assert 9 not in infos  # 拿不到就没有条目，说明里退回写 id


@pytest.mark.asyncio
async def test_fetch_knowledge_base_infos_without_hub_or_token_is_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", _HUB)
    assert await fetch_knowledge_base_infos([3], registry_token=None) == {}
    monkeypatch.delenv("BLADE_SERVICE_HUB_URL", raising=False)
    assert await fetch_knowledge_base_infos([3], registry_token="pat-1") == {}


@pytest.mark.asyncio
async def test_build_knowledge_note_survives_hub_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hub 打不通不阻塞对话：说明照挂，库名退回 id。"""
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", _HUB)
    with respx.mock(assert_all_called=False) as mock:
        mock.get(f"{_HUB}/api/kb/3").mock(side_effect=httpx.ConnectError("boom"))
        note, infos = await build_knowledge_note(kb_ids=[3], registry_token="pat-1")
    assert "《知识库 #3》(id=3)" in note and "先调用 kb_search" in note
    assert infos == {}


@pytest.mark.asyncio
async def test_build_knowledge_note_includes_agent_hint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", _HUB)
    with respx.mock(assert_all_called=True) as mock:
        mock.get(f"{_HUB}/api/kb/3").mock(
            return_value=httpx.Response(200, json={"id": 3, "name": "合同库", "agent_hint": "引用带条款号"})
        )
        note, infos = await build_knowledge_note(kb_ids=[3], registry_token="pat-1")
    # 说明只列库名；agent_hint 随 infos 交给 Engine 投影进上下文
    assert "《合同库》(id=3)" in note and "引用带条款号" not in note
    assert infos[3].agent_hint == "引用带条款号"
