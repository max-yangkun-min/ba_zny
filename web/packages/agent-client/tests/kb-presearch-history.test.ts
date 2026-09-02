import { describe, expect, it } from "vitest"
import {
  ClientProjectionBuilder,
  type ProjectionUpdate,
  type RawEvent,
} from "../src/shared/projection/builder"
import { projectHistory, type RawHistoryEntry } from "../src/shared/projection/history"

/**
 * `GET /messages` 那条重载路径：拿到的是原始 JSONL 条目，由这里的 TS 投影自己
 * 还原成 turn。系统发起的知识库预检索会被写成一条带 tool_calls 的 assistant
 * 消息 + 一条 `role:"tool"` 的结果消息（写入侧见
 * `host/src/blade_agent/host/orchestrator/kb_presearch.py`）。
 *
 * 下面这两条条目的形状由 Python 侧的
 * `tests/test_kb_presearch_injection.py::test_injected_record_jsonl_shape_matches_the_ts_projection_fixture`
 * 钉住——写入侧漂移时那条用例会先炸，提醒同步这里。
 */
const presearchOutput = JSON.stringify({
  summary: "在《季度报告库》检索到 2 条相关内容，回答时引用请标注 [n]。",
  query: "Q2 毛利率为什么下降",
  kb_ids: [3, 5],
  hits: [
    {
      n: 1,
      kb_id: 3,
      kb_name: "季度报告库",
      title: "Q2 经营分析.pdf",
      path: "文档/报告/Q2 经营分析.pdf",
      text: "毛利率环比下降 2.3 个百分点。",
      page: 12,
      heading: "3.2 成本结构",
      preview_url: "http://bos/#/file-preview?path=x&page=12",
    },
    {
      n: 2,
      kb_id: 5,
      kb_name: "制度库",
      title: "费用报销制度.docx",
      path: "制度/费用报销制度.docx",
      text: "差旅费按实际发生报销。",
    },
  ],
})

const entries = (): RawHistoryEntry[] => [
  {
    id: "user-1",
    kind: "message",
    loop_name: "root",
    message: { role: "user", content: "@季度报告库 Q2 毛利率为什么下降" },
  },
  {
    id: "kb-turn-1",
    kind: "message",
    loop_name: "root",
    message: {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_kb_1",
          type: "function",
          display_name: "检索知识库",
          function: {
            name: "kb_search",
            arguments: JSON.stringify({
              query: "Q2 毛利率为什么下降",
              top_k: 8,
              kb_ids: [3, 5],
            }),
          },
        },
      ],
    },
  },
  {
    id: "kb-result-1",
    kind: "message",
    loop_name: "root",
    message: {
      role: "tool",
      tool_call_id: "call_kb_1",
      name: "knowledge:kb_search",
      content: presearchOutput,
      _duration_ms: 120,
    },
  },
  {
    id: "answer-1",
    kind: "message",
    loop_name: "root",
    message: { role: "assistant", content: "毛利率下降主因原材料涨价 [1]。" },
  },
]

describe("注入的知识库预检索记录（GET /messages 重载路径）", () => {
  it("投影出一条完成态的 kb_search 工具调用，并带回全部命中", () => {
    const turns = projectHistory(entries())
    const kbTurn = turns.find((turn) => turn.turn_id === "kb-turn-1")

    expect(kbTurn).toBeDefined()
    // 合成的 assistant 消息不带 `_error`，所以 tool_calls 不会被投影清空——
    // 那正是"刷新后卡片和角标凭空消失"的坑。
    expect(kbTurn!.status).toBe("completed")
    expect(kbTurn!.tool_calls).toHaveLength(1)

    const toolCall = kbTurn!.tool_calls[0]
    // 工具名必须和模型自己调用时一致：citations.ts 按名字过滤证据。
    expect(toolCall.tool_name).toBe("kb_search")
    expect(toolCall.status).toBe("done")
    expect(toolCall.duration_ms).toBe(120)
    expect(JSON.parse(String(toolCall.result)).hits.map((hit: { n: number }) => hit.n)).toEqual([
      1, 2,
    ])
    expect(kbTurn!.blocks.map((block) => block.type)).toEqual(["tool_use", "tool_result"])
  })

  it("和模型的回答落在同一轮里，[n] 才接得上证据", () => {
    const turns = projectHistory(entries())
    const assistantTurns = turns.filter((turn) => turn.role === "assistant")

    // 用户消息之后是"检索"和"回答"两条 assistant turn，前端按相邻 assistant
    // 归成同一个 assistant_turn 块，本轮工具调用汇总时就能看到 kb_search。
    expect(assistantTurns.map((turn) => turn.turn_id)).toEqual(["kb-turn-1", "answer-1"])
    const turnToolCalls = assistantTurns.flatMap((turn) => turn.tool_calls)
    expect(turnToolCalls.map((call) => call.tool_name)).toEqual(["kb_search"])
  })
})

