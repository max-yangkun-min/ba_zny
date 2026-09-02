"""chat:send 预检索 → 一次真实的 kb_search 工具调用记录。

覆盖三件事：
1. 注入的记录能被前端两条重载路径读出（`GET /turns` 的 Python 投影；
   `GET /messages` 的原始 JSONL，TS 侧自己投影——这里把 JSONL 的确切形状钉住，
   TS 那侧的用例 `web/packages/agent-client/tests/kb-presearch-history.test.ts`
   吃的就是同一份形状）。
2. 引用编号：预检索拿本轮最靠前的一段，模型随后自己调 kb_search 接着往下排。
3. resume（AskUser 作答续跑）不会重复注入。
"""

from __future__ import annotations

import contextlib
import inspect
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
import respx

from blade_agent.core.events import Event
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host._chat_service import ChatService
from blade_agent.host._engine_skills import EngineSkillMixin
from blade_agent.host.fork_resume import ForkResumeMixin
from blade_agent.host.knowledge_base import KnowledgePresearch, parse_search_response
from blade_agent.host.orchestrator.kb_presearch import inject_presearch_tool_call
from blade_agent.host.projections import ProjectionBuilder, TurnProjection
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.tool_host import KnowledgeToolProvider

_HUB = "http://hub.test"

_HIT_PAYLOAD: dict[str, Any] = {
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
            "text": "毛利率环比下降 2.3 个百分点。",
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


def _presearch(**overrides: Any) -> KnowledgePresearch:
    defaults: dict[str, Any] = {
        "query": "Q2 毛利率为什么下降",
        "kb_ids": [3, 5],
        "hits": parse_search_response(_HIT_PAYLOAD).hits,
        "duration_ms": 120,
    }
    defaults.update(overrides)
    return KnowledgePresearch(**defaults)


class _Recorder:
    """既当 event handler 又当 `_persist_shared_entry` 的替身。

    持久化那半边刻意跟 `orchestrator/chat.py` 里的闭包同构：非 `kind` 的原始
    消息包成 `{"kind": "message", ...}`，`_turn_id` 提上来当 entry id——注入的
    记录能不能被投影读出，取决于的正是这一步。
    """

    def __init__(self, store: JsonlHistoryStore) -> None:
        self.store = store
        self.events: list[Event] = []
        self.branch_tip: str | None = store.active_branch

    def on_event(self, event: Event) -> None:
        self.events.append(event)

    def persist(self, loop_name: str, entry: dict[str, Any]) -> str:
        turn_id = entry.pop("_turn_id", None)
        payload: dict[str, Any] = {
            "kind": "message",
            "loop_name": loop_name,
            "message": entry,
        }
        if isinstance(turn_id, str):
            payload["id"] = turn_id
        entry_id = self.store.append(payload, branch_tip=self.branch_tip)
        self.branch_tip = entry_id
        return entry_id

    def event_types(self) -> list[str]:
        return [event.type for event in self.events]


def _store(tmp_path: Path) -> JsonlHistoryStore:
    store = JsonlHistoryStore(tmp_path)
    store.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "@季度报告库 Q2 毛利率为什么下降"},
        }
    )
    return store


def _inject(
    tmp_path: Path,
    presearch: KnowledgePresearch,
    *,
    allocator: Any = None,
) -> tuple[JsonlHistoryStore, _Recorder, list[dict[str, Any]]]:
    store = _store(tmp_path)
    recorder = _Recorder(store)
    llm_history: list[dict[str, Any]] = []
    inject_presearch_tool_call(
        presearch,
        session_id="s1",
        llm_history=llm_history,
        persist_entry=recorder.persist,
        allocate_citation_range=allocator,
        event_handler=recorder,
        model="test-model",
        context_window=128000,
    )
    return store, recorder, llm_history


# --- 1. 两条重载路径 -------------------------------------------------------


