/**
 * 聊天一致性夹具（内置 Web 一侧 + 两侧对照）。
 *
 * 样本与编排复用 packages/agent-client/tests/fixtures/chat-consistency/（协议级数据，与运行时无关）。
 * 本文件只放内置 Web 旧运行时（AgentSocket + chat-store）的薄适配器，以及它独有的两项比对：
 *   (a) 内置 Web 自己的四条路径最终语义状态一致；
 *   (b) 内置 Web 四条路径的 MessageList 渲染计划（snapshotMessageListRenderPlan）一致；
 *   (c) 与 AgentSession 一侧的最终状态一致（已知且合理的表现差异在比对前剔除，逐条说明见 withoutErrorMessages 上方注释）。
 * 子项 3（#3060）删除内置 Web 旧运行时后，本文件随之删除；AgentSession 一侧的夹具原样保留。
 */
import { BladeClient, toReplaySnapshot } from "@blade-hq/agent-client"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { createAgentSessionAdapter } from "../../../packages/agent-client/tests/fixtures/chat-consistency/agent-session-adapter"
import {
  ASK_PAUSE_OVERWRITE,
  type ComparedPair,
  type ConsistencySample,
  canonical,
  CONVERGED_PATHS,
  dropRawEvent,
  ERROR_TEXT_LIVE_ONLY,
  expectConsistent,
  type FakeServer,
  type KnownDefect,
  lastRunCheckpoint,
  MODE_CHANGE_DUPLICATED_ON_JOIN,
  MODE_CHANGE_MARKER_ID,
  loadSamples,
  normalizeMessages,
  normalizeQueue,
  endsInTerminalStatus,
  pathApplies,
  reconnectsAfterRunEnded,
  SESSION_STATUS_NOT_FROM_HISTORY,
  SESSION_STATUS_STALE_AFTER_RECONNECT,
  ROOT_ANSWER_WITHOUT_DATA,
  type QueueView,
  type RuntimeAdapter,
  runPath,
  SEMANTIC_FIELDS,
  type SemanticField,
  type SemanticView,
  semanticView,
  supportsCheckpoint,
  TOOL_IS_ERROR_IGNORED,
} from "../../../packages/agent-client/tests/fixtures/chat-consistency/harness"
import {
  buildMessageListBlocks,
  snapshotMessageListRenderPlan,
} from "../src/agent/components/chat/message-list-blocks"
import * as sessionsApi from "../src/agent/api/sessions"
import { AgentSocket } from "../src/agent/sockets/event-bridge"
import { useChatStore } from "../src/agent/stores/chat-store"
import { useSessionStore } from "../src/agent/stores/session-store"

type WebSnapshot = SemanticView & {
  messages: Record<string, unknown[]>
  isStreaming: boolean
  queue: QueueView | null
  /** 内置 Web 独有：工作流运行块的实时时间线（chat-store.workflowRuns）。 */
  workflowRuns: unknown
  renderPlan: unknown
}

/**
 * 按 harness.SEMANTIC_FIELDS（= SessionState 全部字段减排除表）逐个写明内置 Web 的对应来源。
 * 内置 Web 的会话状态分散在 chat-store 与 session-store；表的键类型是 SemanticField，
 * SessionState 新增字段、SEMANTIC_FIELDS 随之扩充时这里会编译失败，必须补上来源。
 */
const WEB_FIELD_SOURCES: Record<SemanticField, (sessionId: string) => unknown> = {
  messages: (id) => normalizeMessages(useChatStore.getState().messages[id] ?? []),
  isStreaming: (id) => useChatStore.getState().isStreaming[id] === true,
  // session-store.sessions[].status：由 updateSessionStatus（socket 事件）与会话详情刷新写入。
  status: (id) => webSession(id)?.status ?? null,
  // session-store.modes：由 setMode（mode_change 投影）与历史加载的 current_mode 写入。
  mode: (id) => useSessionStore.getState().modes[id] ?? null,
  // session-store.errorMessages：system:error 写入，chat:start / rewind 清除（输入框上方横幅）。
  errorMessage: (id) => useSessionStore.getState().errorMessages[id] ?? null,
  askAnswers: (id) => canonical(useChatStore.getState().askAnswers[id] ?? {}),
  agentLoops: (id) => canonical(useChatStore.getState().agentLoops[id] ?? {}),
  activeCompaction: (id) => canonical(useChatStore.getState().activeCompactions[id] ?? null),
  // 会话详情里的 replay_state，按 AgentSession 的同一规则归一化。
  replay: (id) => canonical(toReplaySnapshot(webSession(id)?.replay_state as never)),
  queue: (id) => normalizeQueue(useChatStore.getState().queues[id]),
  // 会话详情里的 viewer_role。
  viewerRole: (id) => (webSession(id) as { viewer_role?: string } | undefined)?.viewer_role ?? null,
  nextBefore: (id) => useSessionStore.getState().historyNextBefore[id] ?? null,
  loadingOlder: (id) => useSessionStore.getState().historyLoadingOlder[id] === true,
}