/**
 * 记忆命中时的锚点归属。`memory:inject:done` 带的 turn_id 就是本次 chat 首个模型
 * 回合的 id；预检索插在它之前，绝不能把这个锚点领走——领走了就会连带被改写成
 * 同一个 id，随后真正的回答按 id 替换，检索卡片被覆盖。
 * 后端同一套规则见 `host/src/blade_agent/host/projections/builder.py`
 * 的 `_consume_memory_inject`，用例在 `tests/test_kb_presearch_injection.py`。
 */
const FIRST_TURN_ID = "first-turn-id"
const memoryRefs = [{ id: 7, content_preview: "用户偏好中文回答", skill_name: null }]

const upsertedTurns = (updates: ProjectionUpdate[]) =>
  updates.flatMap((update) => (update.kind === "upsert" ? [update.turn] : []))

describe("记忆锚点与预检索注入（实时投影）", () => {
  const presearchEvents = (kbTurnId: string): RawEvent[] => [
    { type: "memory:inject:done", payload: { turn_id: FIRST_TURN_ID, memory_refs: memoryRefs } },
    { type: "loop:turn", payload: { loop_name: "root", turn_id: kbTurnId, turn: 0 } },
    {
      type: "llm:tool_call:created",
      payload: {
        loop_name: "root",
        id: "call_kb_1",
        function: { name: "kb_search", arguments: '{"query":"Q2 毛利率为什么下降"}' },
      },
    },
    {
      type: "llm:response:done",
      payload: {
        loop_name: "root",
        content: "",
        tool_calls: [
          {
            id: "call_kb_1",
            type: "function",
            function: { name: "kb_search", arguments: '{"query":"Q2 毛利率为什么下降"}' },
          },
        ],
        finish_reason: "tool_calls",
      },
    },
    {
      type: "tool:result:done",
      payload: {
        loop_name: "root",
        tool_call_id: "call_kb_1",
        function: { name: "knowledge:kb_search" },
        content: presearchOutput,
        is_error: false,
      },
    },
  ]

  it("合成回合保留自己的 id，记忆落到真正的首轮回合", () => {
    const builder = new ClientProjectionBuilder()
    const kbTurns = upsertedTurns(
      presearchEvents("kb-turn-1").flatMap(
        (event) => builder.processEvent(event) ?? [],
      ),
    )
    const kbTurn = kbTurns.at(-1)!

    expect(kbTurn.turn_id).toBe("kb-turn-1")
    expect(kbTurn.memory_refs ?? []).toEqual([])
    expect(kbTurn.tool_calls.map((call) => call.tool_name)).toEqual(["kb_search"])

    const [realTurn] = upsertedTurns(
      builder.processEvent({
        type: "loop:turn",
        payload: { loop_name: "root", turn_id: FIRST_TURN_ID, turn: 1 },
      }) ?? [],
    )
    // 回答自成一条 turn，不会按 id 把检索卡片替换掉。
    expect(realTurn.turn_id).toBe(FIRST_TURN_ID)
    expect(realTurn.memory_refs?.map((ref) => ref.id)).toEqual([7])
  })

  it("老事件没带 turn_id 时仍按「下一个回合领走」兜底", () => {
    const builder = new ClientProjectionBuilder()
    builder.processEvent({
      type: "memory:inject:done",
      payload: { memory_refs: memoryRefs },
    })
    const [turn] = upsertedTurns(
      builder.processEvent({
        type: "loop:turn",
        payload: { loop_name: "root", turn_id: "whatever", turn: 1 },
      }) ?? [],
    )
    expect(turn.turn_id).toBe("whatever")
    expect(turn.memory_refs?.map((ref) => ref.id)).toEqual([7])
  })

  it("/messages 重载路径保持两条不同 id 的 turn，和实时投影一致", () => {
    const withMemory: RawHistoryEntry[] = [
      entries()[0],
      {
        id: "memory-inject-1",
        kind: "memory_inject",
        loop_name: "root",
        data: { turn_id: FIRST_TURN_ID, memory_refs: memoryRefs },
      },
      ...entries().slice(1, 3),
      { ...entries()[3], id: FIRST_TURN_ID },
    ]
    const assistantTurns = projectHistory(withMemory).filter(
      (turn) => turn.role === "assistant",
    )
    expect(assistantTurns.map((turn) => turn.turn_id)).toEqual(["kb-turn-1", FIRST_TURN_ID])
    expect(assistantTurns[0].tool_calls.map((call) => call.tool_name)).toEqual(["kb_search"])
    expect(assistantTurns[1].tool_calls).toEqual([])
  })
})