def test_injected_record_survives_the_turns_projection(tmp_path: Path) -> None:
    """`GET /turns` 走的服务端 Python 投影要能读出这条 kb_search 调用和它的结果。

    这条用例真正防的是「assistant 消息带 `_error` → `projection_from_assistant_message`
    把 tool_calls 整个清空 → 刷新后卡片和角标凭空消失」那个坑：只断言 JSONL
    落盘长什么样是防不住的，必须走一遍投影。
    """
    store, _, _ = _inject(tmp_path, _presearch())

    turns = ProjectionBuilder(lambda name: name).from_history(store)
    assistant = [turn for turn in turns if turn.role == "assistant"]
    assert len(assistant) == 1
    turn = assistant[0]
    # 合成的 assistant 消息绝不能被判成 failed——那正是 `_error` 会造成的后果。
    assert turn.status == "completed"
    assert len(turn.tool_calls) == 1
    tool_call = turn.tool_calls[0]
    # 工具名必须和模型自己调用时一致，否则前端按名字过滤会漏掉这条证据。
    assert tool_call.tool_name == "kb_search"
    assert tool_call.status == "done"
    assert json.loads(tool_call.arguments)["query"] == "Q2 毛利率为什么下降"
    hits = json.loads(str(tool_call.result))["hits"]
    assert [hit["n"] for hit in hits] == [1, 2]
    assert hits[0]["title"] == "Q2 经营分析.pdf"
    assert hits[0]["preview_url"].startswith("http://bos/")
    # 工具调用还要在正文 block 里留下 tool_use + tool_result，卡片才渲染得出来。
    assert [block.type for block in turn.blocks] == ["tool_use", "tool_result"]
    assert turn.blocks[0].tool_call_id == tool_call.id


def test_injected_record_jsonl_shape_matches_the_ts_projection_fixture(
    tmp_path: Path,
) -> None:
    """`GET /messages` 返回的就是这些原始 JSONL 条目，TS 侧
    (`shared/projection/history.ts`) 自己投影。这里把两条条目的确切形状钉住：
    改动写入侧而忘了同步 TS 用例时，这条会先炸。

    对应的 TS 用例：`web/packages/agent-client/tests/kb-presearch-history.test.ts`。
    """
    store, _, _ = _inject(tmp_path, _presearch())

    entries = store.entries()
    assistant_entry, tool_entry = entries[-2], entries[-1]

    assert assistant_entry["kind"] == "message"
    assistant = assistant_entry["message"]
    assert assistant["role"] == "assistant"
    assert assistant["content"] == ""
    # 硬约束：合成的 assistant 消息不带 `_error`。
    assert "_error" not in assistant
    (tool_call,) = assistant["tool_calls"]
    assert tool_call["type"] == "function"
    assert tool_call["function"]["name"] == "kb_search"
    # entry id == turn id：实时投影按 turn_id、刷新后按 entry_id 定位同一个 turn。
    assert assistant_entry["id"]

    # 工具结果用 `role:"tool"` 的 message 形态（不是 `kind:"tool_result"`）：只有
    # 这个形态会走 `EXTERNALIZED_MESSAGE_KINDS`，大结果才落得到 tool-results/。
    assert tool_entry["kind"] == "message"
    tool_message = tool_entry["message"]
    assert tool_message["role"] == "tool"
    assert tool_message["tool_call_id"] == tool_call["id"]
    assert tool_message["name"] == "knowledge:kb_search"
    assert tool_message["_duration_ms"] == 120
    assert json.loads(tool_message["content"])["hits"][0]["n"] == 1


def test_large_tool_result_is_externalized_like_a_real_tool_result(
    tmp_path: Path,
) -> None:
    """`role:"tool"` 形态换来的正是这个：超过 10KB 的检索结果落到
    `tool-results/{entry_id}.txt`，读回时自动还原。`kind:"tool_result"` 形态
    不在 `EXTERNALIZED_MESSAGE_KINDS` 里，会把整段正文塞进 session.jsonl。
    """
    huge = parse_search_response(
        {
            "hits": [
                {**_HIT_PAYLOAD["hits"][0], "text": "毛" * 1200} for _ in range(8)
            ]
        }
    ).hits
    store, _, _ = _inject(tmp_path, _presearch(hits=huge))

    tool_entry = store.entries()[-1]
    externalized = (tmp_path / ".blade" / "history" / "tool-results").glob("*.txt")
    assert [path.name for path in externalized] == [f"{tool_entry['id']}.txt"]
    # 读回来的是完整正文，不是 __FILE__ 引用。
    assert json.loads(tool_entry["message"]["content"])["hits"][0]["text"].startswith("毛")