function webSession(id: string) {
  return useSessionStore.getState().sessions.find((session) => session.id === id)
}

const ERROR_ANCHOR = /^(error-anchor:.*):\d+$/

function normalizeRenderPlan(plan: ReturnType<typeof snapshotMessageListRenderPlan>): unknown {
  return plan.map((block) => ({
    ...(canonical({ ...block, messages: undefined }) as Record<string, unknown>),
    messages: block.messages.map((message) =>
      canonical({
        ...message,
        entry_id:
          typeof message.entry_id === "string"
            ? message.entry_id.replace(ERROR_ANCHOR, "$1")
            : message.entry_id,
      }),
    ),
  }))
}

/**
 * 内置 Web 有两条取数通道：AgentSocket 持有的 client，以及 session-store 经 api/sessions 走的
 * 全局 client（切换会话 / 重连时的 setActiveSession 补数走这条）。两条都接到当前 FakeServer。
 * 测试文件内串行执行，同一时刻只有一个活动的 FakeServer。
 */
let activeServer: FakeServer | null = null

function serverOrThrow(): FakeServer {
  if (!activeServer) throw new Error("没有活动的 FakeServer")
  return activeServer
}

function sessionDetail(server: FakeServer, id: string) {
  return {
    id,
    intent: server.sample.title,
    status: server.sessionStatus(),
    created_at: "2026-09-24T02:00:00Z",
    updated_at: "2026-09-24T02:10:00Z",
    viewer_role: "owner",
  }
}

async function turnsPage(query?: { before?: string; fromEntryId?: string }) {
  const page = await serverOrThrow().fetchTurnsPage(query ?? {})
  return { turns: page.turns, nextBefore: page.next_before, currentMode: page.current_mode }
}

beforeAll(() => {
  vi.spyOn(sessionsApi, "getSessionTurnsPage").mockImplementation(((_id: string, query?: never) =>
    turnsPage(query)) as never)
  vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
  vi.spyOn(sessionsApi, "getSession").mockImplementation(((id: string) =>
    Promise.resolve(sessionDetail(serverOrThrow(), id))) as never)
})

function createWebAdapter(): RuntimeAdapter<WebSnapshot> {
  let socket: AgentSocket | null = null
  let sessionId = ""
  return {
    open(server: FakeServer) {
      sessionId = server.sessionId
      activeServer = server
      const client = {
        options: { baseUrl: "http://fixture.local", token: "fixture-token" },
        socket: () => server.socket,
        requestCommand: BladeClient.prototype.requestCommand,
        json: async () => ({}),
        buildAuthedUrl: (path: string) => path,
        sessions: {
          getSession: async (id: string) => sessionDetail(server, id),
          getSessionTurnsPage: async (
            _id: string,
            query?: { before?: string; fromEntryId?: string },
          ) => turnsPage(query),
          getSessionTurns: async () => (await server.fetchTurnsPage()).turns,
          getSessionTasks: async () => [],
        },
      } as unknown as BladeClient
      // 与既有 event-bridge 测试一致：连接已建立，由订阅流程负责进房间与补数。
      server.socket.connected = true
      socket = new AgentSocket(client)
      socket.subscribe(sessionId)
    },
    snapshot() {
      const state = useChatStore.getState()
      const messages = state.messages[sessionId] ?? []
      const agentLoops = state.agentLoops[sessionId] ?? {}
      const isStreaming = state.isStreaming[sessionId] === true
      const blocks = buildMessageListBlocks({
        messages,
        agentLoopNames: new Set(Object.keys(agentLoops)),
        sessionIsStreaming: isStreaming,
        showContexts: false,
      })
      const view = {} as Record<SemanticField, unknown>
      for (const field of SEMANTIC_FIELDS) view[field] = WEB_FIELD_SOURCES[field](sessionId)
      return {
        ...view,
        messages: normalizeMessages(messages),
        isStreaming,
        queue: normalizeQueue(state.queues[sessionId]),
        workflowRuns: canonical(state.workflowRuns[sessionId] ?? {}),
        renderPlan: normalizeRenderPlan(snapshotMessageListRenderPlan(blocks)),
      }
    },
    dispose() {
      socket?.unsubscribe()
      socket?.destroy()
      socket = null
      useChatStore.getState().clearMessages(sessionId)
      useSessionStore.setState((state) => ({
        sessions: state.sessions.filter((session) => session.id !== sessionId),
      }))
      activeServer = null
    },
  }
}

