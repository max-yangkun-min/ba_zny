/**
 * 聊天一致性夹具（AgentSession 一侧）。同一份协议样本（socket 帧 + REST /turns 响应）分别经：
 *   - 实时：进入会话后按序收到全部帧；
 *   - 历史：会话结束后才进入，只靠 REST 历史物化；
 *   - 断线重连：运行中断开、丢掉中间若干帧，重连后按运行时现有的重新订阅 + 历史对账恢复；
 *   - 回放：运行中途进入，服务端先以 replayed=true 重发当前运行的事件缓冲，再接着实时推送；
 * 四条路径的最终语义状态（messages / askAnswers / agentLoops / activeCompaction / isStreaming / queue）必须一致。
 * 另外两项更严格的对照：
 *   - 运行中：断线重连 / 回放衔接完成后，与一直在线的客户端在同一时刻（最后一轮收尾前）看到的内容一致；
 *   - 纯流式：进入会话后 REST 全部失败，只靠流式投影的结果与历史物化一致（仓库硬规则「流式与历史必须
 *     产生相同结果」；四条路径在 chat:end 后都会用 REST 对账，这一项不被对账掩盖）。
 * 样本、假服务端与编排见 tests/fixtures/chat-consistency/。
 */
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
    for (const event of frame.data.events as Array<{ type: string; payload: Record<string, unknown> }>) {
      if (event.type === "user:message") event.payload.refs = refs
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

/**
 * 已知不一致：夹具如实暴露、本 PR 不修产品代码的差异。每项登记是一个只抹掉那一处差异的归一化
 * （见 harness.ts 的 KnownDefect），其余字段照常用 it 严格比对；同时断言这处差异仍然存在，
 * 缺陷修好时测试会失败并提示删掉登记。键：样本名 → 检查项 → 登记的缺陷。
 */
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

    // AgentSession 在收尾批次里的原始 chat:end 上就会拉历史对账，上一项对它而言已是对账之后；
    // 这一项停在收尾批次之前，两侧都还没对账。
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

/**
 * 证明夹具抓得住差异：不改产品代码，只破坏输入样本，对应的比对必须失败。
 * （四条路径在运行结束后都会用 REST 对账，所以「流式投影算错」要靠纯流式对照抓，
 * 「历史与回放合并出错」要靠运行中对照抓。）
 */
describe("夹具能抓住差异（对样本做破坏）", () => {
  const toolSuccess = samples.find((sample) => sample.name === "tool-success")
  if (!toolSuccess) throw new Error("缺少 tool-success 样本")

  it("丢掉一次投影更新（tool:result:done）：纯流式结果与历史不一致", async () => {
    const broken = dropRawEvent(toolSuccess, (event) => event.type === "tool:result:done")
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
    // 停在最后一轮收尾批次之前：收尾批次会让回放客户端重新对齐，这里要证明的是运行中途的差异能被抓到。
    const stopAt = lastRunCheckpoint(toolSuccess) - 1
    const broken = injectPhantomTurnBefore(toolSuccess, joinAt)
    const live = await runPath(broken, "live", createAgentSessionAdapter, { stopAt })
    const replay = await runPath(broken, "replay", createAgentSessionAdapter, { stopAt })
    expect(replay.messages).not.toEqual(live.messages)
    // 未破坏的样本在同一时刻是一致的：差异确实来自这次破坏。
    const cleanLive = await runPath(toolSuccess, "live", createAgentSessionAdapter, { stopAt })
    const cleanReplay = await runPath(toolSuccess, "replay", createAgentSessionAdapter, { stopAt })
    expect(cleanReplay.messages).toEqual(cleanLive.messages)
  })

  it("带已知缺陷的样本再多坏一处（丢掉用户发言）：收窄后的比对仍然失败", async () => {
    const toolError = samples.find((sample) => sample.name === "tool-error")
    if (!toolError) throw new Error("缺少 tool-error 样本")
    const defects = defectsFor("tool-error", "stream-only")
    // 原样本已经严格一致；丢掉用户发言后仍须报错。
    expectConsistent([await streamOnlyPair(toolError)], defects)
    // 再丢一条 user:message：纯流式少了用户发言，这不是登记过的差异，必须失败。
    const broken = dropRawEvent(toolError, (event) => event.type === "user:message")
    const pair = await streamOnlyPair(broken)
    expect(() => expectConsistent([pair], defects)).toThrow(/stream-only vs history/)
  })

  it("登记的缺陷不再出现时提示删除登记（不会变成永久豁免）", async () => {
    const pair = await streamOnlyPair(toolSuccess)
    // 用测试内的假登记，不依赖任何真实缺陷：真实缺陷修好、登记删掉后这条用例照样成立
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
    // 历史侧和流式侧的终态应严格一致。
    expectConsistent(pairs(replay), defects)
    // 回放路径的终态被改成 failed：两侧都有值，必须失败。
    expect(() => expectConsistent(pairs({ ...replay, status: "failed" }), defects)).toThrow(
      /replay vs history[\s\S]*status/,
    )
    // 重连后的 running 残留和真正运行中的 running 都必须失败。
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
