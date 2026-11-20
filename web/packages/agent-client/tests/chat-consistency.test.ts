import { describe, expect, it } from "vitest"
import { createInitialSessionState, upsertTurn } from "../src/session/state"
import type { TurnProjection } from "../src/schemas/projection"
import { createAgentSessionAdapter } from "./fixtures/chat-consistency/agent-session-adapter"
import {
  type ComparedPair,
  type ConsistencySample,
  compactDiff,
  CONVERGED_PATHS,
  corruptFinalHistoryToolStatus,
  dropRawEvent,
  expectConsistent,
  expectOlderPagesConsistent,
  injectPhantomTurnBefore,
  type KnownDefect,
  lastRunCheckpoint,
  loadSamples,
  pathApplies,
  runPath,
  SEMANTIC_FIELDS,
  SESSION_STATE_EXCLUDED,
  semanticView,
  supportsCheckpoint,
} from "./fixtures/chat-consistency/harness"

const samples = loadSamples()

it("模式标记按条目 id 合并重放，同内容的不同条目仍保留", () => {
  const marker = (id: string, sequence: number, from: string, to: string): TurnProjection => ({
    id,
    turn_id: id,
    sequence,
    loop_id: "root",
    kind: "message",
    role: "system",
    status: "completed",
    blocks: [{ type: "mode_change", content: { from, to } }],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
  })
  let state = createInitialSessionState("mode-id")
  state = upsertTurn(state, marker("e0000001", 1, "executing", "planning"))
  state = upsertTurn(state, marker("e0000001", 2, "executing", "planning"))
  expect(state.turns.map((turn) => turn.turn_id)).toEqual(["e0000001"])
  state = upsertTurn(state, marker("e0000002", 3, "executing", "planning"))
  expect(state.turns.map((turn) => turn.turn_id)).toEqual(["e0000001", "e0000002"])
})

it.each([
  { name: "selected", refs: [{ provider: "plugin" as const, plugin: "knowledge-library", server: "library", id: "policy", label: "差旅制度" }] },
  { name: "cleared", refs: [] },
])("插件条目 $name 在纯流式与历史中一致", async ({ refs }) => {
  const sample = structuredClone(samples.find((item) => item.name === "thinking")!)
  for (const frame of sample.frames) {
    if (frame.event !== "turn:events") continue
    for (const event of frame.data.events as Array<{ type: string; payload: { events?: Array<{ type: string; payload: { turn?: TurnProjection } }> } }>) {
      if (event.type !== "log:record") continue
      for (const child of event.payload.events ?? []) {
        if (child.type === "turn:snapshot" && child.payload.turn?.role === "user") child.payload.turn.refs = refs
      }
    }
  }
  for (const snapshot of sample.history.snapshots) {
    for (const turn of snapshot.response.turns) if (turn.role === "user") turn.refs = refs
  }
  const pair = await streamOnlyPair(sample)
  expectConsistent([pair])
  if (refs.length) expect(pair.actual).toMatchObject({ messages: { root: expect.arrayContaining([expect.objectContaining({ refs })]) } })
})

type Check = "converged" | "checkpoint" | "checkpoint-before-end" | "stream-only"

const KNOWN_DEFECTS: Record<string, Partial<Record<Check, KnownDefect[]>>> = {
}

function defectsFor(sampleName: string, kind: Check): KnownDefect[] {
  return [...(KNOWN_DEFECTS[sampleName]?.[kind] ?? [])]
}