const samples = loadSamples()

type Check = "converged" | "render-plan" | "checkpoint" | "checkpoint-before-end" | "stream-only" | "cross-side"

/**
 * 新发现（#3074）：工作流步骤子回路的 agentLoops.description 由 chat-store 的
 * workflowLoopDescription 从 agent:start 系统通知里取；这条通知只在实时投影里有、不落盘，
 * 历史回退成「工作流步骤」。运行中卡片标题是步骤描述，轮末对账后变成通用标题。
 * 只归一化带 workflowRunId 的子回路的 description，其余字段与普通子回路照常比对。
 */
/** chat-store workflowLoopDescription 找不到 agent:start 通知时的回退标题。 */
const WORKFLOW_STEP_FALLBACK = "工作流步骤"

const WORKFLOW_STEP_LOOP_DESCRIPTION: KnownDefect = {
  issue: "#3074 工作流步骤子回路标题",
  reason: "工作流步骤子回路的 description 流式取自 agent:start 通知，历史回退为「工作流步骤」。",
  // 只在同一个工作流步骤子回路一侧是历史回退标题「工作流步骤」、另一侧是具体描述时取具体描述；
  // 两侧都是具体描述时照常比较。
  normalizePair: (actual, expected) => {
    const loopsOf = (view: unknown) =>
      ((view as Record<string, unknown> | null)?.agentLoops ?? null) as Record<string, Record<string, unknown>> | null
    const left = loopsOf(actual)
    const right = loopsOf(expected)
    if (!left || !right) return [actual, expected]
    const nextLeft = { ...left }
    const nextRight = { ...right }
    for (const name of Object.keys(left)) {
      const a = left[name]
      const b = right[name]
      if (!b || !a.workflowRunId || !b.workflowRunId) continue
      if (a.description === WORKFLOW_STEP_FALLBACK && b.description !== WORKFLOW_STEP_FALLBACK) {
        nextLeft[name] = { ...a, description: b.description }
      } else if (b.description === WORKFLOW_STEP_FALLBACK && a.description !== WORKFLOW_STEP_FALLBACK) {
        nextRight[name] = { ...b, description: a.description }
      }
    }
    return [
      { ...(actual as Record<string, unknown>), agentLoops: nextLeft },
      { ...(expected as Record<string, unknown>), agentLoops: nextRight },
    ]
  },
}

/**
 * 模式切换分隔线重复（MODE_CHANGE_DUPLICATED_ON_JOIN）的连带后果，只在内置 Web 渲染计划里可见：
 * 重连路径的重复分隔线排在用户发言之后，buildMessageListBlocks 看到最后一条不是用户发言，
 * 不补「正在生成」占位块。只去掉 pending-assistant- 占位块并重排序号，只登记在 mode-switch 的
 * 收尾批次前对照。
 */
