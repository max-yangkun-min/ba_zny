import { snapshotContextAttachments, type ContextAttachment } from "../schemas/context-attachments"
import { completedBackgroundTask, type BackgroundTaskEvent } from "./background"
import { LogCursor } from "./log-cursor"
import type { TopicAssetRef } from "../schemas/topic-assets"
import {
  acceptedPostChatFollowupCompletesLatestRun,
  ClientProjectionBuilder,
  hasChatRunEvent,
  type RawEvent,
} from "../shared/projection"
import type { MessageContent, ToolBridgeContent, ToolCallInfo } from "../schemas/message"
import type { ContentBlock, PatchEnvelope, TurnProjection } from "../schemas/projection"
import type { ReplaySpeed, ReplayState, SessionStatus } from "../schemas/session"
import { CommandRegistry, type CommandHandler } from "../commands/registry"
import { Emitter, type AgentSessionEvents } from "./events"
import type {
  AppCliAttachment,
  AppCliDefinition,
  FileEntry,
  HistoricalCommand,
  SessionTurnIndex,
  SessionTurnIndexItem,
  SessionTurnsPage,
  SessionTurnsQuery,
} from "../resources/sessions"
import { prependOlder, replaceWindow } from "./history-page"
import {
  canEditQueuedMessage,
  isSessionQueueSnapshot,
  parseQueueAck,
  type QueueOperationResult,
} from "./queue"
import { isEntryGoneError } from "../resources/sessions"
import { isOomText, OOM_MESSAGE, userFacingErrorText } from "../shared/oom"
import { isRecord } from "../shared/type-guards"
import {
  buildToolUiCardKey,
  isToolUiCard,
  resolveToolUiCardContent,
} from "../shared/tool-ui-card"
import {
  addErrorMessage,
  addUserMessage,
  applyTurnPatch,
  createInitialSessionState,
  withoutOptimisticUserTurns,
  withWorkflowEvent,
  extractModeFromBlocks,
  markFailed,
  markInterrupted,
  toReplaySnapshot,
  upsertTurn,
  withQueue,
  withTurns,
  type AskUserAnswerData,
  type ConnectionStatus,
  type SessionState,
} from "./state"
import { AgentSessionError } from "./errors"
import { isWorkflowEvent } from "./workflow"