describe("聊天一致性夹具 · AgentSession", () => {
  it("样本覆盖约定的事件类别", () => {
    const categories = new Set(samples.flatMap((sample) => sample.categories))
    for (const category of [
      "text",
      "thinking",
      "tool_success",
      "tool_error",
      "tool_cancelled",
      "ask_unanswered",
      "ask_answered",
      "plan_update",
      "queue",
      "subagent",
      "workflow_run",
      "compaction",
      "error_turn",
      "history_pages",
    ]) {
      expect(categories, category).toContain(category)
    }
  })

  it("语义视图覆盖 SessionState 的全部字段：每个键要么参与比对，要么在排除表里写明理由", () => {
    const keys = Object.keys(createInitialSessionState("completeness")).sort()
    const classified = [...SEMANTIC_FIELDS, ...Object.keys(SESSION_STATE_EXCLUDED)].sort()
    expect(
      classified,
      "SessionState 新增或删除了字段：请在 harness.ts 的 SEMANTIC_FIELDS 或 SESSION_STATE_EXCLUDED 里归类",
    ).toEqual(keys)
    const overlap = SEMANTIC_FIELDS.filter((field) => field in SESSION_STATE_EXCLUDED)
    expect(overlap).toEqual([])
  })

  it("样本覆盖提问等待中的会话状态与规划模式切换，并在比对里出现", async () => {
    const ask = samples.find((sample) => sample.name === "ask-unanswered")
    const mode = samples.find((sample) => sample.name === "mode-switch")
    if (!ask || !mode) throw new Error("缺少 ask-unanswered / mode-switch 样本")
    for (const path of ["history", "live"] as const) {
      expect((await runPath(ask, path, createAgentSessionAdapter)).status, path).toBe("waiting_for_input")
      expect((await runPath(mode, path, createAgentSessionAdapter)).mode, path).toBe("planning")
    }
  })

  it("队列快照纳入用户可见字段：暂停原因、补充目标运行、投递错误", async () => {
    const sample = samples.find((candidate) => candidate.name === "queue-delivery")
    if (!sample) throw new Error("缺少 queue-delivery 样本")
    const final = await runPath(sample, "history", createAgentSessionAdapter)
    expect(final.queue).toMatchObject({
      paused: true,
      pause_reason: "run_failed",
      items: [{ id: "qd1", error: "沙盒启动失败：工作区挂载超时" }, { id: "qd2" }],
    })
    const running = await runPath(sample, "live", createAgentSessionAdapter, {
      stopAt: lastRunCheckpoint(sample),
    })
    expect(running.queue?.items[0]).toMatchObject({
      status: "delivering",
      target_run_id: "run_00000000a001",
    })
  })

  describe.each(samples.filter((sample) => sample.history.page_size).map((sample) => [sample.name, sample] as const))(
    "多页历史 %s",
    (_name, sample) => {
      it("加载更早一页：四条路径不丢、不重、不乱序，游标正确", async () => {
        await expectOlderPagesConsistent(sample, createAgentSessionAdapter)
      })
    },
  )

  describe.each(samples.map((sample) => [sample.name, sample] as const))("%s", (name, sample) => {
    it("四条路径的最终语义状态一致", async () => {
      const history = await runPath(sample, "history", createAgentSessionAdapter)
      expect(history.messages.root?.length).toBeGreaterThan(0)
      const pairs: ComparedPair[] = []
      for (const path of CONVERGED_PATHS) {
        if (path === "history" || !pathApplies(sample, path)) continue
        const result = await runPath(sample, path, createAgentSessionAdapter)
        pairs.push({ label: `${path} vs history`, actual: semanticView(result), expected: semanticView(history) })
      }
      expectConsistent(pairs, defectsFor(name, "converged"))
    })

    it("运行中：断线重连 / 回放与一直在线的中间态一致（含最后一轮收尾批次）", async () => {
      expectConsistent(await checkpointPairs(sample, lastRunCheckpoint(sample)), defectsFor(name, "checkpoint"))
    })

    it("运行中：断线重连 / 回放与一直在线的中间态一致（收尾批次之前）", async () => {
      expectConsistent(
        await checkpointPairs(sample, lastRunCheckpoint(sample) - 1),
        defectsFor(name, "checkpoint-before-end"),
      )
    })

    it("纯流式投影与历史物化一致", async () => {
      expectConsistent([await streamOnlyPair(sample)], defectsFor(name, "stream-only"))
    })
  })
})

async function checkpointPairs(sample: ConsistencySample, stopAt: number): Promise<ComparedPair[]> {
  const live = await runPath(sample, "live", createAgentSessionAdapter, { stopAt })
  const pairs: ComparedPair[] = []
  for (const path of ["reconnect", "replay"] as const) {
    if (!supportsCheckpoint(sample, path, stopAt)) continue
    const result = await runPath(sample, path, createAgentSessionAdapter, { stopAt })
    pairs.push({ label: `${path} @${stopAt}`, actual: semanticView(result), expected: semanticView(live) })
  }
  return pairs
}

async function streamOnlyPair(sample: ConsistencySample): Promise<ComparedPair> {
  const history = await runPath(sample, "history", createAgentSessionAdapter)
  const streamOnly = await runPath(sample, "stream-only", createAgentSessionAdapter)
  return {
    label: "stream-only vs history",
    actual: semanticView(streamOnly),
    expected: semanticView(history),
  }
}

