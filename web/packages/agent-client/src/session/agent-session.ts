import type { ContextAttachment, ContextSource } from "../schemas/context-attachments"
import { completedBackgroundTask, type BackgroundTaskEvent } from "./background"
import { LogCursor } from "./log-cursor"
import type { TopicAssetRef } from "../schemas/topic-assets"
import {
  ClientProjectionBuilder,
  hasChatRunEvent,
  type RawEvent,
} from "../shared/projection"
import type { ChatMessage, MessageContent, ToolBridgeContent, ToolCallInfo } from "../schemas/message"
import { type ApprovePlanInput, type PlanDocument, readPlanDocument } from "../schemas/plan"
import type { ContentBlock, RunTiming, TurnProjection } from "../schemas/projection"
import type { ReplaySettings, ReplaySpeed, ReplayState, ReplayToolAction, SessionStatus } from "../schemas/session"
import { CommandRegistry, type CommandHandler } from "../commands/registry"
import { Emitter, type AgentSessionEvents } from "./events"
import type {
  AppCliAttachment,
  AppCliDefinition,
  FileEntry,
  HistoricalCommand,
  SessionRunResult,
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
import {
  isSandboxOomToolBlock,
  isSandboxOomToolCall,
  OOM_MESSAGE,
  userFacingErrorText,
} from "../shared/oom"
import { isRecord } from "../shared/type-guards"
import {
  buildToolUiCardKey,
  isToolUiCard,
  resolveToolUiCardContent,
} from "../shared/tool-ui-card"
import {
  addErrorMessage,
  addUserMessage,
  withoutOptimisticUserTurns,
  createInitialSessionState,
  isReadOnlySession,
  withWorkflowEvent,
  extractModeFromBlocks,
  markFailed,
  markInterrupted,
  toReplaySnapshot,
  upsertTurn,
  upsertTurns,
  withQueue,
  withTurns,
  type ConnectionStatus,
  type SessionState,
} from "./state"
import { AgentSessionError, subscriptionError } from "./errors"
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
  fetchCommands(sessionId: string, signal: AbortSignal): Promise<HistoricalCommand[]>
  fetchRunResult?(sessionId: string, runId: string): Promise<SessionRunResult | null>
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
    payload: ReplaySettings & { speed?: ReplaySpeed; status?: "autonomous"; tool_action?: ReplayToolAction },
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
  active_plan?: PlanDocument | null
  active_branch_tip?: string
  history_busy?: boolean
  status?: SessionStatus
  replay_state?: ReplayState | null
  viewer_role?: "owner" | "viewer"
  parent_session_id?: string | null
  subagent_name?: string | null
  subagent_readonly?: boolean | null
}

