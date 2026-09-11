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
  SessionTurnsPage,
} from "../resources/sessions"
import { prependOlder, replaceWindow } from "./history-page"
import {
  canEditQueuedMessage,
  isSessionQueueSnapshot,
  parseQueueAck,
  type QueueOperationResult,
} from "./queue"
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

/** SessionHub 注入给 AgentSession 的运行时依赖（socket 收发 + REST 补数）。 */
export interface SessionRuntime {
  emitEvent(event: string, data: unknown): void
  emitWithAck(
    event: string,
    data: unknown,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined>
  ensureConnected(): void
  fetchTurnsPage(sessionId: string, before?: string): Promise<SessionTurnsPage>
  fetchCommands(sessionId: string): Promise<HistoricalCommand[]>
  /** 会话详情，目前只用来取回放状态。 */
  fetchSessionInfo(
    sessionId: string,
  ): Promise<{ replay_state?: ReplayState | null; viewer_role?: "owner" | "viewer" }>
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

export interface AttachAppOptions {
  /** 可选；只需要页面上下文时无需提供 CLI。 */
  cli?: AppCliDefinition
  /** 每次发送前执行一次；返回当前页面状态的 JSON 对象快照。 */
  getContext: () => Record<string, unknown> | Promise<Record<string, unknown>>
}

export interface SendOptions {
  /** planning / executing 模式。 */
  mode?: string
  /** AskUserQuestion 的作答（tool_call_id + 选项）。 */
  askUserAnswer?: Record<string, unknown>
  /** 本次运行的模型覆盖。 */
  model?: string
  /** 本次运行是否强制开/关思考。 */
  thinkingOverride?: boolean
  whatif?: {
    from_step: number
    quotes: Array<Record<string, unknown>>
    deprecate_entry_ids: string[]
  }
  replayDecision?: "keep_replay" | "continue_replay"
  /** 用户 @ 的知识库 id：后端先用原话在这些库里预检索，本轮 kb_search 也默认限定在这些库。 */
  kbIds?: number[]
  /**
   * 声明"会话在跑就把这条消息放进等待队列"。默认不排队、运行中直接报错：
   * 是否真的入队由服务端按运行状态判定（等待回答时发送即作答，不会被误排队）。
   */
  queueWhenRunning?: boolean
}

const OOM_MESSAGE = "沙盒内存使用超出限制，已自动重启。如果经常触发，可以联系管理员调整额度。"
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

// ASCII 关键词用 \b；中文"退出码"不能依赖 \b（CJK 在 JS 正则里不算 word），
// 137 两端用 (?<!\d)(?!\d) 锚定，避免 1370 之类误判。
const OOM_KEYWORDS_RE = /(?:\b(?:exit_code|ExitedWith|exited with)|退出码)\D*(?<!\d)137(?!\d)/i

function isOomText(value: unknown): boolean {
  return typeof value === "string" && OOM_KEYWORDS_RE.test(value)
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
  return {
    ok: false,
    conflict: false,
    snapshot: null,
    message: error instanceof Error && error.message ? error.message : "队列操作失败",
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
  readonly sessionId: string

  private state: SessionState
  private readonly listeners = new Set<() => void>()
  private readonly emitter = new Emitter<AgentSessionEvents>()
  private readonly commands = new CommandRegistry()
  private readonly runtime: SessionRuntime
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
  private pendingReplayKbIds: number[] | undefined
  private recentChatEndAt = 0
  private subscriptionReplaySource: "bootstrap_replay" | "reconnect_replay" | null = null
  private disposed = false
  private getAppContext: AttachAppOptions["getContext"] | null = null
  private sendPending = false
  private manualCompactionPending = false

  private readonly deliveredCommandKeys = new Set<string>()
  private readonly deliveredToolPreviews = new Map<string, string>()
  private readonly oomNotifiedKeys = new Set<string>()
  private readonly seenToolCallIds = new Set<string>()
  private readonly finishedToolCallIds = new Set<string>()
  private readonly emittedMessageTurnIds = new Set<string>()

  constructor(sessionId: string, runtime: SessionRuntime, connection: ConnectionStatus) {
    this.sessionId = sessionId
    this.runtime = runtime
    this.state = { ...createInitialSessionState(sessionId), connection }
  }

  /** 从一份静态 turn 快照构造只展示历史的会话（例如公开分享页）。 */
  static fromTurns(sessionId: string, turns: TurnProjection[]): AgentSession {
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
    )
    session.state = {
      ...withTurns(session.state, turns),
      status: "completed",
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
      .fetchTurnsPage(this.sessionId, before)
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
      .catch((error) => {
        if (
          isCursorInvalidError(error) &&
          epoch === this.timelineEpoch &&
          generation === this.pagingGeneration &&
          this.state.nextBefore === before
        ) {
          this.timelineEpoch += 1
          return this.replaceFromHistory()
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

  /** 订阅状态变化。返回取消订阅函数。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(next: SessionState): void {
    if (next === this.state) return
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

  /** 发送一条消息。字符串或多模态内容均可。 */
  async send(content: MessageContent, options: SendOptions = {}): Promise<boolean> {
    this.runtime.ensureConnected()
    // 只有声明了 queueWhenRunning 的调用方才能把运行中提交交给服务端；其余调用方
    // 维持原有的本地拒绝，不把运行中的一轮打成失败。
    if (
      (this.state.isStreaming && options.queueWhenRunning !== true) ||
      this.state.activeCompaction ||
      this.sendPending ||
      this.manualCompactionPending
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
    await this.ensureIdleBeforeSend()
    if (
      (this.state.isStreaming && options.queueWhenRunning !== true) ||
      this.state.activeCompaction ||
      this.manualCompactionPending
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
    const askUserAnswer = options.askUserAnswer
    let optimisticTurnId: string | null = null
    const clientRequestId = createClientRequestId()
    let optimisticAskAnswer: AskUserAnswerData | undefined
    let previousAskAnswer: AskUserAnswerData | undefined
    this.update((state) => {
      const next = addUserMessage(state, content, clientRequestId)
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
      this.pendingReplayKbIds = options.kbIds
    }
    const payload = {
      session_id: this.sessionId,
      message: content,
      client_request_id: clientRequestId,
      mode: options.mode,
      askuser_answer: askUserAnswer,
      model: options.model,
      thinking_override: options.thinkingOverride,
      whatif: options.whatif,
      replay_decision: options.replayDecision,
      app_context: appContext,
      kb_ids: options.kbIds && options.kbIds.length > 0 ? options.kbIds : undefined,
      // 运行中提交不必由客户端挑命令：服务端按会话运行状态决定直接执行还是入队。
      queue_when_running: options.queueWhenRunning === true,
    }
    try {
      await this.ensureJoined()
    } catch (error) {
      this.rollbackOptimisticSend(
        optimisticTurnId,
        askUserAnswer,
        optimisticAskAnswer,
        previousAskAnswer,
        error instanceof Error && error.message ? error.message : "会话订阅失败，消息未发送",
      )
      return false
    }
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
        throw new Error(
          typeof response?.message === "string"
            ? response.message
            : "消息未被服务端接受",
        )
      }
      return true
    } catch (error) {
      this.rollbackOptimisticSend(
        optimisticTurnId,
        askUserAnswer,
        optimisticAskAnswer,
        previousAskAnswer,
        error instanceof Error && error.message ? error.message : "消息发送失败，请重试",
      )
      return false
    }
  }

  private rollbackOptimisticSend(
    optimisticTurnId: string | null,
    askUserAnswer: Record<string, unknown> | undefined,
    optimisticAskAnswer: AskUserAnswerData | undefined,
    previousAskAnswer: AskUserAnswerData | undefined,
    message: string,
  ): void {
    this.discardOptimisticSend(
      optimisticTurnId,
      askUserAnswer,
      optimisticAskAnswer,
      previousAskAnswer,
    )
    this.update((current) => addErrorMessage({ ...current, isStreaming: false }, message))
  }

  /** 撤回一次乐观提交：移除乐观消息、恢复提问作答、清掉回放草稿。 */
  private discardOptimisticSend(
    optimisticTurnId: string | null,
    askUserAnswer: Record<string, unknown> | undefined,
    optimisticAskAnswer: AskUserAnswerData | undefined,
    previousAskAnswer: AskUserAnswerData | undefined,
  ): void {
    this.pendingReplayMessage = null
    this.pendingReplayMode = undefined
    this.pendingReplayKbIds = undefined
    this.update((current) => {
      let next = optimisticTurnId
        ? withTurns(
            current,
            current.turns.filter((turn) => turn.turn_id !== optimisticTurnId),
          )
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
  stop(): Promise<Record<string, unknown>> {
    return this.runtime
      .emitWithAck("chat:stop", { session_id: this.sessionId }, 35_000)
      .then((response) => {
        const result = response ?? {}
        if (result.status !== "accepted") this.manualCompactionPending = false
        return result
      })
  }

  /** 手动触发上下文压缩。 */
  compact(): Promise<Record<string, unknown>> {
    if (this.state.isStreaming || this.state.activeCompaction || this.manualCompactionPending) {
      return Promise.resolve({
        status: "error",
        message: "当前回复尚未结束或对话正在整理，请稍后再试。",
      })
    }
    this.manualCompactionPending = true
    this.update((state) => ({
      ...state,
      activeCompaction: {
        turn_id: "pending-manual-compaction",
        compaction_id: "pending-manual-compaction",
        status: "streaming",
        trigger: "manual",
      },
    }))
    return this.runtime
      .emitWithAck("chat:compact", { session_id: this.sessionId }, 30_000)
      .then((response) => response ?? {})
      .catch((error) => {
        this.manualCompactionPending = false
        throw error
      })
      .finally(() => {
        if (this.state.activeCompaction?.compaction_id === "pending-manual-compaction") {
          this.update((state) => ({ ...state, activeCompaction: null }))
        }
      })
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
    this.timelineEpoch += 1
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
    this.timelineEpoch += 1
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
          this.replaceFromHistory({
            liveRevisionAtStart: reconnectLiveRevision,
            modeRevisionAtStart: reconnectModeRevision,
          }),
          this.syncReplayFromSession(),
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
      await this.replaceFromHistory({ suppressErrors: false })
      this.subscriptionReplaySource = "bootstrap_replay"
      try {
        await this.ensureJoined()
      } finally {
        this.subscriptionReplaySource = null
      }
      this.scheduleHistoricalCommandRestore(commandRecoveryGeneration)
      // 必须在进房间之后再拉回放状态：反过来的话，两者之间别的标签页改了倍速或
      // 退出了回放，那条 session:updated 我们还没订阅、收不到，快照会一直停在旧值。
      // 拉一次而不是等推送，是为了让 connect() 返回时第一帧就知道自己在不在回放。
      await Promise.all([this.syncReplayFromSession(), this.refreshQueue()])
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

  /** 拉一次会话详情，填回放状态和只读身份；失败按非回放会话处理，不挡启动。 */
  private async syncReplayFromSession(): Promise<void> {
    try {
      const info = await this.runtime.fetchSessionInfo(this.sessionId)
      const replay = toReplaySnapshot(info.replay_state)
      const viewerRole = info.viewer_role ?? null
      this.update((s) => ({ ...s, replay, viewerRole }))
    } catch {
      // 会话详情拿不到不影响对话本身，回放控件不显示即可。
    }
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
      this.emitter.emit("workspaceChanged", {})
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

  /** @internal 历史回放通道（event_format: raw）。 */
  _handleTurnEvents(events: RawEvent[], replayed = false): void {
    if (!events.length) return
    if (events.some((event) =>
      event.type === "compaction:end" ||
      event.type === "compaction:error" ||
      event.type === "compaction:abort"
    )) {
      this.manualCompactionPending = false
    }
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
        this.applyTurn(
          update.turn,
          replayed ? (this.subscriptionReplaySource ?? "bootstrap_replay") : "live",
        )
      } else if (update.kind === "workspace_changed") {
        this.emitter.emit("workspaceChanged", {})
      }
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
    this.update((s) => ({ ...s, status: "running", errorMessage: null, isStreaming: true }))
  }

  /** @internal */
  _handleChatEnd(status: string): void {
    this.flushPatches()
    this.completeChat(status)
  }

  /** @internal */
  _handleSystemError(message: string): void {
    this.flushPatches()
    const finalMessage = isOomText(message) ? OOM_MESSAGE : message
    this.update((s) =>
      addErrorMessage(markFailed({ ...s, status: "failed", errorMessage: finalMessage, isStreaming: false }), finalMessage),
    )
    this.recentChatEndAt = Date.now()
    this.emitter.emit("error", { message: finalMessage })
  }

  /** @internal */
  _handleTaskUpdated(tasks: unknown[]): void {
    this.emitter.emit("taskListUpdated", { tasks })
  }

  /** @internal */
  _handleWorkspaceFilesChanged(filePath?: string): void {
    this.emitter.emit("workspaceChanged", { filePath })
  }

  /** @internal */
  _handleSessionUpdated(data: {
    intent?: string
    status?: SessionStatus
    model?: string | null
    bound_skill_id?: string | null
    replay_state?: Record<string, unknown> | null
  }): void {
    if (data.status) {
      this.update((s) => ({ ...s, status: data.status ?? s.status }))
    }
    if (data.replay_state !== undefined) {
      const replay = toReplaySnapshot(data.replay_state as ReplayState | null)
      this.update((s) => ({ ...s, replay }))
    }
    this.emitter.emit("sessionUpdated", {
      intent: data.intent,
      status: data.status,
      model: data.model,
      boundSkillId: data.bound_skill_id,
      replayState: data.replay_state,
    })
  }

  /** @internal */
  _handleRewind(checkpointId: string): void {
    this.timelineEpoch += 1
    this.invalidateOlderPaging()
    this.update((s) => ({
      ...s,
      mode: null,
      errorMessage: null,
      nextBefore: null,
      loadingOlder: false,
    }))
    void this.replaceFromHistory()
    this.emitter.emit("rewind", { checkpointId })
  }

  /** @internal */
  _handleReplayMismatch(data: { actual_message?: string; expected_message?: string }): void {
    const message = this.pendingReplayMessage ?? data.actual_message ?? ""
    const mode = this.pendingReplayMode
    const kbIds = this.pendingReplayKbIds
    this.pendingReplayMessage = null
    this.pendingReplayMode = undefined
    this.pendingReplayKbIds = undefined
    const respond = (decision: "keep_replay" | "continue_replay") => {
      void this.runtime
        .emitWithAck(
          "chat:send",
          {
            session_id: this.sessionId,
            message,
            mode,
            replay_decision: decision,
            kb_ids: kbIds && kbIds.length > 0 ? kbIds : undefined,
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
  _handleArtifact(event: AgentSessionEvents["artifact"]): void {
    this.emitter.emit("artifact", event)
  }

  /** @internal 加入房间的应答里带 is_running，据此校准流式状态。 */
  _applyRunningState(isRunning: boolean, liveRevisionAtJoin = this.liveRevision): void {
    if (isRunning) {
      this.update((s) => ({ ...s, status: "running", isStreaming: true }))
    } else if (this.state.isStreaming) {
      this.update((s) => ({ ...s, isStreaming: false }))
      void this.replaceFromHistory({ liveRevisionAtStart: liveRevisionAtJoin })
    }
  }

  // ---------------------------------------------------------------- 内部实现

  private markRunningIfIdle(): void {
    if (!this.state.isStreaming) {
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
  }

  private completeChat(status: string): void {
    this.finishStreaming(status)
    this.recentChatEndAt = Date.now()
    void this.replaceFromHistory()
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
        const key = buildToolUiCardKey(block.tool_call_id, resolved.type, resolved.content)
        const fingerprint = JSON.stringify([resolved.content, ui.mcpApp?.sourceId])
        if (this.deliveredToolPreviews.get(key) === fingerprint) continue
        this.deliveredToolPreviews.set(key, fingerprint)
        this.emitter.emit("toolPreview", {
          toolCallId: block.tool_call_id,
          type: resolved.type,
          content: resolved.content,
          title: ui.title ?? "工具预览",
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

  private replaceFromHistory(options: {
    suppressErrors?: boolean
    liveRevisionAtStart?: number
    modeRevisionAtStart?: number
  } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const operationEpoch = this.timelineEpoch
    const liveRevisionAtStart = options.liveRevisionAtStart ?? this.liveRevision
    const modeRevisionAtStart = options.modeRevisionAtStart ?? this.modeRevision
    // Invalidate immediately so the current window cannot accept a late
    // older page while this replacement waits in the queue, and release its
    // dedupe ownership before a repaired cursor can become visible.
    this.invalidateOlderPaging()
    this.replaceInFlight += 1
    const operation = async () => {
      let previousNextBefore: string | null = null
      try {
        if (this.disposed || operationEpoch !== this.timelineEpoch) return
        // A previous queued replace may have committed after this replace was
        // requested. Re-establish the boundary when this operation actually
        // starts so its window cannot leak an older request into this one.
        this.invalidateOlderPaging()
        previousNextBefore = this.state.nextBefore
        this.update((state) => ({ ...state, nextBefore: null, loadingOlder: false }))
        const page = await this.runtime.fetchTurnsPage(this.sessionId)
        if (this.disposed || operationEpoch !== this.timelineEpoch) return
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
      } catch (error) {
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

    const join = this.runtime
      .emitWithAck(
        "session:subscribe",
        {
          session_id: this.sessionId,
          event_format: "raw",
          resume: true,
        },
        5_000,
      )
      .then((response) => {
        if (response && response.ok === false) {
          throw new Error(
            typeof response.message === "string" && response.message
              ? response.message
              : "Session subscription failed",
          )
        }
        this.joined = true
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