const PENDING_PLACEHOLDER_HIDDEN_BY_DUPLICATE: KnownDefect = {
  issue: MODE_CHANGE_DUPLICATED_ON_JOIN.issue,
  reason: "重复分隔线排在用户发言之后，运行中的「正在生成」占位块不出现。",
  // 只在一侧有「正在生成」占位块、另一侧没有时，从有的一侧去掉并重排序号；两侧都有照常比较。
  normalizePair: (actual, expected) => {
    const planOf = (view: unknown) => (view as Record<string, unknown> | null)?.renderPlan
    const left = planOf(actual)
    const right = planOf(expected)
    if (!Array.isArray(left) || !Array.isArray(right)) return [actual, expected]
    const isPending = (block: unknown) =>
      String((block as { messages?: Array<{ entry_id?: unknown }> }).messages?.[0]?.entry_id ?? "").startsWith(
        "pending-assistant-",
      )
    const strip = (blocks: unknown[]) =>
      blocks.filter((block) => !isPending(block)).map((block, globalIndex) => ({ ...(block as object), globalIndex }))
    const leftHas = left.some(isPending)
    const rightHas = right.some(isPending)
    if (leftHas === rightHas) return [actual, expected]
    return leftHas
      ? [{ ...(actual as object), renderPlan: strip(left) }, expected]
      : [actual, { ...(expected as object), renderPlan: strip(right) }]
  },
}

/**
 * 已知不一致：夹具如实暴露、本 PR 不修产品代码的差异。每项登记是一个只抹掉那一处差异的归一化
 * （见 harness.ts 的 KnownDefect），其余字段照常用 it 严格比对；同时断言这处差异仍然存在，
 * 缺陷修好时测试会失败并提示删掉登记。键：样本名 → 检查项 → 登记的缺陷。
 */
const KNOWN_DEFECTS: Record<string, Partial<Record<Check, KnownDefect[]>>> = {
  // 真实录制样本（box 2610.0.1）：流式里提问参数为紧凑 JSON，历史为带空格的格式（#3070）。
  "s4-plan-tool-ask": { "stream-only": [ASK_PAUSE_OVERWRITE] },
  // 与 AgentSession 同源（共用 ClientProjectionBuilder）。
  "ask-unanswered": { "stream-only": [ASK_PAUSE_OVERWRITE] },
  "ask-answered": {
    // 收尾批次之前：从 REST 进入的客户端（重连/回放）有 askAnswers，一直在线的没有（#3071）。
    "checkpoint-before-end": [ASK_PAUSE_OVERWRITE, ROOT_ANSWER_WITHOUT_DATA],
    // 根回路作答事件不带 answer_data（#3071）：纯流式拿不到 askAnswers。
    "stream-only": [ASK_PAUSE_OVERWRITE, ROOT_ANSWER_WITHOUT_DATA],
    // 历史接口在作答前后给出的提问参数书写格式不同，一直在线的客户端拿着上一轮结束时的快照（#3070）；
    // 从 REST 进入的客户端（重连）有 askAnswers，一直在线的没有（#3071）。
    checkpoint: [ASK_PAUSE_OVERWRITE, ROOT_ANSWER_WITHOUT_DATA],
  },
  "tool-error": { "stream-only": [TOOL_IS_ERROR_IGNORED] },
  "workflow-run": { "stream-only": [WORKFLOW_STEP_LOOP_DESCRIPTION] },
  "mode-switch": {
    // 模式切换标记流式为随机合成 id，历史为条目 id（与 AgentSession 同源）。
    "stream-only": [MODE_CHANGE_MARKER_ID],
    // 运行中进入会话 / 重连：REST 标记 + 回放重发的 mode:change，分隔线重复。
    // 先对齐条数（去重复），再按位置对齐 id。
    checkpoint: [MODE_CHANGE_DUPLICATED_ON_JOIN, MODE_CHANGE_MARKER_ID],
    // 重连路径的重复分隔线排在用户发言之后，最后一条不再是用户发言，「正在生成」占位块随之不出现。
    "checkpoint-before-end": [
      MODE_CHANGE_DUPLICATED_ON_JOIN,
      PENDING_PLACEHOLDER_HIDDEN_BY_DUPLICATE,
      MODE_CHANGE_MARKER_ID,
    ],
  },
  // 错误横幅（session-store.errorMessages）只由 system:error 写入，历史路径没有。
  "error-turn": {
    converged: [ERROR_TEXT_LIVE_ONLY],
    "stream-only": [ERROR_TEXT_LIVE_ONLY],
  },
}

