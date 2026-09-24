/**
 * 聊天一致性夹具（内置 Web 渲染计划）。
 *
 * 内置 Web 的会话运行时就是 agent-client 的 AgentSession（#3060），语义状态的四条路径一致性由
 * packages/agent-client/tests/chat-consistency.test.ts 负责。本文件只补内置 Web 独有的一层：
 * 同一份样本经四条路径得到的 SessionState，交给内置 Web MessageList 的分块逻辑
 * （buildMessageListBlocks / snapshotMessageListRenderPlan）后渲染计划一致；运行中与纯流式对照
 * 同样比较渲染计划。样本与编排复用 packages/agent-client/tests/fixtures/chat-consistency/。
 */
import type { SessionState } from "@blade-hq/agent-client"
import { describe, expect, it } from "vitest"
import { createAgentSessionAdapter } from "../../../packages/agent-client/tests/fixtures/chat-consistency/agent-session-adapter"
import {
  type ComparedPair,
  type ConsistencySample,
  canonical,
  CONVERGED_PATHS,
  dropRawEvent,
  expectConsistent,
  expectOlderPagesConsistent,
  type KnownDefect,
  lastRunCheckpoint,
  loadSamples,
  pathApplies,
  type RuntimeAdapter,
  runPath,
  type SemanticView,
  semanticView,
  supportsCheckpoint,
} from "../../../packages/agent-client/tests/fixtures/chat-consistency/harness"
import {
  buildMessageListBlocks,
  snapshotMessageListRenderPlan,
} from "../src/agent/components/chat/message-list-blocks"

type WebSnapshot = SemanticView & { renderPlan: unknown }

const ERROR_ANCHOR = /^(error-anchor:.*):\d+$/

function normalizeRenderPlan(plan: ReturnType<typeof snapshotMessageListRenderPlan>): unknown {
  return plan.map((block) => ({
    ...(canonical({ ...block, messages: undefined }) as Record<string, unknown>),
    messages: block.messages.map((message) =>
      canonical({
        ...message,
        entry_id:
          typeof message.entry_id === "string" ? message.entry_id.replace(ERROR_ANCHOR, "$1") : message.entry_id,
      }),
    ),
  }))
}

function renderPlanOf(state: SessionState): unknown {
  const blocks = buildMessageListBlocks({
    messages: state.messages,
    agentLoopNames: new Set(Object.keys(state.agentLoops)),
    sessionIsStreaming: state.isStreaming,
    showContexts: false,
  })
  return normalizeRenderPlan(snapshotMessageListRenderPlan(blocks))
}

/** AgentSession 适配器 + 内置 Web 渲染计划（运行时与 agent-client 一侧完全相同，只多导出渲染计划）。 */
function createWebAdapter(): RuntimeAdapter<WebSnapshot> {
  const base = createAgentSessionAdapter()
  return {
    open: (server) => base.open(server),
    snapshot() {
      const semantic = base.snapshot()
      const state = base.state()
      return { ...semantic, renderPlan: renderPlanOf(state) }
    },
    loadOlder: () => base.loadOlder(),
    dispose: () => base.dispose(),
  }
}

const samples = loadSamples()

type Check = "render-plan" | "checkpoint" | "checkpoint-before-end" | "stream-only"

/**
 * 已知不一致：夹具如实暴露、本 PR 不修产品代码的差异（登记方式见 harness.ts 的 KnownDefect）。
 * 键：样本名 → 检查项 → 登记的缺陷。当前没有登记项。
 */
const KNOWN_DEFECTS: Record<string, Partial<Record<Check, KnownDefect[]>>> = {}

function defectsFor(sampleName: string, kind: Check): KnownDefect[] {
  return [...(KNOWN_DEFECTS[sampleName]?.[kind] ?? [])]
}

/** 运行中与纯流式对照：完整语义快照 + 渲染计划。 */
function semanticWithRenderPlan(snapshot: WebSnapshot) {
  return { ...semanticView(snapshot), renderPlan: snapshot.renderPlan }
}

describe("聊天一致性夹具 · 内置 Web 渲染计划", () => {
  describe.each(samples.filter((sample) => sample.history.page_size).map((sample) => [sample.name, sample] as const))(
    "多页历史 %s",
    (_name, sample) => {
      it("加载更早一页：四条路径不丢、不重、不乱序，游标正确", async () => {
        await expectOlderPagesConsistent(sample, createWebAdapter)
      })
    },
  )

  describe.each(samples.map((sample) => [sample.name, sample] as const))("%s", (name, sample) => {
    it("四条路径的渲染计划一致", async () => {
      const history = await runPath(sample, "history", createWebAdapter)
      expect(history.messages).toBeDefined()
      const pairs: ComparedPair[] = []
      for (const path of CONVERGED_PATHS) {
        if (path === "history" || !pathApplies(sample, path)) continue
        const result = await runPath(sample, path, createWebAdapter)
        pairs.push({
          label: `${path} vs history`,
          actual: { renderPlan: result.renderPlan },
          expected: { renderPlan: history.renderPlan },
        })
      }
      expectConsistent(pairs, defectsFor(name, "render-plan"))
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

    it("纯流式投影与历史物化的渲染计划一致", async () => {
      expectConsistent([await streamOnlyPair(sample)], defectsFor(name, "stream-only"))
    })
  })
})

async function checkpointPairs(sample: ConsistencySample, stopAt: number): Promise<ComparedPair[]> {
  const live = await runPath(sample, "live", createWebAdapter, { stopAt })
  const pairs: ComparedPair[] = []
  for (const path of ["reconnect", "replay"] as const) {
    if (!supportsCheckpoint(sample, path, stopAt)) continue
    const result = await runPath(sample, path, createWebAdapter, { stopAt })
    pairs.push({
      label: `${path} @${stopAt}`,
      actual: semanticWithRenderPlan(result),
      expected: semanticWithRenderPlan(live),
    })
  }
  return pairs
}

async function streamOnlyPair(sample: ConsistencySample): Promise<ComparedPair> {
  const history = await runPath(sample, "history", createWebAdapter)
  const streamOnly = await runPath(sample, "stream-only", createWebAdapter)
  return {
    label: "stream-only vs history",
    actual: semanticWithRenderPlan(streamOnly),
    expected: semanticWithRenderPlan(history),
  }
}

/** 证明渲染计划比对抓得住差异：在样本上多坏一处，比对必须失败。 */
describe("夹具能抓住差异 · 内置 Web 渲染计划", () => {
  it("丢掉用户发言：纯流式渲染计划与历史不一致", async () => {
    const toolError = samples.find((sample) => sample.name === "tool-error")
    if (!toolError) throw new Error("缺少 tool-error 样本")
    expectConsistent([await streamOnlyPair(toolError)])
    const broken = dropRawEvent(toolError, (event) => event.type === "user:message")
    const pair = await streamOnlyPair(broken)
    expect(() => expectConsistent([pair])).toThrow(/stream-only vs history/)
  })
})