describe("夹具能抓住差异（对样本做破坏）", () => {
  const toolSuccess = samples.find((sample) => sample.name === "tool-success")
  if (!toolSuccess) throw new Error("缺少 tool-success 样本")

  it("丢掉工具结果的权威快照：纯流式结果与历史不一致", async () => {
    const broken = dropRawEvent(toolSuccess, (event) => event.type === "turn:snapshot" && (event.payload.turn as TurnProjection).tool_calls.some((call) => call.id === "call_ls_1" && call.status === "done"))
    const history = await runPath(broken, "history", createAgentSessionAdapter)
    const streamOnly = await runPath(broken, "stream-only", createAgentSessionAdapter)
    expect(streamOnly.messages).not.toEqual(history.messages)
    expect(compactDiff(streamOnly.messages, history.messages)).toContain("tool_calls.0.status")
  })

  it("篡改历史物化结果（工具状态改成失败）：纯流式结果与历史不一致", async () => {
    const broken = corruptFinalHistoryToolStatus(toolSuccess, "call_ls_1", "error")
    const history = await runPath(broken, "history", createAgentSessionAdapter)
    const streamOnly = await runPath(broken, "stream-only", createAgentSessionAdapter)
    expect(compactDiff(streamOnly.messages, history.messages)).toContain('"done" ≠ "error"')
  })

  it("进入会话时历史多出一条回合：回放路径的运行中状态与一直在线的不一致", async () => {
    const joinAt = toolSuccess.paths.replay_join_at
    if (joinAt === undefined) throw new Error("tool-success 缺少 replay_join_at")
    const stopAt = lastRunCheckpoint(toolSuccess) - 1
    const broken = injectPhantomTurnBefore(toolSuccess, joinAt)
    const live = await runPath(broken, "live", createAgentSessionAdapter, { stopAt })
    const replay = await runPath(broken, "replay", createAgentSessionAdapter, { stopAt })
    expect(replay.messages).not.toEqual(live.messages)
    const cleanLive = await runPath(toolSuccess, "live", createAgentSessionAdapter, { stopAt })
    const cleanReplay = await runPath(toolSuccess, "replay", createAgentSessionAdapter, { stopAt })
    expect(cleanReplay.messages).toEqual(cleanLive.messages)
  })

  it("带已知缺陷的样本再多坏一处（丢掉用户发言）：收窄后的比对仍然失败", async () => {
    const toolError = samples.find((sample) => sample.name === "tool-error")
    if (!toolError) throw new Error("缺少 tool-error 样本")
    const defects = defectsFor("tool-error", "stream-only")
    expectConsistent([await streamOnlyPair(toolError)], defects)
    const broken = dropRawEvent(toolError, (event) => event.type === "turn:snapshot" && (event.payload.turn as { role?: string }).role === "user")
    const pair = await streamOnlyPair(broken)
    expect(() => expectConsistent([pair], defects)).toThrow(/stream-only vs history/)
  })

  it("登记的缺陷不再出现时提示删除登记（不会变成永久豁免）", async () => {
    const pair = await streamOnlyPair(toolSuccess)
    const unused: KnownDefect = {
      issue: "#0 测试用假登记",
      reason: "tool-success 样本本来就一致，这项登记不可能是必要的。",
      normalizePair: (actual, expected) => [actual, expected],
    }
    const defects = [...defectsFor("tool-success", "stream-only"), unused]
    expect(() => expectConsistent([pair], defects)).toThrow(/#0 测试用假登记.*请删除对应登记/)
  })

  it("终态被改成另一种终态或停留在 running 时，一致性比对失败", async () => {
    const textReply = samples.find((sample) => sample.name === "text-reply")
    if (!textReply) throw new Error("缺少 text-reply 样本")
    const defects = defectsFor("text-reply", "converged")
    const history = semanticView(await runPath(textReply, "history", createAgentSessionAdapter))
    const live = semanticView(await runPath(textReply, "live", createAgentSessionAdapter))
    const replay = semanticView(await runPath(textReply, "replay", createAgentSessionAdapter))
    expect(live.status).toBe("completed")
    const pairs = (replayView: typeof replay): ComparedPair[] => [
      { label: "live vs history", actual: live, expected: history },
      { label: "replay vs history", actual: replayView, expected: history },
      { label: "replay vs live", actual: replayView, expected: live },
    ]
    expectConsistent(pairs(replay), defects)
    expect(() => expectConsistent(pairs({ ...replay, status: "failed" }), defects)).toThrow(
      /replay vs history[\s\S]*status/,
    )
    expect(() =>
      expectConsistent(
        [
          { label: "live vs history", actual: live, expected: history },
          { label: "stale vs live", actual: { ...replay, status: "running" }, expected: live },
        ],
        defects,
      ),
    ).toThrow(/stale vs live[\s\S]*status/)
    expect(() =>
      expectConsistent(
        [
          { label: "live vs history", actual: live, expected: history },
          { label: "running vs live", actual: { ...replay, status: "running", isStreaming: true }, expected: live },
        ],
        defects,
      ),
    ).toThrow(/running vs live/)
  })
})