/** SessionHub 注入给 AgentSession 的运行时依赖（socket 收发 + REST 补数）。 */
export interface SessionRuntime {
  emitEvent(event: string, data: unknown): void
  emitWithAck(
    event: string,
    data: unknown,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined>
  ensureConnected(): void
  fetchTurnsPage(
    sessionId: string,
    query?: SessionTurnsQuery,
    init?: RequestInit,
  ): Promise<SessionTurnsPage>
  fetchTurnIndex(sessionId: string): Promise<SessionTurnIndex>
  fetchCommands(sessionId: string): Promise<HistoricalCommand[]>
  /**
   * 会话详情包含会话状态、回放状态、查看权限和运行时类型。`fresh` 为 true 时必须取最新值
   * （重连补数）；为 false 时宿主可以复用刚取过的一份（进入会话）。
   */
  fetchSessionInfo(
    sessionId: string,
    options?: { fresh?: boolean },
  ): Promise<SessionDetailSnapshot>
  updateReplay(
    sessionId: string,
    payload: { speed?: ReplaySpeed; status?: "autonomous" },
  ): Promise<ReplayState | null>
  listDir(sessionId: string, dirPath: string): Promise<FileEntry[]>
  countFiles(sessionId: string, dirPath?: string): Promise<number>
  downloadFile(sessionId: string, filePath: string, downloadName?: string): Promise<void>
  attachAppCli(sessionId: string, definition: AppCliDefinition): Promise<AppCliAttachment>
  /**
   * 归还一份持有。返回 true 表示这是最后一份、实例可以真正释放；
   * 返回 false 表示还有别的持有者，实例必须继续工作。
   */
  onDispose(session: AgentSession): boolean
}

export interface SessionDetailSnapshot {
  status?: SessionStatus
  replay_state?: ReplayState | null
  viewer_role?: "owner" | "viewer"
  runtime_type?: string | null
}

/** 服务端 chat:end 载荷里 AgentSession 关心的字段。 */
export interface ChatEndPayload {
  status?: string
  /** 排队中断：服务端取消了排队中的发送，`cancelled_client_request_ids` 是被取消的请求。 */
  queued?: boolean
  cancelled_client_request_ids?: unknown
  pause_tool_data?: Record<string, unknown>
}

export interface AttachAppOptions {
  /** 可选；只需要页面上下文时无需提供 CLI。 */
  cli?: AppCliDefinition
  /** 每次发送前执行一次；返回当前页面状态的 JSON 对象快照。 */
  getContext: () => Record<string, unknown> | Promise<Record<string, unknown>>
}

export interface SendOptions {
  contextAttachments?: ContextAttachment[]
  /** planning / executing 模式。 */
  mode?: string
  /** AskUserQuestion 的作答（tool_call_id + 选项）。 */
  askUserAnswer?: Record<string, unknown>
  /** 本次运行的模型覆盖。 */
  model?: string
  /** 本次运行是否强制开/关思考。 */
  thinkingOverride?: boolean
  /** 本次运行的推理强度（模型支持时生效）。 */
  reasoningLevel?: string
  whatif?: {
    from_step: number
    quotes: Array<Record<string, unknown>>
    deprecate_entry_ids: string[]
  }
  replayDecision?: "keep_replay" | "continue_replay"
  /** 用户显式选择的知识库 id；后端将元信息作为 once Context 提供给模型。 */
  /** Explicit topic assets for this message only. */
  refs?: import("../schemas/plugin-refs").MessageRef[]
  topicAssetRefs?: TopicAssetRef[]
  /**
   * 声明"会话在跑就把这条消息放进等待队列"。默认不排队、运行中直接报错：
   * 是否真的入队由服务端按运行状态判定（等待回答时发送即作答，不会被误排队）。
   */
  queueWhenRunning?: boolean
}

/** Durable text input with message-scoped application data. Persist this JSON value before calling sendPrepared. */
export interface PreparedSend {
  sessionId: string
  requestId: string
  content: string
  options: PreparedSendOptions
}

export interface PreparedSendOptions {
  contextAttachments?: ContextAttachment[]
  mode?: "planning" | "executing"
  model?: string
  thinkingOverride?: boolean
  reasoningLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
}

export interface DeliveryReceipt {
  requestId: string
  status: "accepted" | "not_found" | "rejected" | "unknown"
  itemId?: string
  queueStatus?: string
  executionId?: string | null
  message?: string
}

const COMMAND_RESTORE_RETRY_BASE_MS = 1_000
const COMMAND_RESTORE_RETRY_MAX_MS = 30_000
/** 队列命令的 ack 超时：操作会改变服务端状态，等太久不如尽早把"结果未知"交给 UI。 */
const QUEUE_ACK_TIMEOUT_MS = 10_000
let fallbackRequestCounter = 0

function createClientRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  fallbackRequestCounter += 1
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${fallbackRequestCounter}`
}


/** 从抛出的错误里取出可展示文案与机器可读原因；认不出的用兜底文案。 */
function describeSessionError(
  error: unknown,
  fallback: string,
): { message: string; code?: string } {
  if (error instanceof AgentSessionError) {
    return {
      message: error.message || fallback,
      ...(error.code ? { code: error.code } : {}),
    }
  }
  if (error instanceof Error && error.message) return { message: error.message }
  return { message: fallback }
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== "string") return null
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isOomResult(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((part) => isOomResult(part))
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>
    if (record.exit_code === 137) return true
    if (typeof record.text === "string" && isOomText(record.text)) return true
    if (typeof record.content === "string" && isOomText(record.content)) return true
    return false
  }
  if (typeof value === "string") {
    const parsed = parseJsonRecord(value)
    if (parsed?.exit_code === 137) return true
    return isOomText(value)
  }
  return false
}

function isToolBridgeContent(value: unknown): value is ToolBridgeContent {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { action?: unknown }).action === "string"
  )
}

function isCursorInvalidError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 409
  )
}

/** 队列命令的传输层失败（超时 / 断线）：结果未知，UI 应保留草稿并提示重试。 */
function queueRequestFailure(error: unknown): QueueOperationResult {
  const failure =
    error instanceof AgentSessionError
      ? { message: error.message, ...(error.code ? { code: error.code } : {}) }
      : { message: error instanceof Error && error.message ? error.message : "队列操作失败" }
  return {
    ok: false,
    conflict: false,
    snapshot: null,
    ...failure,
  }
}

function commandDeliveryKey(deliveryId: string): string {
  return `tool-command:${deliveryId}`
}

interface PendingCommandDelivery {
  deliveryKey: string
  action: string
  payload: unknown
  toolCallId: string | undefined
}

export function sessionStatusFromChatEnd(status: string | undefined): SessionStatus {
  if (status === "paused") return "waiting_for_input"
  if (status === "interrupted") return "interrupted"
  if (status === "failed") return "failed"
  return "completed"
}

interface ManualCompactionRequest {
  runId: string | null
  finishedBeforeAck: Set<string>
  ack: Promise<Record<string, unknown>>
}

function isCompactionFinished(type: string): boolean {
  return type === "compaction:end" || type === "compaction:error" || type === "compaction:abort"
}

function extractTerminalChatEndStatus(events: RawEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== "chat:end") continue
    const status = event.payload?.status
    return typeof status === "string" ? status : "completed"
  }
  return null
}

/**
 * 一个会话的实时状态机：封装 Socket.IO 订阅、历史 + 流式合流、断线补数，
 * 对外只有三样东西——状态快照（getState/subscribe）、动作（send/stop/…）、
 * 语义事件（on/onCommand）。
 *
 * 状态完全归属实例：同一页面创建多个 AgentSession 互不干扰。
 */
export class AgentSession {
  private readonly logCursor = new LogCursor()
  readonly sessionId: string

  private state: SessionState
  /** status 每变化一次加一（单调递增）。异步读取会话详情时据此判断请求期间状态是否变过，避免 running→终态→running 这类来回被误认为「没变」。 */
  private statusRevision = 0

  /** 实时事件写入 status 时调用：值不变也要记一次，才能识别请求期间收到过更新的状态。 */
  private noteLiveStatus(): void {
    this.statusRevision += 1
  }
  private readonly listeners = new Set<() => void>()
  private readonly emitter = new Emitter<AgentSessionEvents>()
  private readonly commands = new CommandRegistry()
  private readonly runtime: SessionRuntime
  private activeReplayPlaybackId: string | null = null
  private readonly projectionBuilder = new ClientProjectionBuilder()

  private readonly pendingTurnPatches = new Map<string, PatchEnvelope>()
  private patchFlushHandle: number | ReturnType<typeof globalThis.setTimeout> | null = null
  private patchFlushCancel: (() => void) | null = null

  private joined = false
  private joinPending: Promise<void> | null = null
  // bootstrap 与每次 reconnect 共用一条订阅生命周期队列。它们都会重置 join
  // 状态并临时设置 replay source，禁止并发，否则较早操作的 finally 会清掉
  // 较晚操作仍在使用的来源上下文。
  private subscriptionQueue: Promise<unknown> = Promise.resolve()
  private replaceQueue: Promise<unknown> = Promise.resolve()
  private timelineEpoch = 0
  /** 定位请求的流水号：被后一次选择取代的那次定位不再提交窗口（见 locateEntry）。 */
  private locateToken = 0
  /** 在途那次定位的请求句柄。**只**服务定位：权威刷新不共用它（见 cancelPendingLocate）。 */
  private locateAbort: AbortController | null = null
  private pagingGeneration = 0
  private liveRevision = 0
  private modeRevision = 0
  private readonly liveRevisions = new Map<string, number>()
  private readonly pendingOptimisticTurnIds = new Set<string>()
  private olderPending: Promise<void> | null = null
  private replaceInFlight = 0
  // 回放控制请求排成一条队列。连着点"5x"再点"退出回放"时，并发发出去的两个
  // 请求响应可能乱序回来，晚到的旧值会把已经退出的会话又显示成回放中；用
  // 序号丢弃过期响应又会在失败时留下中间态。串行执行就没有这些情况：每个
  // 响应都是当时最新的，失败也只影响自己。
  private replayQueue: Promise<unknown> = Promise.resolve()
  // Historical snapshots and live commands share one delivery barrier. A
  // repair closes the barrier before joining, snapshots the raw command log
  // after the join, then releases buffered commands in socket arrival order.
  private commandRestoreQueue: Promise<unknown> = Promise.resolve()
  private commandRecoveryGeneration = 0
  private commandRestoreRetryAttempt = 0
  private commandRestoreRetryHandle: ReturnType<typeof globalThis.setTimeout> | null = null
  private bufferedCommandDeliveries: PendingCommandDelivery[] | null = null
  private pendingReplayMessage: MessageContent | null = null
  private pendingReplayMode: string | undefined
  private pendingReplayRequestId: string | undefined
  private pendingReplayAttachments: ContextAttachment[] | undefined
  private pendingReplayRefs: import("../schemas/plugin-refs").MessageRef[] | undefined
  private pendingReplayTopicAssetRefs: TopicAssetRef[] | undefined
  private recentChatEndAt = 0
  /**
   * 最近一次已经通过 `error` 事件投递过的服务端失败（`message` + `code`）。
   *
   * `chat:send` 被代理时服务端会先发 `system:error`、再用同一条失败回 ack，两条
   * 通道都会到达这里：前者走 `_handleSystemError`，后者走发送失败的回滚。不去重
   * 的话调用方会收到两次同一个 `error`（重复提示、重试逻辑跑两遍）。
   *
   * 带代际边界，只认「本次 `emitWithAck` 等待期间」投递的那一条：否则队列/停止
   * 失败留下的标记会一直挂着，之后一次无关的订阅失败只是文案码相同就被当成
   * 重复而静音。用单调递增的代际号而不是时间戳，同一毫秒内的两条也不会混淆。
   */
  private lastDeliveredSystemError: { message: string; code?: string; generation: number } | null =
    null
  /** 每次投递 `system:error` 递增，用于判定某条失败是否属于本次等待。 */
  private systemErrorGeneration = 0
  private subscriptionReplaySource: "bootstrap_replay" | "reconnect_replay" | null = null
  private disposed = false
  private getAppContext: AttachAppOptions["getContext"] | null = null
  private sendPending = false
  private manualCompactionRequest: ManualCompactionRequest | null = null
  /** Reload requests from retracts/epoch changes; done only when a reload started after the latest one succeeds. */
  private epochReloadRequested = 0
  private epochReloadDone = 0
  private epochReloadRunning = false

  /** 手动整理的在途标记，同时写进状态（界面据此保持「正在整理」，见 SessionState.compactionPending）。 */
  private setManualCompactionRequest(request: ManualCompactionRequest | null): void {
    this.manualCompactionRequest = request
    const pending = request !== null
    if (this.state.compactionPending !== pending) this.update((s) => ({ ...s, compactionPending: pending }))
  }

  private handleManualCompactionFinished(event: RawEvent): void {
    const request = this.manualCompactionRequest
    const runId = event.payload.run_id
    if (!request || !isCompactionFinished(event.type) || typeof runId !== "string" || !runId) return
    if (request.runId === null) request.finishedBeforeAck.add(runId)
    else if (request.runId === runId) this.setManualCompactionRequest(null)
  }
  /** 最近一次还在等服务端结果的发送请求 id；排队中断的 chat:end 据此判断回滚是否过期。 */
  private pendingChatRequestId: string | null = null
  /** 会话详情给出的运行时类型；"native" 时启用原生智能体的投影规则（见 _handleTurnEvents / _handleChatEnd）。 */
  private runtimeType: string | null = null
  /** workflow_run_id → 触发它的 workflow:run 工具调用 id（只有 run:start 事件带工具调用 id）。 */
  private readonly workflowRunToolCalls = new Map<string, string>()
  /**
   * 第一方 Web 的精简模式传输优化：订阅时是否要 token 级事件。null 表示宿主没设置，订阅时不带这个字段。
   * `desiredStreamTokens` 是宿主最新的选择；运行中不切换，等这一轮结束再重订阅。
   */
  private desiredStreamTokens: boolean | null = null
  private joinedStreamTokens: boolean | null = null

  private readonly deliveredCommandKeys = new Set<string>()
  private readonly deliveredToolPreviews = new Map<string, string>()
  private readonly oomNotifiedKeys = new Set<string>()
  private readonly seenToolCallIds = new Set<string>()
  private readonly finishedToolCallIds = new Set<string>()
  private readonly emittedMessageTurnIds = new Set<string>()

  constructor(
    sessionId: string,
    runtime: SessionRuntime,
    connection: ConnectionStatus,
    options: { staticHistory?: boolean; streamTokens?: boolean | null } = {},
  ) {
    this.sessionId = sessionId
    this.runtime = runtime
    this.state = { ...createInitialSessionState(sessionId), connection }
    this.isStatic = options.staticHistory === true
    this.desiredStreamTokens = options.streamTokens ?? null
  }

  /**
   * 静态历史（分享页 / `fromTurns`）：没有目录接口，也**没有**"目录还没到位"这个中间态。
   *
   * 宿主据此决定要不要拿已加载窗口当兜底条目——真实会话在 timeline 被重写后，窗口里还是
   * 旧分支的发言，拿它兜底会把已经失效的 entry id 重新摆到轨道上，点了必然找不到。
   */
  readonly isStatic: boolean

  /**
   * 从一份静态 turn 快照构造只展示历史的会话（例如公开分享页）。`overrides` 覆盖展示相关的少数字段
   * （只读身份、开发调试页模拟的流式状态）。
   */
  static fromTurns(
    sessionId: string,
    turns: TurnProjection[],
    overrides: Partial<Pick<SessionState, "isStreaming" | "status" | "viewerRole">> = {},
  ): AgentSession {
    const readonlyError = () => {
      throw new Error("静态会话只用于展示历史，不能执行会话操作")
    }
    const session = new AgentSession(
      sessionId,
      {
        emitEvent: readonlyError,
        emitWithAck: async () => readonlyError(),
        ensureConnected: readonlyError,
        fetchTurnsPage: async () => ({ turns, nextBefore: null, currentMode: "executing" }),
        // 静态会话（分享页）没有会话目录接口，宿主用已加载的历史兜底条目。
        fetchTurnIndex: async () => ({ sessionId, items: [] }),
        fetchCommands: async () => [],
        // 静态历史没有回放身份可言，给个空详情即可，不要抛错——_bootstrap
        // 不会跑到这里，但保持只读语义一致。
        fetchSessionInfo: async () => ({ replay_state: null }),
        updateReplay: async () => readonlyError(),
        listDir: async () => readonlyError(),
        countFiles: async () => readonlyError(),
        downloadFile: async () => readonlyError(),
        attachAppCli: async () => readonlyError(),
        onDispose: () => true,
      },
      "connected",
      { staticHistory: true },
    )
    session.state = {
      ...withTurns(session.state, turns),
      status: "completed",
      ...overrides,
    }
    return session
  }

  // ---------------------------------------------------------------- 状态订阅

  /** 返回当前会话快照。引用稳定：状态未变化时返回同一对象。 */
  getState(): SessionState {
    return this.state
  }

  get hasOlderHistory(): boolean {
    return this.state.nextBefore !== null
  }

  /** Load the page immediately preceding the current display window. */
  loadOlderHistory(options: { beforeCommit?: () => void } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.olderPending) return this.olderPending
    if (this.replaceInFlight > 0) {
      // A sentinel may fire for an intermediate successful repair while a
      // later queued repair is still pending. Carry that one-shot trigger to
      // the final authoritative window instead of requiring a new
      // intersection transition.
      return this.replaceQueue.then(() => this.loadOlderHistory(options))
    }
    const before = this.state.nextBefore
    if (!before) return Promise.resolve()
    const epoch = this.timelineEpoch
    const generation = this.pagingGeneration
    this.update((state) => ({ ...state, loadingOlder: true }))
    const request = this.runtime
      .fetchTurnsPage(this.sessionId, { before })
      .then((page) => {
        if (
          epoch !== this.timelineEpoch ||
          generation !== this.pagingGeneration ||
          this.state.nextBefore !== before
        ) return
        options.beforeCommit?.()
        this.update((state) => ({
          ...withTurns(state, prependOlder(state.turns, page.turns)),
          nextBefore: page.nextBefore,
          loadingOlder: false,
        }))
      })
      .catch(async (error) => {
        if (
          isCursorInvalidError(error) &&
          epoch === this.timelineEpoch &&
          generation === this.pagingGeneration &&
          this.state.nextBefore === before
        ) {
          // 游标失效 = timeline 已被别处改写：作废导航目录，整窗换成最新一页。
          this.invalidateTimeline()
          this.update((state) => ({ ...state, timelineRevision: state.timelineRevision + 1 }))
          await this.replaceFromHistory()
          return
        }
        // Keep the current window and cursor. A later sentinel entry or an
        // explicit caller retry can safely try the same stable anchor again.
      })
      .finally(() => {
        if (this.olderPending !== request) return
        this.olderPending = null
        this.update((state) => ({ ...state, loadingOlder: false }))
      })
    this.olderPending = request
    return request
  }

  /**
   * 定位到一条窗口外的历史发言：请服务端返回"从这条发言到最新"的窗口并整窗替换。
   *
   * 返回 false 表示这次定位没有落地（请求失败，或期间 timeline 被重写、会话已释放），
   * 当前窗口保持不变，调用方可以原样重试。已加载的发言不要走这里——宿主直接滚动，
   * 一次网络请求都不该发。
   */
  async locateEntry(entryId: string): Promise<boolean> {
    const token = ++this.locateToken
    const controller = new AbortController()
    this.locateAbort?.abort()
    this.locateAbort = controller
    try {
      return await this.replaceFromHistory({
        suppressErrors: false,
        fromEntryId: entryId,
        signal: controller.signal,
        isStale: () => this.locateToken !== token,
      })
    } catch {
      return false
    } finally {
      if (this.locateAbort === controller) this.locateAbort = null
    }
  }

  /**
   * 取消在途定位：用户改选了另一条发言（哪怕那条已经加载、不需要请求），
   * 先前那次定位既不该再落地，也不该继续占着替换队列——排队中的下一次定位
   * 不然要等它跑完（用户看到的是"点了新目标一直转圈"）。
   *
   * **只**中止定位自己的请求：权威刷新（运行结束 / 重连补数）不共用这个 controller，
   * 否则"运行刚结束时点一下侧栏"就会把终态对账一起中止，流式与历史对不上。
   */
  cancelPendingLocate(): void {
    this.locateToken += 1
    this.locateAbort?.abort()
    this.locateAbort = null
  }

  /**
   * 历史被外部改写后（rewind / checkout 分支等由宿主发起的操作）整窗重新加载最新一页：
   * 作废在途的旧结果，递增 `timelineRevision`；同时向服务端确认一次运行状态（改写期间错过的
   * chat:end 会让界面停在「运行中」）。
   */
  async reloadHistory(): Promise<boolean> {
    const replaced = await this.reloadHistoryWindow()
    await this.refreshRunningState().catch(() => undefined)
    return replaced
  }

  private async reloadHistoryWindow(): Promise<boolean> {
    if (this.disposed) return false
    this.invalidateTimeline()
    this.invalidateOlderPaging()
    this.update((state) => ({
      ...state,
      nextBefore: null,
      loadingOlder: false,
      timelineRevision: state.timelineRevision + 1,
    }))
    return this.replaceFromHistory()
  }

  /**
   * 向服务端确认会话此刻是否在运行，校准流式状态（残留的「运行中」会被清掉）。只在已加入房间时
   * 生效；不带 resume，服务端不会重发上一轮的终态事件（否则会被当成一次新的结束）。
   */
  async refreshRunningState(): Promise<void> {
    if (this.disposed || !this.joined) return
    const liveRevision = this.liveRevision
    const response = await this.runtime.emitWithAck(
      "session:subscribe",
      {
        session_id: this.sessionId,
        event_format: "raw",
        ...(this.joinedStreamTokens === null ? {} : { internal_stream_tokens: this.joinedStreamTokens }),
      },
      5_000,
    )
    if (this.disposed || !response || response.ok === false || typeof response.is_running !== "boolean") return
    this._applyRunningState(response.is_running, liveRevision)
  }

  /**
   * timeline 被整体改写（rewind / checkout / 释放）：推进纪元，并把在途定位请求一并中止
   * ——它已经属于旧 timeline，却还占着替换队列，会让改写后的权威窗口排在后面等它跑完。
   * 作废号仍然保留：中止只是让它更早结束。
   */
  private invalidateTimeline(): void {
    this.timelineEpoch += 1
    this.locateAbort?.abort()
    this.locateAbort = null
  }

  /**
   * 拉取当前分支的用户发言目录（消息导航侧栏用）。
   *
   * 不在这里缓存：什么时候该刷新只有调用方知道（会话切换、历史被替换、新发言），
   * 缓存只会让旧条目在 rewind 之后继续可点。
   */
  async loadTurnIndex(): Promise<SessionTurnIndexItem[]> {
    const index = await this.runtime.fetchTurnIndex(this.sessionId)
    return index.items
  }

  /** 订阅状态变化。返回取消订阅函数。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(next: SessionState): void {
    if (next === this.state) return
    if (next.status !== this.state.status) this.statusRevision += 1
    this.state = next
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.warn("[agent-client] 状态订阅回调抛出异常：", error)
      }
    }
  }

  private update(fn: (state: SessionState) => SessionState): void {
    this.setState(fn(this.state))
  }

  // ---------------------------------------------------------------- 语义事件

  /** 监听语义事件（底层逃生舱，见 events.ts）。返回取消函数。 */
  on<K extends keyof AgentSessionEvents>(
    name: K,
    handler: (event: AgentSessionEvents[K]) => void,
  ): () => void {
    return this.emitter.on(name, handler)
  }

  off<K extends keyof AgentSessionEvents>(
    name: K,
    handler: (event: AgentSessionEvents[K]) => void,
  ): void {
    this.emitter.off(name, handler)
  }

  /**
   * 监听智能体下发给宿主页面的指令。
   *
   * action 是技能作者在工具返回值 `_meta.bridge` 里写的契约字符串（如
   * "map.highlight"），由你和技能作者约定；注册前到达的指令会被缓冲补投。
   */
  onCommand(action: string, handler: CommandHandler): () => void {
    return this.commands.onCommand(action, handler)
  }

  // ---------------------------------------------------------------- 动作

  /**
   * 声明当前应用提供的页面上下文和业务 CLI。
   *
   * CLI 安装成功后才保存 getContext；之后每次 send 前恰好读取一次。
   */
  async attachApp(options: AttachAppOptions): Promise<AppCliAttachment | null> {
    const attachment = options.cli
      ? await this.runtime.attachAppCli(this.sessionId, options.cli)
      : null
    this.getAppContext = options.getContext
    return attachment
  }

  /** Prepare a durable text input without sending any network request. */
  prepareSend(content: string, options: PreparedSendOptions = {}): PreparedSend {
    if (!content.trim()) throw new Error("消息不能为空")
    if (Object.keys(options).some(key => !["mode", "model", "thinkingOverride", "reasoningLevel", "contextAttachments"].includes(key))) {
      throw new Error("可靠文本发送不支持这些参数，请使用 send()")
    }
    const snapshot = JSON.parse(JSON.stringify(options)) as PreparedSendOptions
    if (snapshot.contextAttachments) snapshot.contextAttachments = snapshotContextAttachments(snapshot.contextAttachments)
    return { sessionId: this.sessionId, requestId: createClientRequestId(), content, options: snapshot }
  }

  /** Durably enqueue an ordinary text input. Retries must reuse the saved request. */
  async sendPrepared(request: PreparedSend): Promise<DeliveryReceipt> {
    if (request.sessionId !== this.sessionId) throw new Error("发送请求不属于当前会话")
    try {
      this.runtime.ensureConnected()
      const response = await this.runtime.emitWithAck("chat:append", {
        session_id: this.sessionId, client_request_id: request.requestId, message: request.content,
        prepared_options: {
          mode: request.options.mode, model: request.options.model,
          thinking_override: request.options.thinkingOverride, reasoning_level: request.options.reasoningLevel,
          ...(request.options.contextAttachments ? { context_attachments: request.options.contextAttachments } : {}),
        },
      }, QUEUE_ACK_TIMEOUT_MS)
      const result = parseQueueAck(response, this.sessionId)
      if (result.snapshot) this.update((state) => withQueue(state, result.snapshot!))
      // A generic error can happen after the database commit (e.g. broadcast
      // failure). Only an explicit conflict proves this submission was refused.
      if (!result.ok) return {
        requestId: request.requestId,
        status: response?.status === "conflict" ? "rejected" : "unknown",
        message: result.message ?? undefined,
      }
      const delivery = response?.delivery
      if (!isRecord(delivery) || delivery.status !== "accepted") return { requestId: request.requestId, status: "unknown" }
      return {
        requestId: request.requestId, status: "accepted",
        itemId: typeof delivery.item_id === "string" ? delivery.item_id : undefined,
        queueStatus: typeof delivery.queue_status === "string" ? delivery.queue_status : undefined,
        executionId: typeof delivery.execution_id === "string" ? delivery.execution_id : null,
      }
    } catch {
      return { requestId: request.requestId, status: "unknown" }
    }
  }

  /** Owner-authorized lookup; receipts remain until the session is deleted. */
  async getDelivery(requestId: string): Promise<DeliveryReceipt> {
    try {
      this.runtime.ensureConnected()
      const response = await this.runtime.emitWithAck("chat:queue:request", {
        session_id: this.sessionId, client_request_id: requestId,
      }, QUEUE_ACK_TIMEOUT_MS)
      if (response?.status === "accepted") return {
        requestId, status: "accepted",
        itemId: typeof response.item_id === "string" ? response.item_id : undefined,
        queueStatus: typeof response.queue_status === "string" ? response.queue_status : undefined,
        executionId: typeof response.execution_id === "string" ? response.execution_id : null,
      }
      if (response?.status === "not_found") return { requestId, status: "not_found" }
      return { requestId, status: "unknown", message: typeof response?.message === "string" ? response.message : undefined }
    } catch {
      return { requestId, status: "unknown" }
    }
  }

  /** 发送一条消息。字符串或多模态内容均可。 */
  async send(content: MessageContent, options: SendOptions = {}): Promise<boolean> {
    this.runtime.ensureConnected()
    // 只有声明了 queueWhenRunning 的调用方才能把运行中提交交给服务端；其余调用方
    // 维持原有的本地拒绝，不把运行中的一轮打成失败。
    if (
      (this.state.isStreaming && options.queueWhenRunning !== true) ||
      this.state.activeCompaction ||
      this.sendPending ||
      this.manualCompactionRequest
    ) {
      this.update((s) =>
        addErrorMessage(s, "当前回复尚未结束或对话正在整理，请稍后再发送。"),
      )
      return false
    }
    this.sendPending = true
    try {
      return await this.sendUnlocked(content, options)
    } finally {
      this.sendPending = false
    }
  }

  /**
   * 入队一条等待消息（运行中排队 / 暂停期间照常入队）。
   *
   * ack 超时或传输失败时结果未知：用**同一个** `client_request_id` 重试一次，
   * 服务端按 `(session_id, client_request_id)` 幂等，不会制造第二条。
   */
  async queueMessage(content: string): Promise<QueueOperationResult> {
    const text = content.trim()
    if (!text) {
      return { ok: false, conflict: false, snapshot: null, message: "消息不能为空" }
    }
    const payload = {
      session_id: this.sessionId,
      message: text,
      client_request_id: createClientRequestId(),
    }
    try {
      return await this.requestQueueAck("chat:append", payload)
    } catch {
      try {
        return await this.requestQueueAck("chat:append", payload)
      } catch (error) {
        return queueRequestFailure(error)
      }
    }
  }

  /** 修改一条等待消息的正文；`expectedVersion` 是客户端看到的条目版本。 */
  async updateQueuedMessage(
    itemId: string,
    expectedVersion: number,
    content: string,
  ): Promise<QueueOperationResult> {
    return this.runQueueCommand("chat:queue:update", {
      session_id: this.sessionId,
      item_id: itemId,
      expected_version: expectedVersion,
      message: content,
    })
  }

  /**
   * 重排等待消息。`orderedIds` 必须是当前 pending 条目 id 的**完整集合**（顺序任意），
   * 服务端按 `expectedRevision` 校验后整体替换顺序。
   *
   * 拖动排序就该像本地操作一样落地：版本冲突（运行中的任务刚领走一条 / 另一个端也在
   * 动队列）不甩给用户「刷新后重试」，而是拿冲突响应里那份**最新快照**重算一次再提交
   * ——掉队的条目（已经被领取执行的）从顺序里剔除，剩下的保持用户拖出来的相对次序。
   * 最多补两次；仍旧冲突才把结果交回调用方。
   */
  async reorderQueuedMessages(
    expectedRevision: number,
    orderedIds: string[],
  ): Promise<QueueOperationResult> {
    let revision = expectedRevision
    let ids = orderedIds
    let result = await this.runQueueCommand("chat:queue:reorder", {
      session_id: this.sessionId,
      expected_revision: revision,
      ordered_ids: ids,
    })
    for (let attempt = 0; attempt < 2 && !result.ok && result.conflict; attempt++) {
      const snapshot = result.snapshot
      if (!snapshot) break
      const pending = snapshot.items.filter(canEditQueuedMessage)
      const live = new Set(pending.map((item) => item.id))
      // 用户拖出来的次序优先，只保留还在队列里的；服务端新出现的条目补在后面。
      const next = ids.filter((id) => live.has(id))
      for (const item of pending) if (!next.includes(item.id)) next.push(item.id)
      if (next.length === 0) {
        // 队列已经被清空（条目都开始执行了）：这次拖动没有可排的东西，按成功返回
        // 最新快照让界面同步，而不是给用户报一句他无法处理的「刷新后重试」。
        return { ok: true, conflict: false, snapshot, message: null }
      }
      revision = snapshot.revision
      ids = next
      result = await this.runQueueCommand("chat:queue:reorder", {
        session_id: this.sessionId,
        expected_revision: revision,
        ordered_ids: ids,
      })
    }
    return result
  }

  /** 删除一条等待消息；不传版本时由服务端自行判定。 */
  async cancelQueuedMessage(
    itemId: string,
    expectedVersion?: number,
  ): Promise<QueueOperationResult> {
    return this.runQueueCommand("chat:queue:cancel", {
      session_id: this.sessionId,
      item_id: itemId,
      expected_version: expectedVersion,
    })
  }

  /** 立即补充：把等待消息交给当前运行，在下一个接收点消费，不停止也不另起一轮。 */
  async deliverQueuedMessage(
    itemId: string,
    expectedVersion: number,
  ): Promise<QueueOperationResult> {
    return this.runQueueCommand("chat:queue:deliver", {
      session_id: this.sessionId,
      item_id: itemId,
      expected_version: expectedVersion,
    })
  }

  /** 继续执行：清除暂停，并按当前顺序恢复逐条接续。 */
  async resumeQueue(): Promise<QueueOperationResult> {
    return this.runQueueCommand("chat:queue:resume", { session_id: this.sessionId })
  }

  /** 拉取一份权威队列快照。首次连接与每次重连后由实例自动调用，也可以手动刷新。 */
  async refreshQueue(): Promise<QueueOperationResult> {
    return this.runQueueCommand("chat:queue:list", { session_id: this.sessionId })
  }

  /**
   * 发出一条队列命令并安装 ack 里的快照。
   * 传输层失败（超时 / 断线）会 reject，由调用方决定是否重试。
   */
  private async requestQueueAck(
    event: string,
    payload: Record<string, unknown>,
  ): Promise<QueueOperationResult> {
    this.runtime.ensureConnected()
    const response = await this.runtime.emitWithAck(event, payload, QUEUE_ACK_TIMEOUT_MS)
    const result = parseQueueAck(response, this.sessionId)
    const snapshot = result.snapshot
    if (snapshot) this.update((state) => withQueue(state, snapshot))
    return result
  }

  /** 队列命令的对外入口：传输失败只体现为失败结果，不向调用方抛异常。 */
  private async runQueueCommand(
    event: string,
    payload: Record<string, unknown>,
  ): Promise<QueueOperationResult> {
    try {
      return await this.requestQueueAck(event, payload)
    } catch (error) {
      return queueRequestFailure(error)
    }
  }

  private async sendUnlocked(content: MessageContent, options: SendOptions): Promise<boolean> {
    const contextAttachments = options.contextAttachments ? snapshotContextAttachments(options.contextAttachments) : undefined
    await this.ensureIdleBeforeSend()
    if (
      (this.state.isStreaming && options.queueWhenRunning !== true) ||
      this.state.activeCompaction ||
      this.manualCompactionRequest
    ) {
      this.update((s) =>
        addErrorMessage(s, "当前回复尚未结束或对话正在整理，请稍后再发送。"),
      )
      return false
    }
    let appContext: Record<string, unknown> | undefined
    if (this.getAppContext) {
      try {
        const rawContext = await this.getAppContext()
        if (!isRecord(rawContext)) {
          throw new Error("getContext 必须返回 JSON 对象")
        }
        const serialized = JSON.stringify(rawContext)
        if (serialized === undefined) {
          throw new Error("getContext 必须返回可序列化的 JSON 对象")
        }
        const normalized = JSON.parse(serialized)
        if (!isRecord(normalized)) {
          throw new Error("getContext 必须返回 JSON 对象")
        }
        appContext = normalized
      } catch (error) {
        const message =
          error instanceof Error && error.message
            ? `读取应用上下文失败：${error.message}`
            : "读取应用上下文失败，消息未发送"
        this.update((s) => addErrorMessage(s, message))
        return false
      }
    }
    const wasStreaming = this.state.isStreaming
    const askUserAnswer = options.askUserAnswer
    let optimisticTurnId: string | null = null
    const clientRequestId = createClientRequestId()
    let optimisticAskAnswer: AskUserAnswerData | undefined
    let previousAskAnswer: AskUserAnswerData | undefined
    this.update((state) => {
      const next = addUserMessage(state, content, clientRequestId, options.topicAssetRefs, options.refs, contextAttachments)
      optimisticTurnId = next.turns.at(-1)?.turn_id ?? null
      return next
    })
    if (optimisticTurnId) this.markOptimisticTurnPending(optimisticTurnId)
    this.update((s) => ({ ...s, isStreaming: true }))
    if (askUserAnswer && typeof askUserAnswer.tool_call_id === "string") {
      const { tool_call_id, ...rest } = askUserAnswer
      previousAskAnswer = this.state.askAnswers[tool_call_id]
      optimisticAskAnswer = rest as unknown as AskUserAnswerData
      this.update((s) => ({
        ...s,
        askAnswers: { ...s.askAnswers, [tool_call_id as string]: optimisticAskAnswer! },
      }))
    }
    if (!options.replayDecision) {
      this.pendingReplayMessage = content
      this.pendingReplayMode = options.mode
      this.pendingReplayRequestId = clientRequestId
      this.pendingReplayAttachments = contextAttachments
      this.pendingReplayRefs = options.refs
      this.pendingReplayTopicAssetRefs = options.topicAssetRefs
    }
    this.pendingChatRequestId = clientRequestId
    const payload = {
      session_id: this.sessionId,
      message: content,
      client_request_id: clientRequestId,
      mode: options.mode,
      askuser_answer: askUserAnswer,
      model: options.model,
      thinking_override: options.thinkingOverride,
      reasoning_level: options.reasoningLevel,
      whatif: options.whatif,
      replay_decision: options.replayDecision,
      app_context: appContext,
      context_attachments: contextAttachments,
      refs: options.refs,
      topic_asset_refs: options.topicAssetRefs,
      // 运行中提交不必由客户端挑命令：服务端按会话运行状态决定直接执行还是入队。
      queue_when_running: options.queueWhenRunning === true,
    }
    try {
      await this.ensureJoined()
    } catch (error) {
      const failure = describeSessionError(error, "会话订阅失败，消息未发送")
      this.rollbackOptimisticSend(
        optimisticTurnId,
        askUserAnswer,
        optimisticAskAnswer,
        previousAskAnswer,
        wasStreaming,
        failure.message,
        failure.code,
      )
      return false
    }
    // 本次等待的起点：只有这之后投递的 system:error 才可能是本条 ack 的重复件。
    const waitStartedAt = this.systemErrorGeneration
    try {
      const response = await this.runtime.emitWithAck("chat:send", payload, 30_000)
      if (response?.status === "queued") {
        // 服务端按运行状态把这条消息改道进了等待队列：撤掉乐观消息交给队列面板。
        // ack 里的 running 是服务端判定那一刻的快照，可能已经被这期间到达的
        // chat:end 顶掉，所以只拿它撤销我们的乐观流式置位（确认没有运行），
        // 不用它把流式标记顶上去——那会留下"正在生成"却没有运行可收尾。
        this.discardOptimisticSend(
          optimisticTurnId,
          askUserAnswer,
          optimisticAskAnswer,
          previousAskAnswer,
        )
        const snapshot = parseQueueAck(response, this.sessionId).snapshot
        const running = response.running === true
        this.update((current) => {
          const next = running ? current : { ...current, isStreaming: false }
          return snapshot ? withQueue(next, snapshot) : next
        })
        return true
      }
      if (response?.status !== "accepted") {
        throw new AgentSessionError(
          typeof response?.message === "string"
            ? response.message
            : "消息未被服务端接受",
          typeof response?.code === "string" ? response.code : undefined,
        )
      }
      return true
    } catch (error) {
      const failure = describeSessionError(error, "消息发送失败，请重试")
      this.rollbackOptimisticSend(
        optimisticTurnId,
        askUserAnswer,
        optimisticAskAnswer,
        previousAskAnswer,
        wasStreaming,
        failure.message,
        failure.code,
        waitStartedAt,
      )
      return false
    }
  }

  private rollbackOptimisticSend(
    optimisticTurnId: string | null,
    askUserAnswer: Record<string, unknown> | undefined,
    optimisticAskAnswer: AskUserAnswerData | undefined,
    previousAskAnswer: AskUserAnswerData | undefined,
    wasStreaming: boolean,
    message: string,
    code?: string,
    /** 本次等待开始时的代际号；不传表示没有可去重的窗口（如订阅失败）。 */
    waitStartedAt?: number,
  ): void {
    this.discardOptimisticSend(
      optimisticTurnId,
      askUserAnswer,
      optimisticAskAnswer,
      previousAskAnswer,
    )
    // 同内置 Web AgentSocket.send：只撤销本次提交设置的乐观运行状态。
    // 已有运行的状态交给事件更新，既不误停，也不复活已结束的运行。
    this.update((current) =>
      addErrorMessage(wasStreaming ? current : { ...current, isStreaming: false }, message),
    )
    if (!wasStreaming) this.applyDesiredStreamTokens()
    // 发送/订阅失败以前只有聊天流里的一条红字，调用方拿不到机器可读原因；
    // error 事件本就承诺覆盖"发送失败"，把 code 一起带出去。
    //
    // 但服务端代理失败时会先发 system:error 再回同一个失败 ack，那条已经投递过
    // 了；这里再 emit 一次会让调用方收到重复的 error（重复提示、重试跑两遍）。
    // 只认本次等待窗口内投递、且文案与 code 都相同的那一条。
    const delivered = this.lastDeliveredSystemError
    if (
      waitStartedAt !== undefined &&
      delivered &&
      delivered.generation > waitStartedAt &&
      delivered.message === message &&
      delivered.code === code
    ) {
      this.lastDeliveredSystemError = null
      return
    }
    this.emitter.emit("error", { message, ...(code ? { code } : {}) })
  }

  /** 撤回一次乐观提交：移除乐观消息、恢复提问作答、清掉回放草稿。 */
  private discardOptimisticSend(
    optimisticTurnId: string | null,
    askUserAnswer: Record<string, unknown> | undefined,
    optimisticAskAnswer: AskUserAnswerData | undefined,
    previousAskAnswer: AskUserAnswerData | undefined,
  ): void {
    if (optimisticTurnId && this.pendingChatRequestId && optimisticTurnId === `local-user-${this.pendingChatRequestId}`) {
      this.pendingChatRequestId = null
    }
    this.pendingReplayMessage = null
    this.pendingReplayMode = undefined
    this.pendingReplayRequestId = undefined
    this.pendingReplayAttachments = undefined
    this.pendingReplayRefs = undefined
    this.pendingReplayTopicAssetRefs = undefined
    this.update((current) => {
      // withTurns 第一个参数要传已经去掉这条乐观 turn 的 current（而不是原始
      // current）：withTurns 内部会把"这批 incoming 没认领的本地乐观 turn"
      // 保留下来（应对真正的全量快照场景），如果这里传原始 current，它会把
      // 我们刚刚主动要撤回的这条乐观 turn 当成"还没被认领"重新拼回去，等于
      // 撤回失败。
      const filtered = optimisticTurnId
        ? current.turns.filter((turn) => turn.turn_id !== optimisticTurnId)
        : current.turns
      let next = optimisticTurnId
        ? withTurns({ ...current, turns: filtered }, filtered)
        : current
      const toolCallId =
        askUserAnswer && typeof askUserAnswer.tool_call_id === "string"
          ? askUserAnswer.tool_call_id
          : null
      if (toolCallId && next.askAnswers[toolCallId] === optimisticAskAnswer) {
        const askAnswers = { ...next.askAnswers }
        if (previousAskAnswer === undefined) {
          delete askAnswers[toolCallId]
        } else {
          askAnswers[toolCallId] = previousAskAnswer
        }
        next = { ...next, askAnswers }
      }
      return next
    })
    if (optimisticTurnId) {
      this.pendingOptimisticTurnIds.delete(optimisticTurnId)
      this.liveRevisions.delete(optimisticTurnId)
    }
  }

  /** 停止当前回复。 */
  async stop(): Promise<Record<string, unknown>> {
    const request = this.manualCompactionRequest
    if (request) {
      // Reuse the existing bounded ACK wait. Never cancel a different run just
      // because this request has not received its server-owned ID yet.
      const ack = await request.ack
      if (ack.status !== "accepted") return ack
      if (this.manualCompactionRequest !== request) return { status: "idle" }
      return await this.runtime.emitWithAck("chat:stop", {
        session_id: this.sessionId,
        chat_run_id: request.runId,
      }, 35_000) ?? {}
    }
    const response = await this.runtime.emitWithAck("chat:stop", { session_id: this.sessionId }, 35_000) ?? {}
    const cancelled = response.cancelled_client_request_ids
    if (response.status === "stopped" && Array.isArray(cancelled) &&
        this.pendingChatRequestId !== null && cancelled.includes(this.pendingChatRequestId)) {
      // Replay can be stopped before any playback event exists. Only settle
      // the acknowledged request; an older stop must not clear a newer send.
      this.pendingChatRequestId = null
      this.update((state) => ({ ...withoutOptimisticUserTurns(state, cancelled), isStreaming: false }))
      this.applyDesiredStreamTokens()
    }
    return response
  }

  /** 手动触发上下文压缩。 */
  compact(): Promise<Record<string, unknown>> {
    if (this.state.isStreaming || this.state.activeCompaction || this.manualCompactionRequest) {
      return Promise.resolve({
        status: "error",
        message: "当前回复尚未结束或对话正在整理，请稍后再试。",
      })
    }
    const request: ManualCompactionRequest = {
      runId: null,
      finishedBeforeAck: new Set(),
      ack: Promise.resolve()
        .then(() => this.runtime.emitWithAck("chat:compact", { session_id: this.sessionId }, 30_000))
        .then((response) => {
          const result = response ?? {}
          if (result.status !== "accepted") {
            if (this.manualCompactionRequest === request) this.setManualCompactionRequest(null)
            return result
          }
          if (typeof result.run_id !== "string" || !result.run_id) {
            throw new AgentSessionError("整理请求确认缺少 run_id，无法确认运行状态")
          }
          request.runId = result.run_id
          if (request.finishedBeforeAck.has(request.runId) && this.manualCompactionRequest === request) {
            this.setManualCompactionRequest(null)
          }
          request.finishedBeforeAck.clear()
          return result
        })
        .catch((error) => {
          if (this.manualCompactionRequest === request) this.setManualCompactionRequest(null)
          throw error
        })
        .finally(() => {
          if ((!this.manualCompactionRequest || this.manualCompactionRequest === request) &&
              this.state.activeCompaction?.compaction_id === "pending-manual-compaction") {
            this.update((state) => ({ ...state, activeCompaction: null }))
          }
        }),
    }
    this.setManualCompactionRequest(request)
    this.update((state) => ({
      ...state,
      activeCompaction: {
        turn_id: "pending-manual-compaction",
        compaction_id: "pending-manual-compaction",
        status: "streaming",
        trigger: "manual",
      },
    }))
    return request.ack
  }

  /**
   * 把一段业务数据作为附件放进聊天输入框（比如地图上选中的点位）。
   * 附件随下一条消息一起发给智能体。需要 ChatView / useChat 渲染层配合展示；
   * 无 UI 场景可直接用 send()。
   */
  attach(label: string, data: unknown): void {
    const content = typeof data === "string" ? data : JSON.stringify(data, null, 2)
    this.emitter.emit("attachRequested", { label, content })
  }

  /** 往聊天输入框追加一段文字（不发送）。 */
  insertText(text: string): void {
    this.emitter.emit("insertTextRequested", { text })
  }

  /** 列出工作区的一层目录。 */
  listDir(dirPath = ""): Promise<FileEntry[]> {
    return this.runtime.listDir(this.sessionId, dirPath)
  }

  /** 递归统计工作区文件数（不含目录）。 */
  countFiles(dirPath = ""): Promise<number> {
    return this.runtime.countFiles(this.sessionId, dirPath)
  }

  /** 在浏览器中下载一个工作区文件。 */
  downloadFile(filePath: string, downloadName?: string): Promise<void> {
    return this.runtime.downloadFile(this.sessionId, filePath, downloadName)
  }

  /**
   * 归还一份持有。同一个会话被多处 connect 时按引用计数释放：只有最后
   * 一份归还才真正断开订阅与监听器，之前的归还不影响仍在使用的一方。
   */
  dispose(): void {
    if (this.disposed) return
    if (!this.runtime.onDispose(this)) return
    this.disposed = true
    this.invalidateTimeline()
    this.invalidateOlderPaging()
    this.state = { ...this.state, nextBefore: null, loadingOlder: false }
    this.cancelPatchFlush()
    this.listeners.clear()
    this.emitter.clear()
    this.commands.clear()
    this.commandRecoveryGeneration += 1
    this.commandRestoreRetryAttempt = 0
    this.bufferedCommandDeliveries = null
    if (this.commandRestoreRetryHandle !== null) {
      globalThis.clearTimeout(this.commandRestoreRetryHandle)
      this.commandRestoreRetryHandle = null
    }
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  // ------------------------------------------------------- Hub 回调（内部）

  /** @internal 连接状态变化（同 client 下所有会话共享一条连接）。 */
  _setConnection(connection: ConnectionStatus): void {
    if (this.state.connection === connection) return
    this.update((s) => ({ ...s, connection }))
  }

  /**
   * @internal 服务端广播的权威队列快照。
   * 结构不合法或 revision 不新的一律丢弃，绝不用旧快照覆盖新状态。
   */
  _handleQueueUpdated(payload: unknown): void {
    if (!isSessionQueueSnapshot(payload)) return
    const snapshot = payload
    this.update((state) => withQueue(state, snapshot))
  }

  /** @internal socket 重连后由 Hub 调用：重新加入房间并补数。 */
  _rejoinAfterReconnect(): Promise<void> {
    // 边界快照必须在收到 connect 时同步取得。队列实际开始前到达的 live turn
    // 也属于本次重连后的新变化，历史补数不能把它清掉。
    //
    // **不推进 timeline 纪元**：重连不是 timeline 被改写（分支没变，只是补一次数），推进了
    // 在途定位的结果就会被丢掉——用户点了没反应。补数本来就按它落地后的窗口取窗口。
    this.invalidateOlderPaging()
    this.update((state) => ({ ...state, nextBefore: null, loadingOlder: false }))
    const reconnectLiveRevision = this.liveRevision
    const reconnectModeRevision = this.modeRevision
    const commandRecoveryGeneration = this.beginCommandRecovery()
    return this.enqueueSubscription(async () => {
      this.joined = false
      this.joinPending = null
      try {
        this.subscriptionReplaySource = "reconnect_replay"
        try {
          await this.ensureJoined(reconnectLiveRevision)
        } finally {
          this.subscriptionReplaySource = null
          this.scheduleHistoricalCommandRestore(commandRecoveryGeneration)
        }
        // 回放状态和历史一起补：断线期间错过的 session:updated（别处退出了回放、
        // 改了倍速）不补的话，快照会一直停在旧值。
        await Promise.all([
          this.refreshAuthoritativeHistory({
            liveRevisionAtStart: reconnectLiveRevision,
            modeRevisionAtStart: reconnectModeRevision,
          }),
          this.syncSessionFromDetail({ fresh: true }),
        ])
      } catch {
        // 重连补数尽力而为；后续 Socket 重连仍会再次尝试
      }
    })
  }

  /** @internal 首次连接：加载历史 + 加入房间。 */
  _bootstrap(): Promise<void> {
    const commandRecoveryGeneration = this.beginCommandRecovery()
    return this.enqueueSubscription(async () => {
      // 运行时类型要在进房间之前知道：订阅时服务端会重发当前运行的缓冲（含终态），原生会话的收尾
      // 规则不同（见 _handleChatEnd），先按错误的规则处理会用历史快照盖掉 provider 条目。
      // 与历史并行取；进房间后的对账复用同一次请求（fresh: false）。
      const statusRevisionAtDetail = this.statusRevision
      // 详情偶发失败时再取一次（仍失败才按未知类型继续）：不知道是不是原生会话就进房间，订阅回放里的
      // 终态可能按错误的规则收尾。
      const fetchDetail = () => this.runtime.fetchSessionInfo(this.sessionId, { fresh: false })
      const [, detail] = await Promise.all([
        this.replaceFromHistory({ suppressErrors: false }),
        Promise.resolve()
          .then(fetchDetail)
          .catch(() => fetchDetail())
          .catch(() => null),
      ])
      if (this.disposed) return
      if (detail) this.runtimeType = detail.runtime_type ?? null
      this.subscriptionReplaySource = "bootstrap_replay"
      try {
        await this.ensureJoined()
      } finally {
        this.subscriptionReplaySource = null
      }
      this.scheduleHistoricalCommandRestore(commandRecoveryGeneration)
      // 回放状态必须在进房间之后读：进房间之前别的标签页改了倍速或退出了回放，那条 session:updated
      // 我们还没订阅、收不到，快照会一直停在旧值。只有回放会话会变（普通会话不会变成回放会话），
      // 所以回放会话（或进房间前没取到详情）进房间后再取一次最新详情；其余直接用进房间前那份。
      // 拉一次而不是等推送，是为了让 connect() 返回时第一帧就知道自己在不在回放。
      await Promise.all([
        detail && !detail.replay_state
          ? Promise.resolve(this.applySessionDetail(detail, statusRevisionAtDetail))
          : this.syncSessionFromDetail({ fresh: true }),
        this.refreshQueue(),
      ])
    })
  }

  /** 订阅生命周期串行执行；一次失败只由自己的调用方观察，不截断后续重连。 */
  private enqueueSubscription(operation: () => Promise<void>): Promise<void> {
    const run = this.subscriptionQueue.then(operation)
    this.subscriptionQueue = run.catch(() => undefined)
    return run
  }

  /** 改回放是 owner 专属（服务端 PATCH 走 _get_owned_session）。 */
  private get canControlReplay(): boolean {
    return this.state.viewerRole !== "viewer"
  }

  /** 拉一次会话详情，填会话状态、回放状态、只读身份和运行时类型；失败不挡启动。 */
  private async syncSessionFromDetail(options: { fresh: boolean }): Promise<void> {
    const statusRevisionAtRequest = this.statusRevision
    try {
      const info = await this.runtime.fetchSessionInfo(this.sessionId, options)
      this.applySessionDetail(info, statusRevisionAtRequest)
    } catch {
      // 会话详情拿不到不影响对话本身，回放控件不显示即可。
    }
  }

  /** 安装一份会话详情；`statusRevisionAtRequest` 是发出请求时的状态修订号。 */
  private applySessionDetail(info: SessionDetailSnapshot, statusRevisionAtRequest: number): void {
    if (this.disposed) return
    this.runtimeType = info.runtime_type ?? null
    const replay = toReplaySnapshot(info.replay_state)
    const viewerRole = info.viewer_role ?? null
    this.update((s) => ({
      ...s,
      replay,
      viewerRole,
      // 请求期间 status 变过（哪怕又变回原值）就说明实时事件比这份详情更新，不覆盖。
      // child_pause 已让提问进入等待态，而稍旧的详情仍可能写着 running。
      status: this.statusRevision === statusRevisionAtRequest &&
        !(s.status === "waiting_for_input" && info.status === "running" &&
          s.turns.some((turn) => turn.tool_calls.some((call) => call.status === "awaiting_answer")))
        ? (info.status ?? s.status)
        : s.status,
    }))
  }

  /** 调整回放倍速；不是回放会话、或只读身份时什么都不做。 */
  async setReplaySpeed(speed: ReplaySpeed): Promise<void> {
    if (!this.state.replay?.isReplay || !this.canControlReplay) return
    await this.applyReplayControl({ speed })
  }

  /** 退出回放，之后的对话交给真实模型运行；不是回放会话、或只读身份时什么都不做。 */
  async exitReplay(): Promise<void> {
    if (!this.state.replay?.isReplay || !this.canControlReplay) return
    await this.applyReplayControl({ status: "autonomous" })
  }

  /** 把一次回放控制请求排进队列；前一个完成后才发出，响应直接安装。 */
  private applyReplayControl(
    payload: { speed?: ReplaySpeed; status?: "autonomous" },
  ): Promise<void> {
    const run = this.replayQueue.then(async () => {
      const result = await this.runtime.updateReplay(this.sessionId, payload)
      this.update((s) => ({ ...s, replay: toReplaySnapshot(result) }))
    })
    // 队列本身不能被一次失败打断，否则后续控制永远排不上。
    this.replayQueue = run.catch(() => undefined)
    return run
  }

  /** @internal */
  _handleTurnStart(turn: TurnProjection): void {
    this.markRunningIfIdle()
    this.applyTurn(turn)
  }

  /** @internal */
  _handleTurnPatch(patch: PatchEnvelope): void {
    this.markRunningIfIdle()
    if (patch.data.workspace_changed) {
      const { paths, workspace_path: workspacePath } = patch.data.workspace_changed
      this.emitter.emit("workspaceChanged", {
        ...(paths?.length ? { paths } : {}),
        ...(workspacePath ? { workspacePath } : {}),
      })
    }
    const current = this.pendingTurnPatches.get(patch.turn_id)
    if (!current || patch.sequence >= current.sequence) {
      this.pendingTurnPatches.set(patch.turn_id, patch)
    }
    this.schedulePatchFlush()
  }

  /** @internal */
  _handleTurnEnd(turn: TurnProjection): void {
    this.applyTurn(turn)
  }

  private runEpochReload(): void {
    if (this.disposed || this.epochReloadRunning || this.epochReloadDone >= this.epochReloadRequested) return
    const target = this.epochReloadRequested
    this.epochReloadRunning = true
    // A subscription retract already belongs to the active log stream. Do not
    // resubscribe while reconciling it: a new subscription emits another retract.
    void this.reloadHistoryWindow()
      .then((replaced) => { if (replaced) this.epochReloadDone = Math.max(this.epochReloadDone, target) })
      .catch(() => undefined)
      .finally(() => {
        this.epochReloadRunning = false
        // A newer request still needs an attempt even if this one failed.
        // Never retry the same failed target without another delivery.
        if (this.epochReloadRequested > target) this.runEpochReload()
      })
  }

  /** @internal 历史回放通道（event_format: raw）。 */
  _handleTurnEvents(incoming: RawEvent[], replayed = false): void {
    const delivery = this.logCursor.consume(incoming)
    let events = delivery.events
    if (delivery.reload) {
      this.activeReplayPlaybackId = null
      // Drop the transient builder and let REST replace its uncommitted output.
      // Capture the reload boundary before processing newer live events.
      this.projectionBuilder.reset()
      this.pendingTurnPatches.clear()
      this.epochReloadRequested += 1
    }
    // The cursor has already accepted the new epoch, so a failed reload is
    // retried on the next delivery instead of being lost.
    this.runEpochReload()
    for (const event of events) {
      const playbackId = typeof event.payload.playback_id === "string" ? event.payload.playback_id : null
      if (event.type === "chat:start") this.activeReplayPlaybackId = null
      if (event.type === "replay:start" && playbackId) {
        this.activeReplayPlaybackId = playbackId
        this._handleChatStart()
      } else if (event.type === "replay:state") {
        const status = event.payload.status
        if (event.payload.reconciled === true && typeof status === "string") {
          if (status === "running") this._handleChatStart()
          else { this.activeReplayPlaybackId = null; this.finishStreaming(status) }
        }
        this._handleSessionUpdated(event.payload)
      } else if (event.type === "replay:end" && playbackId &&
                 (!this.activeReplayPlaybackId || this.activeReplayPlaybackId === playbackId)) {
        this.activeReplayPlaybackId = null
        const status = event.payload.status === "interrupted" ? "interrupted" :
          event.payload.status === "failed" ? "failed" : "completed"
        // Durable snapshots already replaced their overlays. Never synthesize
        // a raw chat:end that could finalize stale temporary builder state.
        this._handleChatEnd({ status })
      }
      if (event.type === "log:notification") {
        const notification = event.payload.event as RawEvent
        if (isCompactionFinished(notification.type)) {
          this.handleManualCompactionFinished(notification)
        } else if (notification.type === "artifact:created" || notification.type === "artifact:updated") {
          this._handleArtifact(notification.payload, notification.type === "artifact:created" ? "created" : "updated", replayed)
        } else if (notification.type === "workspace:changed") {
          const change = notification.payload.workspace_change as { to?: unknown } | undefined
          const paths = Array.isArray(notification.payload.paths)
            ? notification.payload.paths.filter((path): path is string => typeof path === "string")
            : []
          this.emitter.emit("workspaceChanged", {
            ...(paths.length ? { paths } : {}),
            ...(typeof change?.to === "string" && change.to ? { workspacePath: change.to } : {}),
          })
        } else if (notification.type === "task:updated" && Array.isArray(notification.payload.tasks)) {
          this._handleTaskUpdated(notification.payload.tasks)
        } else if (notification.type === "bg:tasks_completed" && Array.isArray(notification.payload.tasks)) {
          for (const task of notification.payload.tasks as BackgroundTaskEvent[]) {
            const completed = completedBackgroundTask(task)
            if (completed) this._handleBackgroundTask(completed)
          }
        } else {
          this.applyWorkflowEvents([notification])
        }
      }
      if (event.type === "turn:snapshot") {
        const turn = event.payload.turn as unknown as TurnProjection
        this.projectionBuilder.acceptDurableTurn(turn)
        this.pendingTurnPatches.delete(turn.turn_id)
        this.applyTurn(turn,
          replayed ? (this.subscriptionReplaySource ?? "bootstrap_replay") : "live")
      }
    }
    events = events.filter((event) => event.type !== "turn:snapshot" && event.type !== "log:notification" && !event.type.startsWith("replay:"))
    if (!events.length) return
    for (const event of events) this.handleManualCompactionFinished(event)
    // Commands are transport semantics, not display semantics. Consume the
    // canonical raw delivery before projection so standalone commands (no
    // tool_call_id/display owner) still reach the host page. If a visible
    // block is projected afterwards, the same delivery id deduplicates it.
    this.dispatchRawCommands(events)
    const terminalChatEndStatus = extractTerminalChatEndStatus(events)
    if (
      !terminalChatEndStatus &&
      hasChatRunEvent(events) &&
      this.state.status !== "waiting_for_input"
    ) {
      this.markRunningIfIdle()
    }
    if (this.state.turns.length) {
      this.projectionBuilder._seedTurns(this.state.turns)
    }
    const updates = this.projectionBuilder.processBatch(events)
    for (const update of updates) {
      if (update.kind === "upsert") {
        if (this.isNativeBootstrapTurn(update.turn)) continue
        this.applyTurn(
          update.turn,
          replayed ? (this.subscriptionReplaySource ?? "bootstrap_replay") : "live",
        )
      } else if (update.kind === "workspace_changed") {
        this.emitter.emit("workspaceChanged", {
          ...(update.paths ? { paths: update.paths } : {}),
          ...(update.workspacePath ? { workspacePath: update.workspacePath } : {}),
        })
      }
    }
    this.applyWorkflowEvents(events)
    if (events.some((event) => event.type === "loop:child_pause")) {
      this.noteLiveStatus()
      this.finishStreaming("paused")
    } else if (events.some((event) => event.type === "loop:ask_user_answer")) {
      this.markRunningIfIdle()
    }
    if (
      terminalChatEndStatus ||
      acceptedPostChatFollowupCompletesLatestRun(events, updates)
    ) {
      this.completeChat(terminalChatEndStatus ?? "completed")
    }
  }

  /** @internal */
  _handleChatStart(): void {
    this.noteLiveStatus()
    this.update((s) => ({
      ...s,
      status: "running",
      errorMessage: null,
      isStreaming: true,
    }))
  }

  /**
   * @internal 返回 false 表示这是一条过期的排队回滚（被取消的是更早的请求，当前运行不受影响），
   * Hub 据此不把它当成一次运行结束广播出去。
   */
  _handleChatEnd(payload: ChatEndPayload = {}): boolean {
    const status = payload.status ?? "completed"
    if (payload.queued === true) {
      // 排队中断：服务端取消了排队中的发送。撤回对应的乐观发言；在途的那次发送不在取消列表里时，
      // 这条是更早一次排队的回滚，不能把当前运行收尾。
      const cancelled = Array.isArray(payload.cancelled_client_request_ids)
        ? payload.cancelled_client_request_ids.filter((id): id is string => typeof id === "string")
        : []
      this.update((state) => withoutOptimisticUserTurns(state, cancelled.length > 0 ? cancelled : undefined))
      if (
        cancelled.length > 0 &&
        this.pendingChatRequestId !== null &&
        !cancelled.includes(this.pendingChatRequestId)
      ) {
        return false
      }
    }
    this.pendingChatRequestId = null
    this.noteLiveStatus()
    this.flushPatches()
    if (payload.queued === true) {
      // 排队的发送从未开跑，历史里没有新内容，不回拉。
      this.finishStreaming(status)
      this.recentChatEndAt = Date.now()
      this.emitter.emit("chatEnd", { status })
      return true
    }
    if (this.runtimeType === "native") {
      // 原生智能体直接流式下发 provider 条目，终态 chat:end 与 turn:events 分开到达。这里只在投影里
      // 收尾，不立刻用历史快照替换——历史快照里可能没有 provider 条目的细节。
      const updates = this.projectionBuilder.processBatch([
        {
          type: "chat:end",
          payload: {
            loop_name: "root",
            status,
            ...(payload.pause_tool_data ? { pause_tool_data: payload.pause_tool_data } : {}),
          },
        },
      ])
      for (const update of updates) {
        if (update.kind === "upsert") this.applyTurn(update.turn)
      }
      this.finishStreaming(status)
      this.recentChatEndAt = Date.now()
      this.emitter.emit("chatEnd", { status })
      return true
    }
    this.completeChat(status)
    return true
  }

  /** @internal */
  _handleSystemError(message: string, code?: string): void {
    this.pendingChatRequestId = null
    this.noteLiveStatus()
    this.flushPatches()
    const finalMessage = userFacingErrorText(message)
    this.update((s) =>
      addErrorMessage(
        markFailed({
          ...s,
          status: "failed",
          errorMessage: finalMessage,
          isStreaming: false,
        }),
        finalMessage,
      ),
    )
    this.recentChatEndAt = Date.now()
    this.applyDesiredStreamTokens()
    this.systemErrorGeneration += 1
    this.lastDeliveredSystemError = {
      message: finalMessage,
      ...(code ? { code } : {}),
      generation: this.systemErrorGeneration,
    }
    this.emitter.emit("error", {
      message: finalMessage,
      ...(code ? { code } : {}),
    })
  }

  /** @internal */
  _handleTaskUpdated(tasks: unknown[]): void {
    this.emitter.emit("taskListUpdated", { tasks })
  }

  /** @internal */
  _handleWorkspaceFilesChanged(filePath?: string, paths?: string[] | null): void {
    this.emitter.emit("workspaceChanged", paths?.length ? { filePath, paths } : { filePath })
  }

  /** @internal */
  _handleSessionUpdated(data: {
    workspace_path?: string
    chat_group_id?: string | null
    intent?: string
    status?: SessionStatus
    model?: string | null
    replay_state?: Record<string, unknown> | null
  }): void {
    if (data.status) {
      this.noteLiveStatus()
      this.update((s) => ({ ...s, status: data.status ?? s.status }))
    }
    if (data.replay_state !== undefined) {
      const replay = toReplaySnapshot(data.replay_state as ReplayState | null)
      this.update((s) => ({ ...s, replay }))
    }
    this.emitter.emit("sessionUpdated", {
      workspacePath: data.workspace_path,
      chatGroupId: data.chat_group_id,
      intent: data.intent,
      status: data.status,
      model: data.model,
      replayState: data.replay_state,
    })
  }

  /** @internal */
  _handleRewind(checkpointId: string): void {
    this.invalidateTimeline()
    this.invalidateOlderPaging()
    this.update((s) => ({
      ...s,
      mode: null,
      errorMessage: null,
      nextBefore: null,
      loadingOlder: false,
      timelineRevision: s.timelineRevision + 1,
    }))
    void this.replaceFromHistory()
    this.emitter.emit("rewind", { checkpointId })
  }

  /** @internal */
  _handleReplayMismatch(data: { actual_message?: string; expected_message?: string }): void {
    const message = this.pendingReplayMessage ?? data.actual_message ?? ""
    const mode = this.pendingReplayMode
    const requestId = this.pendingReplayRequestId ?? createClientRequestId()
    const contextAttachments = this.pendingReplayAttachments
    const refs = this.pendingReplayRefs
    const topicAssetRefs = this.pendingReplayTopicAssetRefs
    this.pendingReplayMessage = null
    this.pendingReplayMode = undefined
    this.pendingReplayRequestId = undefined
    this.pendingReplayAttachments = undefined
    this.pendingReplayRefs = undefined
    this.pendingReplayTopicAssetRefs = undefined
    const respond = (decision: "keep_replay" | "continue_replay") => {
      void this.runtime
        .emitWithAck(
          "chat:send",
          {
            session_id: this.sessionId,
            message,
            mode,
            replay_decision: decision,
            client_request_id: requestId,
            refs,
            topic_asset_refs: topicAssetRefs,
            context_attachments: contextAttachments,
          },
          30_000,
        )
        .then((response) => {
          if (response?.status === "accepted") return
          this.update((state) =>
            addErrorMessage(
              { ...state, isStreaming: false },
              typeof response?.message === "string"
                ? response.message
                : "消息未被服务端接受",
            ),
          )
        })
        .catch((error) => {
          this.update((state) =>
            addErrorMessage(
              { ...state, isStreaming: false },
              error instanceof Error && error.message ? error.message : "消息发送失败，请重试",
            ),
          )
        })
    }
    const handled = this.emitter.emitFirst("replayMismatch", {
      actualMessage: data.actual_message,
      expectedMessage: data.expected_message,
      respond,
    })
    if (!handled) {
      respond("continue_replay")
    }
  }

  /** @internal */
  _handleSystemNotification(loopId: string, notification: Record<string, unknown>): void {
    const notificationType =
      typeof notification.notification_type === "string"
        ? notification.notification_type
        : "system_notification"
    const title = typeof notification.title === "string" ? notification.title : notificationType
    const detail =
      typeof notification.detail === "string"
        ? notification.detail
        : notification.detail == null
          ? undefined
          : JSON.stringify(notification.detail)
    const status =
      notification.status === "running" || notification.status === "done" || notification.status === "error"
        ? notification.status
        : "info"
    this.emitter.emit("notification", {
      type: notificationType,
      title,
      detail,
      status,
      loopId,
      metadata: isRecord(notification.metadata) ? notification.metadata : undefined,
    })
    if (notificationType === "bg:started" && isRecord(notification.metadata)) {
      const taskId =
        typeof notification.metadata.task_id === "string" ? notification.metadata.task_id : ""
      if (taskId) {
        this.emitter.emit("backgroundTask", {
          id: taskId,
          command:
            typeof notification.metadata.command === "string" ? notification.metadata.command : "",
          description:
            typeof notification.metadata.description === "string"
              ? notification.metadata.description
              : undefined,
          status: "running",
          elapsedSeconds: 0,
        })
      }
    }
  }

  /** @internal */
  _handleBackgroundTask(task: AgentSessionEvents["backgroundTask"]): void {
    this.emitter.emit("backgroundTask", task)
  }

  /** @internal */
  _handleArtifact(data: Record<string, unknown>, kind: "created" | "updated", replayed = false): void {
    const filePath = typeof data.file_path === "string" ? data.file_path : ""
    if (!filePath) return
    this._handleWorkspaceFilesChanged(filePath)
    // Subscription catch-up refreshes files without reopening old previews.
    if (replayed) return
    this.emitter.emit("artifact", {
      filePath,
      contentType: typeof data.content_type === "string" ? data.content_type : "",
      title: typeof data.title === "string" ? data.title : filePath,
      content: typeof data.content === "string" ? data.content : "",
      oldString: typeof data.old_string === "string" ? data.old_string : undefined,
      newString: typeof data.new_string === "string" ? data.new_string : undefined,
      kind,
    })
  }

  /** @internal 加入房间的应答里带 is_running，据此校准流式状态。 */
  _applyRunningState(isRunning: boolean, liveRevisionAtJoin = this.liveRevision): void {
    // 回放事件先于订阅应答到达；应答里的 is_running 可能早于 child_pause 收尾。
    const hasPendingQuestion = this.state.turns.some((turn) =>
      turn.tool_calls.some((call) => call.status === "awaiting_answer"),
    )
    if (isRunning && !hasPendingQuestion) {
      this.noteLiveStatus()
      this.update((s) => ({ ...s, status: "running", isStreaming: true }))
    } else if (this.state.isStreaming) {
      this.update((s) => ({ ...s, isStreaming: false }))
      // 这也是一次权威刷新（"我看它还在跑，其实已经结束了"）：同样要按用户的窗口意图取窗口，
      // 否则它排在重连补数前面先把窗口换成最新一页，把用户正在看的那段挤出去。
      void this.refreshAuthoritativeHistory({ liveRevisionAtStart: liveRevisionAtJoin })
    }
  }

  // ---------------------------------------------------------------- 内部实现

  private markRunningIfIdle(): void {
    if (!this.state.isStreaming) {
      this.noteLiveStatus()
      this.update((s) => ({ ...s, status: "running", isStreaming: true }))
    }
  }

  private finishStreaming(status: string): void {
    const sessionStatus = sessionStatusFromChatEnd(status)
    this.update((s) => {
      let next: SessionState = { ...s, status: sessionStatus, isStreaming: false }
      if (status === "interrupted") next = markInterrupted(next)
      else if (status === "failed") next = markFailed(next)
      return next
    })
    this.applyDesiredStreamTokens()
  }

  /**
   * 原生智能体常在用户发言之前就宣告一个空的 assistant 回合（投影的起点），它的真实内容会随第一条
   * 输出再发一次。消息列表在启动期间本来就显示一个「正在生成」占位，两者并存会出现两个占位，
   * 所以只丢掉原生会话里这种空的流式回合。
   */
  private isNativeBootstrapTurn(turn: TurnProjection): boolean {
    return (
      this.runtimeType === "native" &&
      turn.role === "assistant" &&
      turn.status === "streaming" &&
      turn.blocks.length === 0 &&
      turn.tool_calls.length === 0
    )
  }

  /** 实时 workflow:* 事件叠加到对应工具调用的时间线上（见 workflow.ts 的来源规则）。 */
  private applyWorkflowEvents(events: RawEvent[]): void {
    for (const event of events) {
      if (!isWorkflowEvent(event.type)) continue
      const payload = (event.payload ?? {}) as Record<string, unknown>
      const runId = typeof payload.workflow_run_id === "string" ? payload.workflow_run_id.trim() : ""
      if (!runId) continue
      if (event.type === "workflow:run:start" && typeof payload.tool_call_id === "string") {
        this.workflowRunToolCalls.set(runId, payload.tool_call_id)
      }
      const toolCallId = this.workflowRunToolCalls.get(runId)
      if (!toolCallId) continue
      this.update((state) => withWorkflowEvent(state, toolCallId, event.type, payload))
    }
  }

  /**
   * @internal 宿主改了 token 订阅偏好（精简模式）。空闲时立即重订阅；运行中等这一轮结束再换，
   * 避免在输出中途丢掉 token 流。
   */
  _setStreamTokens(enabled: boolean): void {
    this.desiredStreamTokens = enabled
    if (!this.state.isStreaming) this.applyDesiredStreamTokens()
  }

  private applyDesiredStreamTokens(): void {
    if (this.disposed || !this.joined) return
    if (this.desiredStreamTokens === null || this.desiredStreamTokens === this.joinedStreamTokens) return
    void this.enqueueSubscription(async () => {
      if (this.disposed || this.desiredStreamTokens === this.joinedStreamTokens) return
      this.joined = false
      this.joinPending = null
      await this.ensureJoined()
    }).catch(() => undefined)
  }

  private completeChat(status: string): void {
    this.finishStreaming(status)
    this.recentChatEndAt = Date.now()
    // 运行结束的对账不能把用户刚定位到的那段历史挤出去（见 refreshAuthoritativeHistory）。
    // 原生会话不对账：历史快照里可能没有 provider 条目的细节（见 _handleChatEnd）。
    if (this.runtimeType !== "native") void this.refreshAuthoritativeHistory()
    this.emitter.emit("chatEnd", { status })
  }

  private markTurnFresh(turnId: string): void {
    this.liveRevision += 1
    this.liveRevisions.set(turnId, this.liveRevision)
  }

  private markOptimisticTurnPending(turnId: string): void {
    this.pendingOptimisticTurnIds.add(turnId)
    this.markTurnFresh(turnId)
  }

  private pruneOptimisticLiveRevisions(): void {
    const retained = new Set(
      this.state.turns
        .map((turn) => turn.turn_id)
        .filter((turnId) => turnId.startsWith("local-user-")),
    )
    for (const turnId of this.liveRevisions.keys()) {
      if (turnId.startsWith("local-user-") && !retained.has(turnId)) {
        this.pendingOptimisticTurnIds.delete(turnId)
        this.liveRevisions.delete(turnId)
      }
    }
  }

  private applyTurn(
    turn: TurnProjection,
    source: AgentSessionEvents["toolResult"]["source"] = "live",
  ): void {
    this.flushPatches()
    this.markTurnFresh(turn.turn_id)
    if (extractModeFromBlocks(turn.blocks)) this.modeRevision += 1
    const previous = this.state
    this.update((s) => upsertTurn(s, turn))
    this.pruneOptimisticLiveRevisions()
    this.emitTurnDerivedEvents(previous, turn, source)
  }

  private schedulePatchFlush(): void {
    if (this.patchFlushHandle != null) return
    const flush = () => {
      this.patchFlushHandle = null
      this.patchFlushCancel = null
      this.flushPatches()
    }
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      const handle = window.requestAnimationFrame(flush)
      this.patchFlushHandle = handle
      this.patchFlushCancel = () => window.cancelAnimationFrame(handle)
      return
    }
    const handle = globalThis.setTimeout(flush, 33)
    this.patchFlushHandle = handle
    this.patchFlushCancel = () => globalThis.clearTimeout(handle)
  }

  private cancelPatchFlush(): void {
    this.patchFlushCancel?.()
    this.patchFlushHandle = null
    this.patchFlushCancel = null
    this.pendingTurnPatches.clear()
  }

  private flushPatches(): void {
    if (this.pendingTurnPatches.size === 0) return
    const patches = [...this.pendingTurnPatches.values()].sort(
      (left, right) => left.sequence - right.sequence,
    )
    this.pendingTurnPatches.clear()
    for (const patch of patches) {
      const previous = this.state
      const next = applyTurnPatch(previous, patch)
      if (next === previous) continue
      this.liveRevision += 1
      this.liveRevisions.set(patch.turn_id, this.liveRevision)
      const turn = patch.data.turn
      if (turn && extractModeFromBlocks(turn.blocks)) this.modeRevision += 1
      this.setState(next)
      this.pruneOptimisticLiveRevisions()
      if (turn) this.emitTurnDerivedEvents(previous, turn)
    }
    if (this.patchFlushCancel) {
      this.patchFlushCancel()
      this.patchFlushHandle = null
      this.patchFlushCancel = null
    }
  }

  /** turn 数据落地后统一派生语义事件（指令 / 工具调用 / 消息 / 模式 / 预览 / OOM）。 */
  private emitTurnDerivedEvents(
    previous: SessionState,
    turn: TurnProjection,
    source: AgentSessionEvents["toolResult"]["source"] = "live",
  ): void {
    this.emitter.emit("turnUpdated", { turn, source })
    const mode = extractModeFromBlocks(turn.blocks)
    if (mode && previous.mode !== mode) {
      this.emitter.emit("modeChange", { mode })
    }

    for (const block of turn.blocks) {
      if (block.type === "tool_result" && isOomResult(block.content)) {
        this.notifySandboxOom(block.tool_call_id ?? turn.id)
      }
      if (block.type === "tool_bridge" && isToolBridgeContent(block.content)) {
        this.dispatchCommand(turn, block)
        continue
      }
      if (block.type === "tool_ui" && block.tool_call_id && isToolUiCard(block.content)) {
        const ui = block.content
        if (ui.target !== "preview") continue
        const resolved = resolveToolUiCardContent(ui)
        if (!resolved) continue
        const key = buildToolUiCardKey(block.tool_call_id, resolved.type, resolved.content, ui.sourcePath)
        const fingerprint = JSON.stringify([
          resolved.content, ui.mcpApp?.sourceId,
          resolved.type === "resource-file" ? block.tool_call_id : undefined,
        ])
        if (this.deliveredToolPreviews.get(key) === fingerprint) continue
        this.deliveredToolPreviews.set(key, fingerprint)
        this.emitter.emit("toolPreview", {
          toolCallId: block.tool_call_id,
          type: resolved.type,
          content: resolved.content,
          title: ui.title ?? "工具预览",
          ...(ui.sourcePath ? { sourcePath: ui.sourcePath } : {}),
          ...(ui.mcpApp ? { mcpApp: ui.mcpApp } : {}),
        })
      }
      if (block.type === "system_notification" && isRecord(block.content)) {
        this._handleSystemNotification(turn.loop_id, block.content)
      }
    }

    for (const toolCall of turn.tool_calls) {
      const info: ToolCallInfo = {
        id: toolCall.id,
        name: toolCall.tool_name,
        display_name: toolCall.display_name,
        arguments: toolCall.arguments,
        result: toolCall.result ?? undefined,
        ...(toolCall.evidence ? { evidence: toolCall.evidence } : {}),
        status:
          toolCall.status === "pending" ||
          toolCall.status === "awaiting_answer" ||
          toolCall.status === "done" ||
          toolCall.status === "error" ||
          toolCall.status === "cancelled"
            ? toolCall.status
            : ("pending" as const),
      }
      if (!this.seenToolCallIds.has(toolCall.id)) {
        this.seenToolCallIds.add(toolCall.id)
        this.emitter.emit("toolCall", { toolCall: info, turn })
      }
      const finished =
        toolCall.status === "done" || toolCall.status === "error" || toolCall.status === "cancelled"
      if (finished && !this.finishedToolCallIds.has(toolCall.id)) {
        this.finishedToolCallIds.add(toolCall.id)
        this.emitter.emit("toolResult", { toolCall: info, turn, source })
        if (isOomResult(toolCall.result)) {
          this.notifySandboxOom(toolCall.id)
        }
      }
    }

    if (turn.status !== "streaming" && !this.emittedMessageTurnIds.has(turn.turn_id)) {
      const message = this.state.messages.find((m) => m.entry_id === turn.turn_id)
      if (message) {
        this.emittedMessageTurnIds.add(turn.turn_id)
        this.emitter.emit("message", { message, turn })
      }
    }
  }

  private dispatchCommand(
    turn: TurnProjection,
    block: ContentBlock,
  ): void {
    if (!isToolBridgeContent(block.content)) return
    const { action, payload } = block.content
    const deliveryKey = block.delivery_id
      ? commandDeliveryKey(block.delivery_id)
      : `legacy-tool-command:${turn.turn_id}:${block.tool_call_id ?? ""}:${action}:${JSON.stringify(payload)}`
    this.deliverCommand(deliveryKey, action, payload, block.tool_call_id ?? undefined)
  }

  private dispatchRawCommands(events: RawEvent[]): void {
    for (const event of events) {
      if (event.type !== "loop:tool_bridge") continue
      const deliveryId = String(event.payload.delivery_id ?? "")
      const bridge = event.payload.bridge
      if (!deliveryId || !isToolBridgeContent(bridge)) continue
      this.deliverCommand(
        commandDeliveryKey(deliveryId),
        bridge.action,
        bridge.payload,
        String(event.payload.tool_call_id ?? "") || undefined,
      )
    }
  }

  private deliverCommand(
    deliveryKey: string,
    action: string,
    payload: unknown,
    toolCallId: string | undefined,
  ): void {
    if (this.bufferedCommandDeliveries) {
      this.bufferedCommandDeliveries.push({ deliveryKey, action, payload, toolCallId })
      return
    }
    this.deliverCommandNow({ deliveryKey, action, payload, toolCallId })
  }

  private deliverCommandNow(command: PendingCommandDelivery): void {
    const { deliveryKey, action, payload, toolCallId } = command
    if (this.deliveredCommandKeys.has(deliveryKey)) return
    this.deliveredCommandKeys.add(deliveryKey)
    const meta = { toolCallId }
    this.emitter.emit("command", { action, payload, toolCallId })
    this.commands.dispatch(action, payload, meta)
  }

  private notifySandboxOom(key: string): void {
    if (this.oomNotifiedKeys.has(key)) return
    this.oomNotifiedKeys.add(key)
    this.update((s) => addErrorMessage(s, OOM_MESSAGE))
    this.emitter.emit("sandboxOom", { toolCallId: key })
  }

  /**
   * 权威刷新（运行结束 / 重连补数）：**按当前窗口第一条发言取窗口**，不再另记"用户想看哪段"。
   *
   * 窗口本身就是"用户在看哪段"：首屏就是最新一页，向上翻页 / 定位之后首条就是用户滚到的位置。
   * 直接拿 `from_entry_id = 当前窗口第一条 turn_id` 去取，运行结束、重连补数、翻页之后的对账
   * 是同一条规则，不需要意图、锚点、已落地锚点这些状态；窗口首条已经不在分支上（404 / 409）时
   * 回落到最新一页。
   */
  private refreshAuthoritativeHistory(options: {
    liveRevisionAtStart?: number
    modeRevisionAtStart?: number
  } = {}): Promise<boolean> {
    let entryGone = false
    const locateTokenAtStart = this.locateToken
    return this.replaceFromHistory({
      ...options,
      // 锚点在**这次操作真正开始**时采样：排队期间用户可能刚定位过，那时窗口首条才是他要的。
      fromEntryId: () => {
        const anchor = this.state.turns[0]?.turn_id
        return anchor?.startsWith("local-user-") ? undefined : anchor
      },
      onError: (error) => {
        entryGone = isEntryGoneError(error)
      },
    }).then((located) => {
      if (located || !entryGone) return located
      // 期间用户又点了别的（流水号变了）：这次回落不再插队——队列里已经有新的定位，
      // 它提交之后我再拿最新一页盖上去，用户那次点击就白点了。
      if (this.locateToken !== locateTokenAtStart) return false
      // 窗口首条已经不在当前分支上了（rewind / checkout 换了分支）：回落到最新一页。
      return this.replaceFromHistory(options)
    })
  }

  private replaceFromHistory(options: {
    suppressErrors?: boolean
    liveRevisionAtStart?: number
    modeRevisionAtStart?: number
    /** 按这条发言定位：服务端返回"从它到最新"的窗口，而不是最新一页。传函数则在实际取数时求值。 */
    fromEntryId?: string | (() => string | undefined)
    /** 这次替换是否已被取代（用户改选了别的发言）；返回 true 时整条丢弃。 */
    isStale?: () => boolean
    /** 中止在途请求（用户改选下一条时用）；中止后同样整条丢弃。 */
    signal?: AbortSignal
    /** 取数失败时上报原始错误（调用方要区分"目标没了"和"这次没取到"）。 */
    onError?: (error: unknown) => void
  } = {}): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    const operationEpoch = this.timelineEpoch
    const liveRevisionAtStart = options.liveRevisionAtStart ?? this.liveRevision
    const modeRevisionAtStart = options.modeRevisionAtStart ?? this.modeRevision
    // Invalidate immediately so the current window cannot accept a late
    // older page while this replacement waits in the queue, and release its
    // dedupe ownership before a repaired cursor can become visible.
    this.invalidateOlderPaging()
    this.replaceInFlight += 1
    const operation = async (): Promise<boolean> => {
      let previousNextBefore: string | null = null
      // 这次替换被作废（会话已释放 / timeline 被重写 / 被更新的定位取代）时，游标在下面
      // 已经被清成 null：还回去，否则窗口还在、向上翻页却没了锚点。
      const restoreCursor = () => {
        if (this.disposed || previousNextBefore === null) return
        this.update((state) => ({
          ...state,
          nextBefore: previousNextBefore,
          loadingOlder: false,
        }))
      }
      try {
        if (this.disposed || operationEpoch !== this.timelineEpoch) return false
        if (options.isStale?.()) return false
        // A previous queued replace may have committed after this replace was
        // requested. Re-establish the boundary when this operation actually
        // starts so its window cannot leak an older request into this one.
        this.invalidateOlderPaging()
        previousNextBefore = this.state.nextBefore
        this.update((state) => ({ ...state, nextBefore: null, loadingOlder: false }))
        const signal = options.signal
        const fromEntryId =
          typeof options.fromEntryId === "function" ? options.fromEntryId() : options.fromEntryId
        const page = await this.runtime.fetchTurnsPage(
          this.sessionId,
          fromEntryId ? { fromEntryId } : undefined,
          signal ? { signal } : undefined,
        )
        // 定位期间 timeline 被重写（rewind / checkout）时这份窗口已经属于旧分支：
        // 丢掉它，当前列表保持原样。用户在途中改选了别的发言同理。
        if (this.disposed || operationEpoch !== this.timelineEpoch) {
          restoreCursor()
          return false
        }
        if (options.isStale?.()) {
          restoreCursor()
          return false
        }
        if (!this.joined) this.seedToolCallDeliveryBaseline(page.turns)
        this.update((state) => {
          const next = withTurns(
            state,
            replaceWindow(state.turns, page.turns, liveRevisionAtStart, {
              current: this.liveRevision,
              byTurnId: this.liveRevisions,
            }),
          )
          return {
            ...next,
            mode:
              this.modeRevision === modeRevisionAtStart
                ? page.currentMode
                : state.mode,
            nextBefore: page.nextBefore,
            loadingOlder: false,
          }
        })
        this.pruneOptimisticLiveRevisions()
        this.projectionBuilder._seedTurns(this.state.turns)
        this.update((state) => ({ ...state, historyRevision: state.historyRevision + 1 }))
        return true
      } catch (error) {
        options.onError?.(error)
        if (!this.disposed && operationEpoch === this.timelineEpoch) {
          this.update((state) => ({
            ...state,
            nextBefore: previousNextBefore,
            loadingOlder: false,
          }))
        }
        if (options.suppressErrors === false) throw error
        // Keep the visible snapshot. Reconnect, terminal repair, or explicit
        // reload will enqueue another authoritative replace.
        return false
      } finally {
        this.replaceInFlight -= 1
      }
    }
    const run = this.replaceQueue.then(operation)
    this.replaceQueue = run.catch(() => undefined)
    return run
  }

  private invalidateOlderPaging(): void {
    this.pagingGeneration += 1
    this.olderPending = null
  }

  private beginCommandRecovery(): number {
    this.commandRecoveryGeneration += 1
    this.commandRestoreRetryAttempt = 0
    this.bufferedCommandDeliveries ??= []
    if (this.commandRestoreRetryHandle !== null) {
      globalThis.clearTimeout(this.commandRestoreRetryHandle)
      this.commandRestoreRetryHandle = null
    }
    return this.commandRecoveryGeneration
  }

  private scheduleHistoricalCommandRestore(generation: number): void {
    const restore = async () => {
      if (this.disposed || generation !== this.commandRecoveryGeneration) return
      try {
        const commands = await this.runtime.fetchCommands(this.sessionId)
        if (this.disposed) return
        for (const command of commands) {
          if (this.disposed) return
          this.deliverCommandNow({
            deliveryKey: commandDeliveryKey(command.deliveryId),
            action: command.action,
            payload: command.payload,
            toolCallId: command.toolCallId,
          })
        }
        // A newer reconnect has already installed another observation
        // boundary. Its snapshot must decide when the shared live suffix is
        // safe to release; an older response may only seed dedupe state.
        if (generation !== this.commandRecoveryGeneration) return
        this.commandRestoreRetryAttempt = 0
        this.flushBufferedCommands(generation)
      } catch {
        // Keep the barrier closed: releasing its live suffix would make a
        // later authoritative prefix arrive out of order. Retry this
        // generation in the background so a healthy socket does not leave the
        // command lane frozen forever.
        if (
          !this.disposed &&
          generation === this.commandRecoveryGeneration &&
          this.commandRestoreRetryHandle === null
        ) {
          const retryDelay = Math.min(
            COMMAND_RESTORE_RETRY_BASE_MS * 2 ** this.commandRestoreRetryAttempt,
            COMMAND_RESTORE_RETRY_MAX_MS,
          )
          this.commandRestoreRetryAttempt += 1
          this.commandRestoreRetryHandle = globalThis.setTimeout(() => {
            this.commandRestoreRetryHandle = null
            if (!this.disposed && generation === this.commandRecoveryGeneration) {
              this.scheduleHistoricalCommandRestore(generation)
            }
          }, retryDelay)
        }
      }
    }
    const run = this.commandRestoreQueue.then(restore)
    this.commandRestoreQueue = run.catch(() => undefined)
  }

  private flushBufferedCommands(generation: number): void {
    const pending = [...(this.bufferedCommandDeliveries ?? [])]
    // Keep a barrier installed while invoking user handlers: they may
    // synchronously emit another command, reconnect, or dispose this session.
    this.bufferedCommandDeliveries = []
    let index = 0
    while (index < pending.length) {
      if (this.disposed) return
      if (generation !== this.commandRecoveryGeneration) {
        const currentGenerationBuffer = this.bufferedCommandDeliveries ?? []
        this.bufferedCommandDeliveries = [
          ...pending.slice(index),
          ...currentGenerationBuffer,
        ]
        return
      }
      this.deliverCommandNow(pending[index]!)
      index += 1
      const reentrantBuffer = this.bufferedCommandDeliveries
      if (index === pending.length && reentrantBuffer && reentrantBuffer.length > 0) {
        pending.push(...reentrantBuffer)
        this.bufferedCommandDeliveries = []
      }
    }
    if (!this.disposed && generation === this.commandRecoveryGeneration) {
      this.bufferedCommandDeliveries = null
    }
  }

  /** 首次订阅前的 REST 历史建立语义事件基线，随后同一工具的订阅回放不再投递。 */
  private seedToolCallDeliveryBaseline(turns: TurnProjection[]): void {
    for (const turn of turns) {
      for (const toolCall of turn.tool_calls) {
        this.seenToolCallIds.add(toolCall.id)
        if (
          toolCall.status === "done" ||
          toolCall.status === "error" ||
          toolCall.status === "cancelled"
        ) {
          this.finishedToolCallIds.add(toolCall.id)
        }
      }
    }
  }

  private ensureJoined(liveRevisionBoundary = this.liveRevision): Promise<void> {
    if (this.joined) return Promise.resolve()
    if (this.joinPending) return this.joinPending

    const streamTokens = this.desiredStreamTokens
    const join = this.runtime
      .emitWithAck(
        "session:subscribe",
        {
          session_id: this.sessionId,
          event_format: "raw",
          resume: true,
          ...this.logCursor.subscription(),
          ...(streamTokens === null ? {} : { internal_stream_tokens: streamTokens }),
        },
        5_000,
      )
      .then((response) => {
        if (response && response.ok === false) {
          throw new AgentSessionError(
            typeof response.message === "string" && response.message
              ? response.message
              : "Session subscription failed",
            typeof response.code === "string" ? response.code : undefined,
          )
        }
        this.joined = true
        this.joinedStreamTokens = streamTokens
        this._applyRunningState(Boolean(response?.is_running), liveRevisionBoundary)
      })
      .finally(() => {
        this.joinPending = null
      })

    this.joinPending = join
    return join
  }

  private async ensureIdleBeforeSend(): Promise<void> {
    // 客户端已知有运行在跑时不能走这段"修好上一轮收尾"的停止逻辑：它发的 chat:stop
    // 会取消正在跑的那一轮并暂停消息队列。运行中提交交给服务端判定排队即可。
    if (this.state.isStreaming) return
    if (Date.now() - this.recentChatEndAt > 3000) return
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const response = await this.stop()
      const status = String(response.status ?? "")
      if (status !== "stopping") return
      await new Promise((resolve) => globalThis.setTimeout(resolve, 150))
    }
  }
}