def test_injection_emits_the_live_events_in_order(tmp_path: Path) -> None:
    """实时那条路：前端靠这几个事件把本轮的检索卡片建起来，tracing 靠 `tool:start`
    对上一段 span。顺序和引擎真实工具调用一致。"""
    store, recorder, _ = _inject(tmp_path, _presearch())

    assert recorder.event_types() == [
        "loop:turn",
        "llm:tool_call:created",
        "llm:response:done",
        "tool:start",
        "tool:result:done",
    ]
    loop_turn, created, response_done, tool_start, result_done = recorder.events
    # 实时 turn_id 必须等于落盘的 entry id，刷新前后才是同一个 turn。
    assert loop_turn.payload["turn_id"] == store.entries()[-2]["id"]
    assert created.payload["function"]["name"] == "kb_search"
    assert response_done.payload["tool_calls"][0]["id"] == created.payload["id"]
    assert tool_start.payload["tool_call_id"] == created.payload["id"]
    assert tool_start.payload["tool_name"] == "knowledge:kb_search"
    assert tool_start.payload["arguments"]["query"] == "Q2 毛利率为什么下降"
    assert result_done.payload["tool_call_id"] == created.payload["id"]
    assert result_done.payload["is_error"] is False


def test_tool_start_is_not_forwarded_to_the_frontend(tmp_path: Path) -> None:
    """补发 `tool:start` 是给 tracing 用的。它不在 bridge 的转发列表里，前端收不到，
    因此不会多渲染一张卡片——这条把「不在列表里」钉死，免得以后有人顺手加进去。"""
    del tmp_path
    from blade_agent.server import bridge

    assert "tool:start" not in bridge._RAW_FORWARDED_EVENTS
    assert "tool:start" not in bridge._VIEWER_PROJECTION_EVENTS


def test_injection_opens_and_closes_a_tracing_span(tmp_path: Path) -> None:
    """开了 Langfuse 之类的 tracing 时，合成记录也要有对应的 span——否则历史和 UI
    都显示这次 kb_search 完成了，trace 里却什么都没有。"""
    calls: list[tuple[str, dict[str, Any]]] = []

    class _Tracing:
        def on_tool_start(self, **kwargs: Any) -> None:
            calls.append(("start", kwargs))

        def on_tool_end(self, **kwargs: Any) -> None:
            calls.append(("end", kwargs))

    store = _store(tmp_path)
    recorder = _Recorder(store)
    inject_presearch_tool_call(
        _presearch(),
        session_id="s1",
        llm_history=[],
        persist_entry=recorder.persist,
        allocate_citation_range=None,
        event_handler=recorder,
        tracing_provider=_Tracing(),  # type: ignore[arg-type]
        chat_run_id="run-1",
    )

    assert [name for name, _ in calls] == ["start", "end"]
    start, end = calls[0][1], calls[1][1]
    assert start["tool_name"] == "knowledge:kb_search"
    assert start["chat_run_id"] == "run-1"
    assert start["tool_call_id"] == end["tool_call_id"]
    assert end["is_error"] is False
    assert end["duration_ms"] == 120
    assert json.loads(end["result"])["hits"][0]["n"] == 1


def test_tracing_is_skipped_without_a_chat_run_id(tmp_path: Path) -> None:
    """和引擎真实路径同一个门槛：没有 chat_run_id 就不开 span。"""

    class _Boom:
        def on_tool_start(self, **_kwargs: Any) -> None:
            raise AssertionError("不该开 span")

        def on_tool_end(self, **_kwargs: Any) -> None:
            raise AssertionError("不该关 span")

    store = _store(tmp_path)
    recorder = _Recorder(store)
    inject_presearch_tool_call(
        _presearch(),
        session_id="s1",
        llm_history=[],
        persist_entry=recorder.persist,
        allocate_citation_range=None,
        event_handler=recorder,
        tracing_provider=_Boom(),  # type: ignore[arg-type]
        chat_run_id="",
    )


def test_failed_presearch_shows_up_as_an_errored_tool_call(tmp_path: Path) -> None:
    """检索失败也注入——用户看得见「检索失败」这张卡片。错误必须记在工具结果上
    （`{"error": ...}`），绝不能写成 assistant 消息的 `_error`。"""
    store, recorder, _ = _inject(
        tmp_path, _presearch(hits=None, error="知识库检索超时，请稍后再试")
    )

    assert recorder.events[-1].payload["is_error"] is True
    assert "_error" not in store.entries()[-2]["message"]

    turns = ProjectionBuilder(lambda name: name).from_history(store)
    tool_call = [turn for turn in turns if turn.role == "assistant"][0].tool_calls[0]
    assert tool_call.status == "error"
    assert "知识库检索超时" in json.loads(str(tool_call.result))["error"]