/**
 * #3060（差集 1）：chat-store.workflowRuns 只由实时 workflow:* 事件填充（event-bridge applyWorkflowEvents），
 * 历史路径为空，由 WorkflowRunBlock 从工具输出重建。只用于「历史 vs 实时」这一组；
 * 实时、重连、回放三条都由实时事件驱动，彼此之间照常严格比对。
 */
const WORKFLOW_RUNS_LIVE_ONLY: KnownDefect = {
  issue: "#3060",
  reason: "workflowRuns 只来自实时事件，历史路径为空。",
  // 只在一侧 workflowRuns 为空（历史路径）、另一侧有运行时取有的一侧；两侧都有照常比较。
  normalizePair: (actual, expected) => {
    const runsOf = (view: unknown) => (view as Record<string, unknown> | null)?.workflowRuns
    const isEmpty = (runs: unknown) => !runs || (typeof runs === "object" && Object.keys(runs as object).length === 0)
    const left = runsOf(actual)
    const right = runsOf(expected)
    if (isEmpty(left) && !isEmpty(right)) return [{ ...(actual as object), workflowRuns: right }, expected]
    if (isEmpty(right) && !isEmpty(left)) return [actual, { ...(expected as object), workflowRuns: left }]
    return [actual, expected]
  },
}

function defectsFor(sampleName: string, kind: Check): KnownDefect[] {
  const defects = [...(KNOWN_DEFECTS[sampleName]?.[kind] ?? [])]
  const sample = samples.find((candidate) => candidate.name === sampleName)
  // 两侧对照里 AgentSession 一侧的会话状态缺陷（按规则登记，同 agent-client 测试的 defectsFor）：
  // 以终态结束的会话历史路径 status 为 null；运行在断线期间结束的重连后停在 running。
  if (sample && kind === "cross-side" && endsInTerminalStatus(sample)) {
    defects.push(SESSION_STATUS_NOT_FROM_HISTORY)
  }
  if (sample && kind === "cross-side" && reconnectsAfterRunEnded(sample)) {
    defects.push(SESSION_STATUS_STALE_AFTER_RECONNECT)
  }
  return defects
}

/**
 * 两侧之间已知且合理的表现差异（不是缺陷），比对前从双方结果里剔除，并在这里逐条说明：
 * 1. 运行错误：AgentSession 把 system:error 物化成 role=error 消息；内置 Web 放在
 *    session-store.errorMessage（输入框上方横幅），不进 messages。错误文案本身的四路径问题
 *    由 AgentSession 一侧的 error-turn 用例登记。
 * 2. 工作流步骤子智能体：内置 Web 的 agentLoops 会为 parent_fork_tool_call_id 指向 workflow:run 的
 *    子回路合成条目（toolCallId = 回路名，带 workflowRunId）；agent-client 还没有这段实现（#3060 差集 1），
 *    这类回路在 AgentSession 里不出现。其余子回路两侧必须一致。
 * 3. workflowRuns 切片是内置 Web 独有的，不参与两侧比对（四路径问题见 WORKFLOW_RUNS_LIVE_ONLY）。
 */
function withoutErrorMessages(messages: Record<string, unknown[]>): Record<string, unknown[]> {
  return Object.fromEntries(
    Object.entries(messages).map(([loop, list]) => [
      loop,
      list.filter((message) => (message as { role?: string }).role !== "error"),
    ]),
  )
}

function withoutWorkflowLoops(agentLoops: unknown): unknown {
  return Object.fromEntries(
    Object.entries((agentLoops ?? {}) as Record<string, { workflowRunId?: string }>).filter(
      ([, loop]) => !loop.workflowRunId,
    ),
  )
}

/**
 * 语义状态：与 AgentSession 一侧共用 harness.semanticView（SEMANTIC_FIELDS，内置 Web 的来源见
 * WEB_FIELD_SOURCES）。渲染计划单独比，workflowRuns 单独登记。
 */
function semantic(snapshot: WebSnapshot) {
  return semanticView(snapshot)
}

/** 运行中与纯流式对照：完整语义快照 + 渲染计划。 */
function semanticWithRenderPlan(snapshot: WebSnapshot) {
  return { ...semanticView(snapshot), renderPlan: snapshot.renderPlan }
}

function hasWorkflowEvents(sample: (typeof samples)[number]) {
  return sample.frames.some(
    (frame) =>
      frame.event === "turn:events" &&
      (frame.data.events as Array<{ type?: string }>).some((event) => event.type?.startsWith("workflow:")),
  )
}