/** 服务端 chat:end 载荷里 AgentSession 关心的字段。 */
export interface ChatEndPayload {
  chat_run_id?: string
  result?: unknown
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

export type InputKind = "user" | "external_event" | "system"


export function captureClientInputTime(now: Date = new Date()): { receivedAt: string; timeZone?: string } {
  const pad = (value: number) => String(Math.trunc(Math.abs(value))).padStart(2, "0")
  const offsetMinutes = -now.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? "+" : "-"
  const absMinutes = Math.abs(offsetMinutes)
  const receivedAt = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${sign}${pad(Math.floor(absMinutes / 60))}:${pad(absMinutes % 60)}`
  let timeZone: string | undefined
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof resolved === "string" && resolved.trim()) timeZone = resolved.trim()
  } catch {
    // Ignore environments without Intl timezone resolution.
  }
  return timeZone ? { receivedAt, timeZone } : { receivedAt }
}

export interface SendOptions {
  /** Persist this ID with the original business input before sending if process recovery is needed. */
  requestId?: string
  /** Stops local waiting only; never serialized or treated as a BA rejection. */
  signal?: AbortSignal
  /** Set to false for a durable producer that recovers execution independently of the live stream. */
  waitForSubscription?: boolean
  headless?: boolean
  outputSchema?: Record<string, unknown>

  contextSources?: ContextSource[]
  contextAttachments?: ContextAttachment[]
  /** planning / executing 模式。 */
  mode?: string
  /** Explicit mode change for this input. */
  modeOverride?: "planning" | "executing"
  /** Approve the selected draft on the expected branch. */
  approvePlan?: ApprovePlanInput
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
   * 默认发送引导消息；显式为 true 时等待当前运行结束（等待回答时发送仍作答）。
   */
  queueWhenRunning?: boolean
  /** Higher values run first; equal priorities retain queue order. */
  queuePriority?: number
  /** End an existing native-question wait when no explicit answer is pending. */
  releaseNativeWait?: boolean
  /** Explicitly allow compatible inputs with this key to share an execution. */
  batchKey?: string
  /** 输入来源类别（默认 user）。 */
  inputKind?: InputKind
  /** 首次接收时间（ISO-8601 带时区偏移）。 */
  receivedAt?: string
  /** 客户端或事件来源 IANA 时区。 */
  timeZone?: string
}

export interface DeliveryReceipt {
  requestId: string
  status: "accepted" | "not_found" | "rejected" | "unknown"
  itemId?: string
  queueStatus?: string
  executionId?: string | null
  message?: string
  /** Explicit business rejection code; never inferred from display text. */
  code?: string
}

const COMMAND_RESTORE_RETRY_BASE_MS = 1_000
const COMMAND_RESTORE_RETRY_MAX_MS = 30_000
const QUEUE_ACK_TIMEOUT_MS = 10_000
export const SUBSCRIPTION_ACK_TIMEOUT_MS = 10_000
const DELIVERY_RETRY_BASE_MS = 1_000
const DELIVERY_RETRY_MAX_MS = 30_000
let fallbackRequestCounter = 0

export function createClientRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  fallbackRequestCounter += 1
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${fallbackRequestCounter}`
}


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

function samePlanSnapshot(left: PlanDocument | null | undefined, right: PlanDocument | null | undefined): boolean {
  if (!left || !right || left.plan_id !== right.plan_id || left.revision !== right.revision) return false
  // REST detail serializes a struct, while a history block serializes a map.
  const encode = (plan: PlanDocument) => JSON.stringify(plan, (_key, value) =>
    isRecord(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value,
  )
  return encode(left) === encode(right)
}

function planFromTurn(turn: TurnProjection): PlanDocument | null {
  if (turn.loop_id !== "root") return null
  return readPlanDocument(turn.blocks.find((block) => block.type === "plan_update")?.content)
}

function isPlainMessageTurn(turn: TurnProjection): boolean {
  return (turn.kind ?? "message") === "message" && turn.status !== "failed" &&
    !turn.turn_id.startsWith("local-user-") && turn.tool_calls.length === 0 &&
    turn.blocks.every((block) => block.type === "text" || block.type === "thinking")
}

function latestProjectedPlan(turns: TurnProjection[]): PlanDocument | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const plan = planFromTurn(turns[index])
    if (plan) return plan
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
  private statusRevision = 0
  private planRevision = 0

  private noteLiveStatus(): void {
    this.statusRevision += 1
  }
  private readonly listeners = new Set<() => void>()
  private readonly emitter = new Emitter<AgentSessionEvents>()
  private readonly commands = new CommandRegistry()
  private readonly runtime: SessionRuntime
  private activeReplayPlaybackId: string | null = null
  private readonly projectionBuilder = new ClientProjectionBuilder()


  private joined = false
  private joinPending: Promise<void> | null = null
  private subscriptionQueue: Promise<unknown> = Promise.resolve()
  private replaceQueue: Promise<unknown> = Promise.resolve()
  private authoritativeHistoryPending: Promise<boolean> | null = null
  private authoritativeHistoryRequested = 0
  private timelineEpoch = 0
  private locateToken = 0
  private locateAbort: AbortController | null = null
  private pagingGeneration = 0
  private liveRevision = 0
  private modeRevision = 0
  private readonly liveRevisions = new Map<string, number>()
  private readonly pendingOptimisticTurnIds = new Set<string>()
  private olderPending: Promise<void> | null = null
  private replaceInFlight = 0
  private replayQueue: Promise<unknown> = Promise.resolve()
  private commandRecoveryGeneration = 0
  private commandRecoveryAbort = new AbortController()
  private commandRestoreRetryAttempt = 0
  private commandRestoreRetryHandle: ReturnType<typeof globalThis.setTimeout> | null = null
  private bufferedCommandDeliveries: PendingCommandDelivery[] | null = null
  private subscriptionReplaySource: "bootstrap_replay" | "reconnect_replay" | null = null
  private readonly lifetimeAbort = new AbortController()
  private disposed = false
  private getAppContext: AttachAppOptions["getContext"] | null = null
  private readonly submissionWaits = new Set<AbortController>()
  private compactionAck: Promise<Record<string, unknown>> | null = null
  private epochReloadRequested = 0
  private epochReloadDone = 0
  private epochReloadRunning = false

  private readonly workflowRunToolCalls = new Map<string, string>()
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
        fetchTurnIndex: async () => ({ sessionId, items: [] }),
        fetchCommands: async () => [],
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
          this.invalidateTimeline()
          this.update((state) => ({ ...state, timelineRevision: state.timelineRevision + 1 }))
          await this.replaceFromHistory()
          return
        }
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
    const hadPlanSnapshot = Boolean(this.state.activePlan) || this.state.activeBranchTip != null
    const replaced = await this.reloadHistoryWindow()
    await Promise.all([
      this.refreshRunningState().catch(() => undefined),
      hadPlanSnapshot ? this.syncSessionFromDetail({ fresh: true }) : undefined,
    ])
    return replaced
  }

  private async reloadHistoryWindow(clearPlan = true): Promise<boolean> {
    if (this.disposed) return false
    this.invalidateTimeline()
    this.invalidateOlderPaging()
    this.update((state) => ({
      ...state,
      nextBefore: null,
      loadingOlder: false,
      timelineRevision: state.timelineRevision + 1,
      ...(clearPlan ? { activePlan: null, activeBranchTip: null } : {}),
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
        event_format: "log",
        ...(this.joinedStreamTokens === null ? {} : { internal_stream_tokens: this.joinedStreamTokens }),
      },
      SUBSCRIPTION_ACK_TIMEOUT_MS,
    )
    if (this.disposed || !response || response.ok === false || typeof response.is_running !== "boolean") return
    this._applyRunningState(response.is_running, liveRevision)
  }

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

  /**
   * Read the current branch tip for the displayed draft, then submit an explicit
   * approval. The runner checks the same draft and tip again under its write lock.
   * The durable send path preserves one request ID across transport retries.
   */
  async approvePlan(draft: PlanDocument): Promise<DeliveryReceipt> {
    const requestId = createClientRequestId()
    const epoch = this.timelineEpoch
    const planRevision = this.planRevision
    const info = await this.runtime.fetchSessionInfo(this.sessionId, { fresh: true })
    if (!this.disposed && epoch === this.timelineEpoch && planRevision === this.planRevision) {
      this.applyPlanSnapshot(info.active_plan, info.active_branch_tip)
      const current = this.state.activePlan
      if (current?.phase === "draft" && samePlanSnapshot(current, draft) && info.active_branch_tip) {
        return this.send("确认计划并开始执行。", {
          requestId,
          approvePlan: {
            plan_id: draft.plan_id,
            revision: draft.revision,
            expected_branch_tip: info.active_branch_tip,
          },
          modeOverride: "executing",
          queueWhenRunning: true,
          ...captureClientInputTime(),
        })
      }
    }
    return { requestId, status: "rejected", message: "计划已更新，请重新确认" }
  }

  private applyPlanSnapshot(value: unknown, tip: unknown): void {
    this.planRevision += 1
    this.update((state) => ({
      ...state,
      activePlan: readPlanDocument(value),
      activeBranchTip: typeof tip === "string" ? tip : null,
    }))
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

  /** 立即为整个会话切换模型，并接续因模型故障停下的任务。 */
  async selectModel(model: string): Promise<boolean> {
    try {
      await this.ensureJoined()
      const response = await this.runtime.emitWithAck("chat:model", { session_id: this.sessionId, model }, 30_000)
      if (response?.status !== "ok") throw new Error(typeof response?.message === "string" ? response.message : "模型切换失败")
      return true
    } catch (error) {
      const failure = describeSessionError(error, "模型切换失败，请重试")
      this.update((state) => addErrorMessage(state, failure.message))
      this.emitter.emit("error", { message: failure.message })
      return false
    }
  }

  /**
   * Reliably submit any supported input. Retries freeze one request ID and
   * explicit intent until BA accepts or rejects it. Local stop/disposal and
   * access/license failures end waiting without proving non-delivery.
   */
  async send(content: MessageContent, options: SendOptions = {}): Promise<DeliveryReceipt> {
    if (this.disposed) throw new AgentSessionError("会话已关闭，原输入保留待恢复。", "session_disposed")
    const { signal: callerSignal, waitForSubscription = true, ...explicitOptions } = options
    const saved = JSON.parse(JSON.stringify({ content, options: explicitOptions })) as { content: MessageContent; options: SendOptions }
    const requestId = saved.options.requestId ?? createClientRequestId()
    const controller = new AbortController()
    const onAbort = () => controller.abort(callerSignal?.reason ?? new AgentSessionError("已停止本地等待，请保留原请求。", "send_stopped"))
    if (callerSignal?.aborted) onAbort()
    else callerSignal?.addEventListener("abort", onAbort, { once: true })
    const onDispose = () => controller.abort(new AgentSessionError("会话已关闭，提交结果尚未确认；请保留原请求。", "session_disposed"))
    this.lifetimeAbort.signal.addEventListener("abort", onDispose, { once: true })
    this.submissionWaits.add(controller)
    const optimisticId = `local-user-${requestId}`
    const showPending = !saved.options.queueWhenRunning && !saved.options.headless && !this.state.turns.some(turn => turn.client_request_id === requestId)
    if (showPending) {
      this.update(state => addUserMessage(state, saved.content, requestId, saved.options.topicAssetRefs, saved.options.refs, saved.options.contextAttachments))
      this.markOptimisticTurnPending(optimisticId)
    }
    try {
      let captured: Record<string, unknown> | undefined
      if (this.getAppContext) {
        try {
          const raw = await this.awaitSubmission(Promise.resolve().then(() => this.getAppContext!()), controller.signal)
          if (!isRecord(raw)) throw new Error("getContext 必须返回 JSON 对象")
          captured = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>
        } catch (error) {
          if (controller.signal.aborted) throw error
          // The first accepted snapshot belongs to BA. A reconstructed SDK may
          // no longer have that page; it can still recover the original receipt.
          const previous = await this.awaitSubmission(this.getDelivery(requestId), controller.signal)
          if (previous.status !== "accepted") throw error
          // Retry the explicit intent against BA even after recovering the
          // receipt. A failed page callback must not hide changed attachments
          // or refs under an already accepted request ID.
          captured = undefined
        }
      }
      const intent = saved.options
      const wireOptions = JSON.parse(JSON.stringify({
        mode: intent.mode, mode_override: intent.modeOverride, approve_plan: intent.approvePlan,
        model: intent.model, thinking_override: intent.thinkingOverride,
        reasoning_level: intent.reasoningLevel, headless: intent.headless, output_schema: intent.outputSchema,
        askuser_answer: intent.askUserAnswer, whatif: intent.whatif, replay_decision: intent.replayDecision,
        context_sources: intent.contextSources, context_attachments: intent.contextAttachments, refs: intent.refs, topic_asset_refs: intent.topicAssetRefs,
        queue_when_running: intent.queueWhenRunning ?? false,
        queue_priority: intent.queuePriority, release_native_wait: intent.releaseNativeWait, batch_key: intent.batchKey,
        input_kind: intent.inputKind, received_at: intent.receivedAt, time_zone: intent.timeZone,
      })) as Record<string, unknown>
      if (controller.signal.aborted) throw controller.signal.reason
      if (waitForSubscription) {
        this.runtime.ensureConnected()
        await this.awaitSubmission(this.ensureJoined(), controller.signal)
        if (!this.joined) throw new AgentSessionError("Session subscription was interrupted", "subscription_failed")
      }
      let attempt = 0
      let replayResolution: "keep_replay" | "continue_replay" | undefined
      while (true) {
        if (controller.signal.aborted) throw controller.signal.reason
        let response: Record<string, unknown> | undefined
        try {
          this.runtime.ensureConnected()
          response = await this.awaitSubmission(this.runtime.emitWithAck("chat:append", {
            session_id: this.sessionId, client_request_id: requestId, message: saved.content,
            options: wireOptions, ...(captured ? { app_context: captured } : {}),
            ...(replayResolution ? { replay_resolution: replayResolution } : {}),
          }, QUEUE_ACK_TIMEOUT_MS), controller.signal)
        } catch (error) {
          if (controller.signal.aborted) throw controller.signal.reason
          if (error instanceof AgentSessionError && (error.code === "access_denied" || error.code === "license_denied")) throw error
        }
        if (response?.code === "access_denied" || response?.code === "license_denied" || response?.code === "model_catalog_unavailable") {
          if (response.code === "model_catalog_unavailable" && typeof response.message === "string") {
            const message = response.message
            this.update(state => ({ ...state, errorMessage: message }))
          }
          throw new AgentSessionError(typeof response.message === "string" ? response.message : "提交暂时无法继续，请保留原请求。", response.code)
        }
        if (response?.status === "decision_required" && isRecord(response.replay_mismatch)) {
          // No receipt exists yet. Resolve the choice within this submission,
          // preserving its request identity and all explicit input parameters.
          const mismatch = response.replay_mismatch
          replayResolution = await this.awaitSubmission(new Promise<"keep_replay" | "continue_replay">((resolve) => {
            const handled = this.emitter.emitFirst("replayMismatch", {
              actualMessage: typeof mismatch.actual_message === "string" ? mismatch.actual_message : undefined,
              expectedMessage: typeof mismatch.expected_message === "string" ? mismatch.expected_message : undefined,
              respond: resolve,
            })
            if (!handled) resolve("continue_replay")
          }), controller.signal)
          continue
        }
        const result = parseQueueAck(response, this.sessionId)
        if (result.snapshot && !this.disposed) this.update(state => withQueue(state, result.snapshot!))
        if (response?.status === "conflict" || response?.status === "rejected") {
          const message = result.message ?? "输入未被接收"
          // Admission failure belongs to this input, not the active execution.
          // Shared chat hosts render errorMessage without marking that run failed.
          const toolCallId = intent.askUserAnswer?.tool_call_id
          if (typeof toolCallId === "string" && (result.code === "no_pending_question" || result.code === "old_child_question")) {
            this.update(state => {
              const turns = state.turns.map(turn => {
                if (!turn.tool_calls.some(call => call.id === toolCallId && call.status === "awaiting_answer")) return turn
                this.markTurnFresh(turn.turn_id)
                return {
                  ...turn,
                  tool_calls: turn.tool_calls.map(call => call.id === toolCallId && call.status === "awaiting_answer"
                    ? { ...call, status: "done" as const }
                    : call),
                }
              })
              return { ...withTurns(state, turns), errorMessage: message }
            })
            void this.syncSessionFromDetail({ fresh: true })
          } else {
            this.update(state => ({ ...state, errorMessage: message }))
          }
          return { requestId, status: "rejected", message, ...(result.code ? { code: result.code } : {}) }
        }
        const delivery = response?.delivery
        if (isRecord(delivery) && delivery.status === "accepted") return {
          requestId, status: "accepted", itemId: typeof delivery.item_id === "string" ? delivery.item_id : undefined,
          queueStatus: typeof delivery.queue_status === "string" ? delivery.queue_status : undefined,
          executionId: typeof delivery.execution_id === "string" ? delivery.execution_id : null,
        }
        await new Promise<void>((resolve, reject) => {
          const abort = () => { globalThis.clearTimeout(timer); reject(controller.signal.reason) }
          const timer = globalThis.setTimeout(() => {
            controller.signal.removeEventListener("abort", abort)
            resolve()
          }, Math.min(DELIVERY_RETRY_MAX_MS, DELIVERY_RETRY_BASE_MS * 2 ** Math.min(attempt++, 5)))
          controller.signal.addEventListener("abort", abort, { once: true })
        })
      }
    } finally {
      this.lifetimeAbort.signal.removeEventListener("abort", onDispose)
      callerSignal?.removeEventListener("abort", onAbort)
      this.submissionWaits.delete(controller)
      // Pending bubbles are presentation only. Durable user messages arrive via
      // the same stream/history projection and merge by the original request ID.
      if (showPending && !this.disposed) this.update(state => withoutOptimisticUserTurns(state, [requestId]))
      this.pendingOptimisticTurnIds.delete(optimisticId)
      this.liveRevisions.delete(optimisticId)
    }
  }

  private awaitSubmission<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
    })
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
      const next = ids.filter((id) => live.has(id))
      for (const item of pending) if (!next.includes(item.id)) next.push(item.id)
      if (next.length === 0) {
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

  /** 停止当前回复。 */
  async stop(executionId?: string): Promise<Record<string, unknown>> {
    let targetId = executionId
    if (!executionId) for (const pending of this.submissionWaits) pending.abort(new AgentSessionError("已停止本地提交等待；原请求的接收状态仍须核对。", "send_stopped"))
    if (this.compactionAck && !executionId) {
      const ack = await this.compactionAck
      if (ack.status !== "accepted") return ack
      if (typeof ack.run_id === "string") targetId = ack.run_id
    }
    const response = await this.runtime.emitWithAck("chat:stop", {
      session_id: this.sessionId,
      ...(targetId ? { chat_run_id: targetId } : {}),
    }, 35_000) ?? {}
    return response
  }

  /** 手动触发上下文压缩。 */
  compact(): Promise<Record<string, unknown>> {
    if (this.state.isStreaming || this.state.activeCompaction || this.compactionAck) {
      return Promise.resolve({
        status: "error",
        message: "当前回复尚未结束或对话正在整理，请稍后再试。",
      })
    }
    this.compactionAck = Promise.resolve()
      .then(() => this.runtime.emitWithAck("chat:compact", { session_id: this.sessionId }, 30_000))
      .then((response) => {
        if (response?.status === "accepted" && (typeof response.run_id !== "string" || !response.run_id)) {
          throw new AgentSessionError("整理请求确认缺少 run_id，无法确认运行状态")
        }
        return response ?? {}
      })
      .finally(() => {
        this.compactionAck = null
        this.update((state) => ({ ...state, compactionPending: false }))
      })
    this.update((state) => ({ ...state, compactionPending: true }))
    return this.compactionAck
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
    this.lifetimeAbort.abort()
    this.invalidateTimeline()
    this.invalidateOlderPaging()
    this.state = { ...this.state, nextBefore: null, loadingOlder: false }
    this.listeners.clear()
    this.emitter.clear()
    this.commands.clear()
    this.commandRecoveryGeneration += 1
    this.commandRecoveryAbort.abort()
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


  _setConnection(connection: ConnectionStatus): void {
    if (this.state.connection === connection) return
    if (connection === "disconnected" || connection === "reconnecting") {
      this.joined = false
      this.joinPending = null
    }
    this.update((s) => ({ ...s, connection }))
  }

  _handleQueueUpdated(payload: unknown): void {
    if (!isSessionQueueSnapshot(payload)) return
    const snapshot = payload
    this.update((state) => withQueue(state, snapshot))
  }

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
    this.joined = false
    return this.enqueueSubscription(async () => {
      this.joined = false
      try {
        this.subscriptionReplaySource = "reconnect_replay"
        try {
          await this.ensureJoined(reconnectLiveRevision)
        } finally {
          this.subscriptionReplaySource = null
          void this.scheduleHistoricalCommandRestore(commandRecoveryGeneration)
        }
        await Promise.all([
          this.refreshAuthoritativeHistory({
            liveRevisionAtStart: reconnectLiveRevision,
            modeRevisionAtStart: reconnectModeRevision,
          }),
          this.syncSessionFromDetail({ fresh: true }),
        ])
      } catch {
      }
    })
  }

  _bootstrap(): Promise<void> {
    const commandRecoveryGeneration = this.beginCommandRecovery()
    return this.enqueueSubscription(async () => {
      const statusRevisionAtDetail = this.statusRevision
      const planRevisionAtDetail = this.planRevision
      const detailEpoch = this.timelineEpoch
      const fetchDetail = () => this.runtime.fetchSessionInfo(this.sessionId, { fresh: false })
      const [, detail] = await Promise.all([
        this.replaceFromHistory({ suppressErrors: false }),
        Promise.resolve()
          .then(fetchDetail)
          .catch(() => fetchDetail())
          .catch(() => null),
      ])
      if (this.disposed) return
      this.subscriptionReplaySource = "bootstrap_replay"
      try {
        await this.ensureJoined()
      } finally {
        this.subscriptionReplaySource = null
      }
      void this.scheduleHistoricalCommandRestore(commandRecoveryGeneration)
      const stalePlanDetail = planRevisionAtDetail === this.planRevision && this.state.activePlan &&
        detail?.active_plan !== undefined && !samePlanSnapshot(this.state.activePlan, detail.active_plan)
      await Promise.all([
        detail && !detail.replay_state && !this.state.activeCompaction && !stalePlanDetail
          ? Promise.resolve(this.applySessionDetail(detail, statusRevisionAtDetail,
              detailEpoch === this.timelineEpoch && planRevisionAtDetail === this.planRevision))
          : this.syncSessionFromDetail({ fresh: true }),
        this.refreshQueue(),
      ])
    })
  }

  private enqueueSubscription(operation: () => Promise<void>): Promise<void> {
    const run = this.subscriptionQueue.then(operation)
    this.subscriptionQueue = run.catch(() => undefined)
    return run
  }

  private get canControlReplay(): boolean {
    return !isReadOnlySession(this.state)
  }

  private async syncSessionFromDetail(options: { fresh: boolean }): Promise<void> {
    const statusRevisionAtRequest = this.statusRevision
    const epoch = this.timelineEpoch
    const planRevision = this.planRevision
    try {
      const info = await this.runtime.fetchSessionInfo(this.sessionId, options)
      if (this.disposed || epoch !== this.timelineEpoch) return
      this.applySessionDetail(info, statusRevisionAtRequest, planRevision === this.planRevision)
    } catch {
    }
  }

  private applySessionDetail(info: SessionDetailSnapshot, statusRevisionAtRequest: number, applyPlan: boolean): void {
    if (this.disposed) return
    if (applyPlan && info.active_plan !== undefined) {
      this.applyPlanSnapshot(info.active_plan, info.active_branch_tip)
    }
    const replay = toReplaySnapshot(info.replay_state)
    const viewerRole = info.viewer_role ?? null
    this.update((s) => ({
      ...s,
      replay,
      viewerRole,
      parentSessionId: info.parent_session_id ?? null,
      subagentName: info.subagent_name ?? null,
      subagentReadonly: info.subagent_readonly === true,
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

  async setReplaySettings(settings: ReplaySettings): Promise<void> {
    if (!this.state.replay?.isReplay || !this.canControlReplay) return
    await this.applyReplayControl(settings)
  }

  async resolveReplayToolFailure(action: ReplayToolAction): Promise<void> {
    if (!this.state.replay?.isReplay || !this.canControlReplay) return
    await this.applyReplayControl({ tool_action: action })
  }

  /** 退出回放，之后的对话交给真实模型运行；不是回放会话、或只读身份时什么都不做。 */
  async exitReplay(): Promise<void> {
    if (!this.state.replay?.isReplay || !this.canControlReplay) return
    await this.applyReplayControl({ status: "autonomous" })
  }

  private applyReplayControl(
    payload: ReplaySettings & { speed?: ReplaySpeed; status?: "autonomous"; tool_action?: ReplayToolAction },
  ): Promise<void> {
    const run = this.replayQueue.then(async () => {
      const result = await this.runtime.updateReplay(this.sessionId, payload)
      this.update((s) => ({ ...s, replay: toReplaySnapshot(result) }))
    })
    this.replayQueue = run.catch(() => undefined)
    return run
  }

  _handleTurnEnd(turn: TurnProjection): void {
    this.applyTurn(turn)
  }

  private runEpochReload(): void {
    if (this.disposed || this.epochReloadRunning || this.epochReloadDone >= this.epochReloadRequested) return
    const target = this.epochReloadRequested
    this.epochReloadRunning = true
    void this.reloadHistoryWindow(false)
      .then((replaced) => {
        if (replaced) this.epochReloadDone = Math.max(this.epochReloadDone, target)
      })
      .catch(() => undefined)
      .finally(() => {
        this.epochReloadRunning = false
        if (this.epochReloadRequested > target) this.runEpochReload()
      })
  }

  _handleTurnEvents(incoming: RawEvent[], replayed = false): void {
    const delivery = this.logCursor.consume(incoming)
    let events = delivery.events
    const needsPlanRepair = delivery.reload &&
      incoming.some(({ type, payload }) => type === "log:record" && payload.kind === "truncate") &&
      !events.some(({ type, payload }) => type === "log:retract" && payload.active_plan !== undefined)
    if (needsPlanRepair) this.applyPlanSnapshot(null, null)
    if (delivery.reload) {
      this.activeReplayPlaybackId = null
      this.projectionBuilder.reset()
      this.update((state) => ({ ...state, lastRun: null, preparationError: null }))
      this.epochReloadRequested += 1
    }
    const canSkipRefresh = !replayed && !delivery.reload && this.logCursor.isContiguous &&
      this.epochReloadRequested === 0 && this.replaceInFlight === 0 &&
      this.state.activeCompaction === null && this.activeReplayPlaybackId === null &&
      !this.state.replay?.isReplay && !this.subscriptionReplaySource && !events.some(({ type, payload }) =>
        type.startsWith("replay:") || type.startsWith("compaction:") ||
        (type === "turn:snapshot" && (payload.turn as TurnProjection).kind === "compaction") ||
        (type === "log:notification" && (payload.event as RawEvent).type.startsWith("compaction:")))
    const activeCompactionIds = new Set(this.state.turns
      .filter(turn => turn.kind === "compaction" && turn.status === "streaming")
      .map(turn => turn.compaction_id))
    for (const event of events) {
      if (event.type === "log:retract" && event.payload.active_plan !== undefined) {
        this.applyPlanSnapshot(event.payload.active_plan, event.payload.active_branch_tip)
      }
      if (event.type === "chat:preparation") {
        const issue = event.payload.preparation_error
        if (isRecord(issue) && typeof issue.requestId === "string" && typeof issue.runId === "string" &&
            typeof issue.code === "string" && typeof issue.message === "string") {
          const preparationError = { requestId: issue.requestId, runId: issue.runId, code: issue.code, message: issue.message }
          this.update(state => ({ ...state, preparationError }))
        } else if (this.state.preparationError?.runId === event.payload.run_id) {
          this.update(state => ({ ...state, preparationError: null }))
        }
      }
      if (event.type === "chat:end") this.recordRunResult(event.payload)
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
        this._handleChatEnd({ status })
      }

    }
    events = events.flatMap(event => {
      if (event.type === "log:retract" || event.type.startsWith("replay:")) return []
      if (event.type !== "log:notification") {
        if (event.type === "compaction:start") activeCompactionIds.add(String(event.payload.compaction_id))
        return [event]
      }
      const notification = event.payload.event as RawEvent
      return isCompactionFinished(notification.type) && activeCompactionIds.has(String(notification.payload.compaction_id))
        ? [event, notification] : [event]
    })
    // Capture the history boundary at each run end, before any post-run compaction start.
    let start = 0
    for (let index = 0; index < events.length; index += 1) {
      if (events[index]?.type !== "chat:end") continue
      const terminal = events[index]
      const skipRefresh = canSkipRefresh && terminal.payload.status === "completed" &&
        incoming.some(({ type, payload }) => type === "log:record" &&
          payload.kind === "run_end" && Array.isArray(payload.events) && payload.events.includes(terminal))
      this.processRawEventSlice(events.slice(start, index + 1), replayed, skipRefresh)
      start = index + 1
    }
    this.processRawEventSlice(events.slice(start), replayed)
    this.runEpochReload()
    if (needsPlanRepair) void this.syncSessionFromDetail({ fresh: true })
    if (
      replayed &&
      this.subscriptionReplaySource !== "bootstrap_replay" &&
      !delivery.reload &&
      this.replaceInFlight === 0 &&
      this.state.activeCompaction !== null
    ) {
      void this.refreshAuthoritativeHistory()
    }
  }

  private processRawEventSlice(incoming: RawEvent[], replayed: boolean, skipRefresh = false): void {
    if (!incoming.length) return
    for (const event of incoming) {
      if (event.type !== "bg:tasks_completed" || event.payload.durable !== true || !Array.isArray(event.payload.tasks)) continue
      for (const task of event.payload.tasks as BackgroundTaskEvent[]) {
        const completed = completedBackgroundTask(task)
        if (completed) this._handleBackgroundTask(completed)
      }
    }
    this.dispatchRawCommands(incoming)
    const terminalChatEndStatus = extractTerminalChatEndStatus(incoming)
    this.applyProjectionEvents(incoming, replayed)
    // Only a durable child answer resumes a waiting child without chat:start.
    const events = incoming.filter(event => {
      if (event.type === "log:notification" || event.type === "turn:discard") return false
      if (event.type !== "turn:snapshot") return true
      const turn = event.payload.turn as TurnProjection
      return turn.loop_id !== "root" && turn.blocks.some(block => block.type === "ask_user_answer")
    })
    this.applyWorkflowEvents(events)
    if (terminalChatEndStatus) {
      this.completeChat(terminalChatEndStatus, replayed, skipRefresh)
      return
    }

    const lastControl = events.reduce<string | undefined>((control, { type }) => (
      type === "chat:start" || type === "loop:child_pause" ||
      type === "loop:ask_user_answer" || type === "turn:snapshot" ? type : control
    ), undefined)
    if (lastControl === "loop:child_pause") {
      this.noteLiveStatus()
      this.finishStreaming("paused")
    } else if (!this.hasPendingQuestion()) {
      if (lastControl === "chat:start") {
        this._handleChatStart()
      } else if (
        lastControl === "loop:ask_user_answer" ||
        (this.state.status === "waiting_for_input"
          ? lastControl === "turn:snapshot"
          : hasChatRunEvent(events.filter((event) => event.type !== "turn:snapshot")))
      ) {
        this.markRunningIfIdle()
      }
    }
  }

  private handleLogNotification(notification: RawEvent, replayed: boolean): void {
    if (notification.type === "artifact:created" || notification.type === "artifact:updated") {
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

  private applyProjectionEvents(events: RawEvent[], replayed: boolean): void {
    const source = replayed ? (this.subscriptionReplaySource ?? "bootstrap_replay") : "live"
    let pending: RawEvent[] = []
    const flush = () => {
      if (!pending.length) return
      this.projectionBuilder._seedTurns(this.state.turns)
      let turns: TurnProjection[] = []
      for (const update of this.projectionBuilder.processBatch(pending)) {
        if (update.kind === "upsert") {
          turns.push(update.turn)
        } else {
          this.applyProjectedTurns(turns, source)
          turns = []
          this.emitter.emit("workspaceChanged", {
            ...(update.paths ? { paths: update.paths } : {}),
            ...(update.workspacePath ? { workspacePath: update.workspacePath } : {}),
          })
        }
      }
      this.applyProjectedTurns(turns, source)
      pending = []
    }
    for (const event of events) {
      if (event.type === "log:notification") {
        flush()
        this.handleLogNotification(event.payload.event as RawEvent, replayed)
      } else if (event.type === "turn:snapshot") {
        flush()
        const turn = event.payload.turn as TurnProjection
        this.projectionBuilder.acceptDurableTurn(turn)
        this.applyTurn(turn, source)
      } else if (event.type === "turn:discard") {
        flush()
        const id = event.payload.turn_id
        if (typeof id === "string") {
          this.projectionBuilder.discardTurn(id)
          if (this.state.turns.some(turn => turn.turn_id === id)) {
            this.update(state => withTurns(state, state.turns.filter(turn => turn.turn_id !== id)))
          }
        }
      } else {
        if (event.type === "workspace:changed") {
          flush()
          this.emitter.emit("workspaceChanged", {})
        }
        pending.push(event)
        if (event.type !== "chat:end" || !event.payload.chat_run) continue
        flush()
        const run = event.payload.chat_run as RunTiming
        if (run.run_id !== event.payload.chat_run_id) continue
        const updated: TurnProjection[] = []
        this.update(state => {
          const turns = state.turns.map(turn => {
            if (turn.chat_run?.run_id !== run.run_id) return turn
            const next = { ...turn, chat_run: run }
            updated.push(next)
            this.markTurnFresh(turn.turn_id)
            return next
          })
          if (!updated.length) return state
          const messages = state.messages.map(message =>
            message.chat_run?.run_id === run.run_id ? { ...message, chat_run: run } : message)
          return { ...state, turns, messages }
        })
        for (const turn of updated) this.emitter.emit("turnUpdated", { turn, source })
      }
    }
    flush()
  }

  _handleChatStart(): void {
    this.noteLiveStatus()
    this.update((s) => ({
      ...s,
      status: "running",
      errorMessage: null,
      isStreaming: true,
    }))
  }

  private recordRunResult(payload: ChatEndPayload): void {
    const runId = payload.chat_run_id
    if (payload.queued || typeof runId !== "string" || !runId) return
    this.update((state) => ({
      ...state,
      lastRun: { runId, status: payload.status ?? "completed", result: payload.result },
    }))
  }

  _handleChatEnd(payload: ChatEndPayload = {}): boolean {
    const status = payload.status ?? "completed"
    // Legacy queue acknowledgements are not execution terminal events.
    if (payload.queued === true) return false
    this.recordRunResult(payload)
    this.noteLiveStatus()
    this.completeChat(status)
    return true
  }

  _handleSystemError(message: string, code?: string): void {
    this.noteLiveStatus()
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
    this.applyDesiredStreamTokens()
    this.emitter.emit("error", {
      message: finalMessage,
      ...(code ? { code } : {}),
    })
  }

  _handleTaskUpdated(tasks: unknown[]): void {
    this.emitter.emit("taskListUpdated", { tasks })
  }

  _handleWorkspaceFilesChanged(filePath?: string, paths?: string[] | null): void {
    this.emitter.emit("workspaceChanged", paths?.length ? { filePath, paths } : { filePath })
  }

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
    const hadPlanSnapshot = Boolean(this.state.activePlan) || this.state.activeBranchTip != null
    this.applyPlanSnapshot(null, null)
    void this.replaceFromHistory()
    if (hadPlanSnapshot) void this.syncSessionFromDetail({ fresh: true })
    this.emitter.emit("rewind", { checkpointId })
  }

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

  _handleBackgroundTask(task: AgentSessionEvents["backgroundTask"]): void {
    this.emitter.emit("backgroundTask", task)
  }

  _handleArtifact(data: Record<string, unknown>, kind: "created" | "updated", replayed = false): void {
    const filePath = typeof data.file_path === "string" ? data.file_path : ""
    if (!filePath) return
    this._handleWorkspaceFilesChanged(filePath)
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

  private hasPendingQuestion(): boolean {
    return this.state.turns.some((turn) =>
      turn.tool_calls.some((call) => call.status === "awaiting_answer"),
    )
  }

  _applyRunningState(isRunning: boolean, liveRevisionAtJoin = this.liveRevision): void {
    if (isRunning && !this.hasPendingQuestion()) {
      this.noteLiveStatus()
      this.update((s) => ({ ...s, status: "running", isStreaming: true }))
    } else if (this.state.isStreaming) {
      this.update((s) => ({ ...s, isStreaming: false }))
      // Reconnect already performs one authoritative alignment after subscribe replay.
      if (this.subscriptionReplaySource !== "reconnect_replay") {
        void this.refreshAuthoritativeHistory({ liveRevisionAtStart: liveRevisionAtJoin })
      }
    }
  }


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

  private completeChat(status: string, replayed = false, skipRefresh = false): void {
    const needsRefresh = !skipRefresh || this.pendingOptimisticTurnIds.size > 0
    this.finishStreaming(status)
    if (needsRefresh) void this.refreshAuthoritativeHistory({}, replayed)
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

  private applyProjectedTurns(
    turns: TurnProjection[],
    source: AgentSessionEvents["toolResult"]["source"],
  ): void {
    for (let start = 0; start < turns.length;) {
      const previous = this.state
      // Tools, plan/mode, questions, compaction and error anchors have effects that
      // can depend on the state at a particular turn. Keep their original commits.
      let end = start
      if (start + 1 < turns.length && isPlainMessageTurn(turns[start]) &&
          isPlainMessageTurn(turns[start + 1]) && previous.errorMessage === null &&
          !previous.messages.some((message) => message.role === "error")) {
        const existingById = new Map(previous.turns.map((turn) => [turn.turn_id, turn]))
        const lastSequence = previous.turns.at(-1)?.sequence ?? 0
        while (end < turns.length) {
          const turn = turns[end]
          const existing = existingById.get(turn.turn_id)
          // The builder gives moves and new turns fresh sequences above the loaded window.
          // Reordering within that window could change the stable order of equal sequences.
          if (!isPlainMessageTurn(turn) ||
              (existing && (!isPlainMessageTurn(existing) ||
                (existing.sequence !== turn.sequence && turn.sequence <= lastSequence)))) break
          end += 1
        }
      }
      if (end - start < 2) {
        this.applyTurn(turns[start], source)
        start += 1
        continue
      }

      const batch = turns.slice(start, end)
      for (const turn of batch) this.markTurnFresh(turn.turn_id)
      const state = upsertTurns(previous, batch)
      this.setState(state)
      this.pruneOptimisticLiveRevisions()
      // Semantic callbacks remain ordered. An observer can synchronously change
      // the state, so the batch lookup is only valid while its snapshot is current.
      const messages = new Map<ChatMessage["entry_id"], ChatMessage>()
      if (batch.some((turn) => turn.status !== "streaming")) {
        for (const message of state.messages) {
          if (!messages.has(message.entry_id)) messages.set(message.entry_id, message)
        }
      }
      const snapshot = { state, messages }
      for (const turn of batch) this.emitTurnDerivedEvents(previous, turn, source, snapshot)
      start = end
    }
  }

  private applyTurn(
    turn: TurnProjection,
    source: AgentSessionEvents["toolResult"]["source"] = "live",
  ): void {
    this.markTurnFresh(turn.turn_id)
    if (extractModeFromBlocks(turn.blocks)) this.modeRevision += 1
    const previous = this.state
    const plan = planFromTurn(turn)
    if (plan) this.planRevision += 1
    this.update((state) => {
      const next = upsertTurn(state, turn)
      if (!plan) return next
      const previousPlan = state.activePlan
      const unchanged = previousPlan?.plan_id === plan.plan_id && previousPlan.revision === plan.revision
      return unchanged ? next : { ...next, activePlan: plan, activeBranchTip: null }
    })
    this.pruneOptimisticLiveRevisions()
    this.emitTurnDerivedEvents(previous, turn, source)
  }

  private emitTurnDerivedEvents(
    previous: SessionState,
    turn: TurnProjection,
    source: AgentSessionEvents["toolResult"]["source"] = "live",
    batch?: { state: SessionState; messages: ReadonlyMap<ChatMessage["entry_id"], ChatMessage> },
  ): void {
    this.emitter.emit("turnUpdated", { turn, source })
    const mode = extractModeFromBlocks(turn.blocks)
    if (mode && previous.mode !== mode) {
      this.emitter.emit("modeChange", { mode })
    }

    for (const block of turn.blocks) {
      if (isSandboxOomToolBlock(turn, block)) {
        this.notifySandboxOom(block.tool_call_id ?? turn.id, turn.turn_id)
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
        recorded_result: toolCall.recorded_result,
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
        if (isSandboxOomToolCall(toolCall)) {
          this.notifySandboxOom(toolCall.id, turn.turn_id)
        }
      }
    }

    if (turn.status !== "streaming" && !this.emittedMessageTurnIds.has(turn.turn_id)) {
      const message = batch?.state === this.state
        ? batch.messages.get(turn.turn_id)
        : this.state.messages.find((m) => m.entry_id === turn.turn_id)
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

  private notifySandboxOom(key: string, turnId: string): void {
    if (this.oomNotifiedKeys.has(key)) return
    this.oomNotifiedKeys.add(key)
    const latestTurnId = this.state.turns[this.state.turns.length - 1]?.turn_id ?? null
    if (latestTurnId === null || latestTurnId === turnId) {
      this.update((s) => addErrorMessage(s, OOM_MESSAGE))
    }
    this.emitter.emit("sandboxOom", { toolCallId: key })
  }

  private refreshAuthoritativeHistory(options: {
    liveRevisionAtStart?: number
    modeRevisionAtStart?: number
  } = {}, coalesce = false): Promise<boolean> {
    // Several durable terminal records can arrive in one subscription replay.
    // Share the current read, then compensate if another terminal arrived after
    // it began. Explicit reconnect snapshots keep their own revision boundary.
    if (options.liveRevisionAtStart !== undefined || options.modeRevisionAtStart !== undefined) {
      return this.readAuthoritativeHistory(options)
    }
    this.authoritativeHistoryRequested += 1
    if (!coalesce) return this.readAuthoritativeHistory(options)
    if (this.authoritativeHistoryPending) return this.authoritativeHistoryPending
    const pending = this.readAuthoritativeHistory({ refreshGeneration: () => this.authoritativeHistoryRequested }).finally(() => {
      if (this.authoritativeHistoryPending === pending) this.authoritativeHistoryPending = null
    })
    this.authoritativeHistoryPending = pending
    return pending
  }

  private readAuthoritativeHistory(options: {
    liveRevisionAtStart?: number
    modeRevisionAtStart?: number
    refreshGeneration?: () => number
  } = {}): Promise<boolean> {
    // A missing anchor may require another request; both requests share the same sync boundary.
    const boundary = {
      ...options,
      liveRevisionAtStart: options.liveRevisionAtStart ?? this.liveRevision,
      modeRevisionAtStart: options.modeRevisionAtStart ?? this.modeRevision,
    }
    let entryGone = false
    const locateTokenAtStart = this.locateToken
    return this.replaceFromHistory({
      ...boundary,
      fromEntryId: () => {
        // A temporary compaction has no durable entry to use as a history anchor.
        return this.state.turns.find(turn =>
          !turn.turn_id.startsWith("local-user-") &&
          !(turn.kind === "compaction" && turn.status === "streaming"),
        )?.turn_id
      },
      onError: (error) => {
        entryGone = isEntryGoneError(error)
      },
    }).then((located) => {
      if (located || !entryGone) return located
      if (this.locateToken !== locateTokenAtStart) return false
      return this.replaceFromHistory(boundary)
    })
  }

  private replaceFromHistory(options: {
    suppressErrors?: boolean
    liveRevisionAtStart?: number
    modeRevisionAtStart?: number
    /** Coalesce terminal invalidations inside this one queued repair. */
    refreshGeneration?: () => number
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
    this.invalidateOlderPaging()
    this.replaceInFlight += 1
    const operation = async (): Promise<boolean> => {
      const readOnce = async (): Promise<boolean> => {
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
          this.invalidateOlderPaging()
          previousNextBefore = this.state.nextBefore
          this.update((state) => ({ ...state, nextBefore: null, loadingOlder: false }))
          const signal = options.signal ?? (options.refreshGeneration ? this.lifetimeAbort.signal : undefined)
          const fromEntryId =
            typeof options.fromEntryId === "function" ? options.fromEntryId() : options.fromEntryId
          const planRevisionAtRequest = this.planRevision
          const fetchPage = this.runtime.fetchTurnsPage(
            this.sessionId,
            fromEntryId ? { fromEntryId } : undefined,
            signal ? { signal } : undefined,
          )
          const page = options.refreshGeneration && signal ? await new Promise<SessionTurnsPage>((resolve, reject) => {
            const abort = () => reject(new AgentSessionError("会话已关闭", "session_disposed"))
            signal.addEventListener("abort", abort, { once: true })
            void fetchPage.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
            if (signal.aborted) abort()
          }) : await fetchPage
          if (this.disposed || operationEpoch !== this.timelineEpoch) {
            restoreCursor()
            return false
          }
          if (options.isStale?.()) {
            restoreCursor()
            return false
          }
          if (!this.joined) {
            this.logCursor.seed(page.logCursor)
            this.seedToolCallDeliveryBaseline(page.turns)
          }
          // Detail owns the selected branch. The latest window can seed a
          // read-only session, or recover after a retraction without a snapshot.
          const fallbackPlan = this.planRevision === planRevisionAtRequest && !this.state.activePlan &&
            this.state.activeBranchTip == null && !fromEntryId
            ? latestProjectedPlan(page.turns) : null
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
              ...(fallbackPlan ? { activePlan: fallbackPlan } : {}),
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
          return false
        }
      }
      try {
        for (;;) {
          const target = options.refreshGeneration?.()
          const replaced = await readOnce()
          if (!options.refreshGeneration || target === options.refreshGeneration() ||
              this.disposed || operationEpoch !== this.timelineEpoch) return replaced
        }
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
    const generation = ++this.commandRecoveryGeneration
    const previousRecovery = this.commandRecoveryAbort
    this.commandRecoveryAbort = new AbortController()
    this.commandRestoreRetryAttempt = 0
    this.bufferedCommandDeliveries ??= []
    if (this.commandRestoreRetryHandle !== null) {
      globalThis.clearTimeout(this.commandRestoreRetryHandle)
      this.commandRestoreRetryHandle = null
    }
    previousRecovery.abort()
    return generation
  }

  private async scheduleHistoricalCommandRestore(generation: number): Promise<void> {
    const isCurrent = () => !this.disposed && generation === this.commandRecoveryGeneration
    if (!isCurrent()) return
    try {
      const commands = await this.runtime.fetchCommands(this.sessionId, this.commandRecoveryAbort.signal)
      if (!isCurrent()) return
      for (const command of commands) {
        if (!isCurrent()) return
        this.deliverCommandNow({
          deliveryKey: commandDeliveryKey(command.deliveryId),
          action: command.action,
          payload: command.payload,
          toolCallId: command.toolCallId,
        })
      }
      if (!isCurrent()) return
      this.commandRestoreRetryAttempt = 0
      this.flushBufferedCommands(generation)
    } catch {
      if (!isCurrent() || this.commandRestoreRetryHandle !== null) return
      const retryDelay = Math.min(
        COMMAND_RESTORE_RETRY_BASE_MS * 2 ** this.commandRestoreRetryAttempt,
        COMMAND_RESTORE_RETRY_MAX_MS,
      )
      this.commandRestoreRetryAttempt += 1
      this.commandRestoreRetryHandle = globalThis.setTimeout(() => {
        this.commandRestoreRetryHandle = null
        void this.scheduleHistoricalCommandRestore(generation)
      }, retryDelay)
    }
  }

  private flushBufferedCommands(generation: number): void {
    const pending = [...(this.bufferedCommandDeliveries ?? [])]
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
          event_format: "log",
          resume: true,
          ...this.logCursor.subscription(),
          ...(streamTokens === null ? {} : { internal_stream_tokens: streamTokens }),
        },
        SUBSCRIPTION_ACK_TIMEOUT_MS,
      )
      .then((response) => {
        if (this.joinPending !== join || this.disposed) {
          throw new AgentSessionError("Session subscription was interrupted", "subscription_failed")
        }
        const error = subscriptionError(response, this.sessionId)
        if (error) throw error
        this.joined = true
        this.joinedStreamTokens = streamTokens
        this._applyRunningState(Boolean(response?.is_running), liveRevisionBoundary)
      })
      .finally(() => {
        if (this.joinPending === join) this.joinPending = null
      })

    this.joinPending = join
    return join
  }


}