def test_llm_history_gets_both_runtime_messages(tmp_path: Path) -> None:
    """模型这一轮就得看到检索结果；而且下一轮从历史重建出来的上下文要和这一轮
    真正发出去的一致，否则 provider 前缀缓存从这里往后整段失效。"""
    store, _, llm_history = _inject(tmp_path, _presearch())

    assert [message["role"] for message in llm_history] == ["assistant", "tool"]
    assert llm_history[0]["tool_calls"][0]["function"]["name"] == "kb_search"
    assert llm_history[1]["tool_call_id"] == llm_history[0]["tool_calls"][0]["id"]
    # `_turn_id` 已在持久化时被摘走，不会漏进发给 LLM 的消息。
    assert "_turn_id" not in llm_history[0]
    # 回填的 `_entry_id` 指向落盘条目，压缩 / 重水合靠它做映射。
    assert llm_history[0]["_entry_id"] == store.entries()[-2]["id"]
    assert llm_history[1]["_entry_id"] == store.entries()[-1]["id"]


# --- 2. 编号不和后续 kb_search 冲突 -----------------------------------------


@pytest.mark.asyncio
async def test_presearch_takes_the_first_citation_range_then_the_model_continues(
    tmp_path: Path,
) -> None:
    """预检索是本轮第一次检索，拿最靠前的编号段；模型随后自己调 kb_search 接着
    往下排。两批编号必须连续、不重叠、不从 1 重来——否则回答里的 [n] 会把角标
    指到另一批同号的证据上。
    """
    counters: dict[str, int] = {}

    def allocate(session_id: str, count: int) -> int:
        if count <= 0:
            return counters.get(session_id, 0) + 1
        start = counters.get(session_id, 0) + 1
        counters[session_id] = start + count - 1
        return start

    _, _, llm_history = _inject(tmp_path, _presearch(), allocator=allocate)
    presearch_hits = json.loads(llm_history[1]["content"])["hits"]
    assert [hit["n"] for hit in presearch_hits] == [1, 2]

    provider = KnowledgeToolProvider(
        registry_token_resolver=lambda _sid: "pat-1",
        registry_url_provider=lambda: _HUB,
        citation_range_allocator=allocate,
    )
    with respx.mock(assert_all_called=True) as mock:
        mock.post(f"{_HUB}/api/kb/search").mock(
            return_value=httpx.Response(200, json=_HIT_PAYLOAD)
        )
        result = await provider.call_tool(
            "kb_search",
            {"query": "换个说法再搜一次"},
            context=ToolCallContext(session_id="s1", loop_name="root", cwd=str(tmp_path)),
        )
    model_hits = json.loads(result.output)["hits"]
    assert [hit["n"] for hit in model_hits] == [3, 4]

    numbers = [hit["n"] for hit in presearch_hits + model_hits]
    assert numbers == sorted(numbers) and len(set(numbers)) == len(numbers)


def test_citation_counter_is_reset_before_the_presearch_allocates(
    tmp_path: Path,
) -> None:
    """计数器的清零点（进入 `scoped_knowledge_bases`）必须排在预检索之前：作用域
    开在 `Engine._chat` 里而不是调用方，就是为了这个顺序。上一轮留下的计数不能
    让这一轮的预检索从 [9] 起编号。
    """
    from blade_agent.host._engine_skills import EngineSkillMixin

    class _Engine(EngineSkillMixin):
        def __init__(self) -> None:
            self._active_kb_scopes = {}
            self._last_kb_scopes = {}
            self._kb_citation_counters = {"s1": 8}  # 上一轮用到 [8]

    engine = _Engine()
    with engine.scoped_knowledge_bases("s1", [3, 5]):
        _, _, llm_history = _inject(
            tmp_path, _presearch(), allocator=engine.allocate_kb_citation_range
        )
    assert [hit["n"] for hit in json.loads(llm_history[1]["content"])["hits"]] == [1, 2]