describe("聊天一致性夹具 · 内置 Web（AgentSocket + chat-store）", () => {
  describe.each(samples.map((sample) => [sample.name, sample] as const))("%s", (name, sample) => {
    it("(a) 四条路径的最终语义状态一致", async () => {
      const history = await runPath(sample, "history", createWebAdapter)
      expect(history.messages.root?.length).toBeGreaterThan(0)
      const pairs: ComparedPair[] = []
      for (const path of CONVERGED_PATHS) {
        if (path === "history" || !pathApplies(sample, path)) continue
        const result = await runPath(sample, path, createWebAdapter)
        pairs.push({ label: `${path} vs history`, actual: semantic(result), expected: semantic(history) })
      }
      expectConsistent(pairs, defectsFor(name, "converged"))
    })

    it("(b) 四条路径的渲染计划一致", async () => {
      const history = await runPath(sample, "history", createWebAdapter)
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

    if (hasWorkflowEvents(sample)) {
      it("workflowRuns 切片四条路径一致（历史路径的缺口见 #3060）", async () => {
        const live = await runPath(sample, "live", createWebAdapter)
        const liveFed: ComparedPair[] = []
        for (const path of ["reconnect", "replay"] as const) {
          if (!pathApplies(sample, path)) continue
          const result = await runPath(sample, path, createWebAdapter)
          liveFed.push({
            label: `${path} vs live`,
            actual: { workflowRuns: result.workflowRuns },
            expected: { workflowRuns: live.workflowRuns },
          })
        }
        expectConsistent(liveFed)
        const history = await runPath(sample, "history", createWebAdapter)
        expectConsistent(
          [
            {
              label: "history vs live",
              actual: { workflowRuns: history.workflowRuns },
              expected: { workflowRuns: live.workflowRuns },
            },
          ],
          [WORKFLOW_RUNS_LIVE_ONLY],
        )
      })
    }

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

    it("(c) 与 AgentSession 的最终状态一致（已知差异见上方说明）", async () => {
      const pairs: ComparedPair[] = []
      for (const path of CONVERGED_PATHS) {
        if (!pathApplies(sample, path)) continue
        const web = await runPath(sample, path, createWebAdapter)
        const sdk = await runPath(sample, path, createAgentSessionAdapter)
        pairs.push({
          label: `${path}: 内置 Web vs AgentSession`,
          actual: {
            ...semanticView(web),
            messages: withoutErrorMessages(web.messages),
            agentLoops: withoutWorkflowLoops(web.agentLoops),
          },
          expected: { ...semanticView(sdk), messages: withoutErrorMessages(sdk.messages) },
        })
      }
      expectConsistent(pairs, defectsFor(name, "cross-side"))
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

describe("内置 Web 字段来源", () => {
  it("提问等待中的会话状态与规划模式切换能从 session-store 读到", async () => {
    const ask = samples.find((sample) => sample.name === "ask-unanswered")
    const mode = samples.find((sample) => sample.name === "mode-switch")
    if (!ask || !mode) throw new Error("缺少 ask-unanswered / mode-switch 样本")
    for (const path of ["history", "live"] as const) {
      expect((await runPath(ask, path, createWebAdapter)).status, path).toBe("waiting_for_input")
      expect((await runPath(mode, path, createWebAdapter)).mode, path).toBe("planning")
    }
  })
})

/** 证明收窄后的登记不会吞掉额外回归：在带已知缺陷的样本上再多坏一处，比对必须失败。 */
describe("夹具能抓住差异 · 内置 Web", () => {
  it("带已知缺陷的样本再多坏一处（丢掉用户发言）：收窄后的比对仍然失败", async () => {
    const toolError = samples.find((sample) => sample.name === "tool-error")
    if (!toolError) throw new Error("缺少 tool-error 样本")
    const defects = defectsFor("tool-error", "stream-only")
    expectConsistent([await streamOnlyPair(toolError)], defects)
    const broken = dropRawEvent(toolError, (event) => event.type === "user:message")
    const pair = await streamOnlyPair(broken)
    expect(() => expectConsistent([pair], defects)).toThrow(/stream-only vs history/)
  })
})