# --- 3. 记忆命中 + 预检索注入 + 模型回答 ------------------------------------
#
# `memory:inject:done` 会预先把本次 chat 首个模型回合的 turn_id（chat.py 的
# `first_turn_id`）连同召回的记忆一起挂起来。原先的投影器是「下一个回合无条件
# 领走这个锚点，并把自己的 id 改写成 first_turn_id」——预检索插在首个模型回合
# 之前，就会被改成同一个 id，随后真正的回答按 id 替换，检索卡片被覆盖。
# 现在锚点按 id 认领，只落到本来就该拿它的那一轮。

_FIRST_TURN_ID = "first-turn-id"
_MEMORY_REFS = [{"id": 7, "content_preview": "用户偏好中文回答", "skill_name": None}]


def _memory_inject_entry() -> dict[str, Any]:
    return {
        "id": "memory-inject-1",
        "kind": "memory_inject",
        "loop_name": "root",
        "data": {
            "chat_run_id": "run-1",
            "turn_id": _FIRST_TURN_ID,
            "memory_refs": _MEMORY_REFS,
        },
    }


def _answer_entry() -> dict[str, Any]:
    return {
        "id": _FIRST_TURN_ID,
        "kind": "message",
        "loop_name": "root",
        "message": {"role": "assistant", "content": "毛利率下降主因原材料涨价 [1]。"},
    }


def _history_with_memory_and_presearch(tmp_path: Path) -> tuple[JsonlHistoryStore, str]:
    """还原真实顺序：user → memory_inject → 注入的 kb_search 记录 → 模型回答。"""
    store = _store(tmp_path)
    recorder = _Recorder(store)
    store.append(_memory_inject_entry(), branch_tip=recorder.branch_tip)
    recorder.branch_tip = "memory-inject-1"
    kb_turn_id = inject_presearch_tool_call(
        _presearch(),
        session_id="s1",
        llm_history=[],
        persist_entry=recorder.persist,
        allocate_citation_range=None,
        event_handler=recorder,
    )
    store.append(_answer_entry(), branch_tip=recorder.branch_tip)
    return store, kb_turn_id


def test_memory_anchor_does_not_swallow_the_presearch_turn_on_reload(
    tmp_path: Path,
) -> None:
    """`GET /turns`：两条 assistant turn 必须是两个不同的 id，检索卡片留在自己那条，
    记忆角标落在模型回答那条。"""
    store, kb_turn_id = _history_with_memory_and_presearch(tmp_path)

    turns = ProjectionBuilder(lambda name: name).from_history(store)
    assistant = [turn for turn in turns if turn.role == "assistant"]
    assert [turn.turn_id for turn in assistant] == [kb_turn_id, _FIRST_TURN_ID]

    kb_turn, answer_turn = assistant
    # 检索卡片没有被回答顶掉。
    assert [call.tool_name for call in kb_turn.tool_calls] == ["kb_search"]
    assert json.loads(str(kb_turn.tool_calls[0].result))["hits"][0]["n"] == 1
    assert kb_turn.memory_refs in (None, [])
    # 记忆锚点落在它本来就指名的那一轮。
    assert answer_turn.tool_calls == []
    assert [ref.id for ref in answer_turn.memory_refs or []] == [7]


def test_memory_anchor_does_not_swallow_the_presearch_turn_live(
    tmp_path: Path,
) -> None:
    """实时那条路：事件顺序是 memory:inject:done(first) → 合成 loop:turn → 检索完成
    → 真实 loop:turn(first)。合成回合不能领走锚点，也不能被改写成 first_turn_id。"""
    store = _store(tmp_path)
    recorder = _Recorder(store)
    builder = ProjectionBuilder(lambda name: name)

    class _ToBuilder:
        def on_event(self, event: Event) -> None:
            recorder.on_event(event)
            builder.on_event(event)

    builder.on_event(
        Event(
            type="memory:inject:done",
            session_id="s1",
            payload={"turn_id": _FIRST_TURN_ID, "memory_refs": _MEMORY_REFS},
        )
    )
    kb_turn_id = inject_presearch_tool_call(
        _presearch(),
        session_id="s1",
        llm_history=[],
        persist_entry=recorder.persist,
        allocate_citation_range=None,
        event_handler=_ToBuilder(),
    )
    assert kb_turn_id != _FIRST_TURN_ID

    # 合成回合的投影：id 保持自己的，没被锚点改写，也没拿到记忆。
    kb_turn = builder._turns_by_id[kb_turn_id]
    assert [call.tool_name for call in kb_turn.tool_calls] == ["kb_search"]
    assert kb_turn.memory_refs in (None, [])
    assert _FIRST_TURN_ID not in builder._turns_by_id

    # 真正的首轮回合上来，这才是锚点的主人。
    real_turn = builder.on_event(
        Event(
            type="loop:turn",
            session_id="s1",
            payload={"loop_name": "root", "turn_id": _FIRST_TURN_ID, "turn": 1},
        )
    )
    assert isinstance(real_turn, TurnProjection)
    assert real_turn.turn_id == _FIRST_TURN_ID
    assert [ref.id for ref in real_turn.memory_refs or []] == [7]
    # 两条 turn 各自独立，回答不会按 id 把检索卡片替换掉。
    assert builder._turns_by_id[kb_turn_id].tool_calls[0].tool_name == "kb_search"


def test_memory_anchor_still_falls_back_when_the_turn_id_is_missing(
    tmp_path: Path,
) -> None:
    """老记录 / 老事件里 memory_inject 可能没带 turn_id，那时保留「下一个回合领走」
    的旧行为，不能因为这次改动把记忆角标整个弄丢。"""
    del tmp_path
    builder = ProjectionBuilder(lambda name: name)
    builder.on_event(
        Event(
            type="memory:inject:done",
            session_id="s1",
            payload={"memory_refs": _MEMORY_REFS},
        )
    )
    turn = builder.on_event(
        Event(
            type="loop:turn",
            session_id="s1",
            payload={"loop_name": "root", "turn_id": "whatever", "turn": 1},
        )
    )
    assert isinstance(turn, TurnProjection)
    assert turn.turn_id == "whatever"
    assert [ref.id for ref in turn.memory_refs or []] == [7]


# --- 4. `Engine._chat` 的入口校验与 fork 回答路径 ----------------------------


class _ChatStub(EngineSkillMixin, ForkResumeMixin):
    """只装到能跑通 `_chat` 前半段的最小替身。

    这里要验的是两件纯入口逻辑：kb_ids 与 kb_presearch.kb_ids 必须一致；以及这条
    消息被路由成「回答挂起的子智能体问题」时，预检索结果会被显式丢弃并记日志。
    """

    def __init__(self, pause_state: Any = None) -> None:
        self._active_kb_scopes: dict[str, list[int]] = {}
        self._last_kb_scopes: dict[str, list[int]] = {}
        self._kb_citation_counters: dict[str, int] = {}
        self._active_registry_tokens: dict[str, str] = {}
        self._execution_runtime = SimpleNamespace()
        self._pause_state = pause_state
        self.resumed_child = False
        self._session_manager = SimpleNamespace(
            history_store=lambda _sid: SimpleNamespace(entries=lambda **_kw: [])
        )

    def _chat_operation(self, session_id: str) -> Any:
        del session_id
        return contextlib.nullcontext()

    def ensure_daemon_session_path(self, session_id: str) -> None:
        del session_id

    def _get_existing_modern_session(self, session_id: str) -> Any:
        del session_id
        return SimpleNamespace(user_id="user-1", model=None)

    async def ensure_user_home_async(self, user_id: str) -> None:
        del user_id

    def _remember_session_event_handler(self, session_id: str, handler: Any) -> None:
        del session_id, handler

    def _history_pending_fork_pause(self, session_id: str, **_kwargs: Any) -> None:
        del session_id
        return None

    def _get_fork_pause_state(self, tool_call_id: Any) -> Any:
        del tool_call_id
        return self._pause_state

    def _pending_fork_pause_state(self, session_id: str) -> Any:
        del session_id
        return self._pause_state

    async def _resume_child_fork(self, **kwargs: Any) -> Any:
        del kwargs
        self.resumed_child = True
        return SimpleNamespace(
            status="completed",
            interaction_messages=(),
            trace_context=None,
            llm_config=None,
        )

    async def _queue_post_chat_tasks(self, session_id: str, **kwargs: Any) -> None:
        del session_id, kwargs


@pytest.mark.asyncio
async def test_chat_rejects_a_presearch_whose_scope_disagrees_with_kb_ids() -> None:
    """kb_ids 决定后续无参 kb_search 的默认范围，kb_presearch.kb_ids 决定卡片宣称
    搜了哪些库。传串了当场炸，别留到线上靠肉眼发现证据来源和检索范围对不上。"""
    with pytest.raises(ValueError, match="kb_presearch.kb_ids"):
        await _ChatStub()._chat(
            "s1",
            "问题",
            kb_ids=[3],
            kb_presearch=_presearch(kb_ids=[3, 5]),
        )


@pytest.mark.asyncio
async def test_chat_accepts_a_presearch_matching_kb_ids() -> None:
    stub = _ChatStub(pause_state=SimpleNamespace(session_id="s1"))
    await stub._chat(
        "s1",
        "选 A",
        askuser_answer={"tool_call_id": "ask-1", "selections": {}},
        kb_ids=[3, 5],
        kb_presearch=_presearch(kb_ids=[3, 5]),
    )
    assert stub.resumed_child is True


@pytest.mark.asyncio
async def test_presearch_is_discarded_when_the_message_answers_a_paused_child(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """这条消息其实是在回答挂起的子智能体问题：子回合从父快照重建上下文，预检索
    结果没有可挂靠的位置，只能丢掉。丢掉必须留一条 warning，让「用户 @ 了知识库
    却静默失效」这件事可观测（白付的那次 Hub 检索发生在 server 层，见 issue #2161）。
    """
    stub = _ChatStub(pause_state=SimpleNamespace(session_id="s1"))
    with caplog.at_level(logging.WARNING, logger="blade_agent.host.fork_resume"):
        await stub._chat(
            "s1",
            "选 A",
            askuser_answer={"tool_call_id": "ask-1", "selections": {}},
            kb_ids=[3],
            kb_presearch=_presearch(kb_ids=[3]),
        )

    assert stub.resumed_child is True
    assert any(
        "kb presearch discarded" in record.message for record in caplog.records
    ), caplog.text
    # kb 范围本身仍然生效：子智能体调无参 kb_search 时还搜这些库。
    assert stub._last_kb_scopes["s1"] == [3]


@pytest.mark.asyncio
async def test_chat_facade_forwards_kb_arguments_to_chat() -> None:
    """`engine.chat` 门面必须把 kb_ids / kb_presearch 转发给 `Engine._chat`。

    两个入口带知识库的方式不一样：chat:send 直接调 `engine._chat`（为了自己
    管 `_operation_reserved`），Agent Board 建项目走的是 `engine.chat` 门面
    （`server/routes/_agent_board_bootstrap.py`）。门面是手写的转发层、不是
    `*args/**kwargs` 透传，所以给 `_chat` 加参数时漏掉门面不会有任何静态报错，
    只会在「带知识库建项目」的后台任务里抛 TypeError，智能体循环压根起不来。
    """
    captured: dict[str, Any] = {}

    class _FakeEngine:
        async def _chat(self, session_id: str, message: Any, **kwargs: Any) -> str:
            captured["session_id"] = session_id
            captured["message"] = message
            captured.update(kwargs)
            return "done"

    presearch = _presearch(kb_ids=[3, 5])
    service = ChatService(_FakeEngine())  # type: ignore[arg-type]

    result = await service("s1", "帮我看看 Q2", kb_ids=[3, 5], kb_presearch=presearch)

    assert result == "done"
    assert captured["kb_ids"] == [3, 5]
    assert captured["kb_presearch"] is presearch


def test_chat_facade_exposes_every_kb_keyword_of_chat() -> None:
    """门面的形参必须覆盖 `Engine._chat` 上所有 kb 相关关键字。

    上面那条用例只钉住当前这两个参数；这条兜住「以后又给 `_chat` 加了个 kb_*
    参数、又忘了同步门面」——那同样只会在 Agent Board 那条路上炸。
    """
    chat_params = inspect.signature(ForkResumeMixin._chat).parameters
    facade_params = inspect.signature(ChatService.__call__).parameters
    kb_keywords = {name for name in chat_params if name.startswith("kb_")}

    assert kb_keywords, "ForkResumeMixin._chat 上没有 kb_* 参数，用例的前提变了"
    assert kb_keywords <= set(facade_params), (
        f"engine.chat 门面缺少 kb 参数：{sorted(kb_keywords - set(facade_params))}"
    )
