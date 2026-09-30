import { completedBackgroundTask, type BackgroundTaskEvent } from "./background"
import { LogCursor } from "./log-cursor"
import type { BladeClient } from "../blade-client"
import type { PatchEnvelope, TurnProjection } from "../schemas/projection"
import { AuthBusyReconnect } from "../shared/auth-busy"
import { acknowledgeTurnEvents, type RawEvent } from "../shared/projection"
import { AgentSession, type ChatEndPayload, type SessionDetailSnapshot, type SessionRuntime } from "./agent-session"
import { Emitter } from "./events"
import type { ConnectionStatus } from "./state"

/**
 * Hub 级事件：服务端推送的会话运行状态，**不论这个会话有没有 AgentSession 实例**都会触发
 * （完整订阅的会话，以及 `watchStatus` 登记的状态订阅会话）。适合维护会话列表、发任务通知；
 * 会话内部的状态请用 AgentSession。
 */
export interface SessionHubEvents {
  /** 一轮运行开始（chat:start）。 */
  runStarted: { sessionId: string }
  /** 一轮运行结束（chat:end）。`replayed` 为 true 表示订阅时服务端重发的旧终态，不是新完成。 */
  runEnded: {
    sessionId: string
    /** 服务端给的终态原文；缺省时按 completed 处理会话状态，但不要当作「新完成」。 */
    status?: string
    queued: boolean
    replayed: boolean
    chatRunId?: string
  }
  /** 运行错误（system:error）。 */
  runError: { sessionId: string; message: string; code?: string }
  /** 会话属性被服务端更新（session:updated），`data` 是载荷原文。 */
  sessionUpdated: { sessionId: string; data: Record<string, unknown> }
}

export interface SessionHubOptions {
  /**
   * 进入会话 / 重连时是否拉取历史指令（`GET /turns/commands`）补投给 onCommand。默认 true。
   * 不消费历史指令的宿主可以关掉，省一次请求。
   */
  restoreHistoricalCommands: boolean
  /** 覆盖会话详情的取数（宿主用自己的缓存去重）。缺省调 `client.sessions.getSession`。 */
  fetchSessionInfo?: (sessionId: string, options: { fresh: boolean }) => Promise<SessionDetailSnapshot>
}

export interface SessionConnectOptions {
  /**
   * 在会话进入事件路由后、历史加载与房间订阅开始前同步执行。
   * 适合安装不能漏掉 bootstrap 回放事件的监听器。
   */
  setup?: (session: AgentSession) => void
}

/**
 * 每个 BladeClient 一个：管理一条 Socket.IO 连接，按 session_id 把事件
 * 路由给各 AgentSession 实例。多会话共享连接、状态互不干扰。
 */
export class SessionHub {
  private readonly client: BladeClient
  private readonly sessions = new Map<string, AgentSession>()
  private readonly bootstrapPending = new Map<string, Promise<AgentSession>>()
  /** 每个会话当前有多少方持有（connect 一次 +1，dispose 一次 -1）。 */
  private readonly holdCounts = new Map<string, number>()
  private connection: ConnectionStatus = "disconnected"
  private readonly connectionListeners = new Set<(status: ConnectionStatus) => void>()
  private bound = false
  private hasConnected = false
  private readonly authBusyReconnect = new AuthBusyReconnect()
  private readonly hubEmitter = new Emitter<SessionHubEvents>()
  private options: SessionHubOptions = { restoreHistoricalCommands: true }
  /** token 订阅偏好（第一方 Web 精简模式）；null 表示不设置，订阅时不带字段。 */
  private streamTokens: boolean | null = null
  /** 状态订阅（mode: "status"）的持有计数。 */
  private readonly statusWatchCounts = new Map<string, number>()
  private readonly statusLogCursors = new Map<string, LogCursor>()
  private readonly replayPlaybackIds = new Map<string, string>()
  /** 启动连接门控：扣住期间只登记「需要连接」，放开后连一次。 */
  private connectionHeld = false
  private connectDeferred = false
  /**
   * 宿主显式要过连接（ensureConnected / reconnect，例如只收产品事件的页面）。有会话、状态订阅或这个需求时，
   * 鉴权忙碌的临时拒绝都要按服务端建议重试，否则连接会一直停在断开，直到别的动作碰巧重连。
   */
  private connectionDemanded = false


  constructor(client: BladeClient) {
    this.client = client
  }

  /** 调整 Hub 行为（见 SessionHubOptions）。只影响之后创建的会话实例。 */
  configure(options: Partial<SessionHubOptions>): void {
    this.options = { ...this.options, ...options }
  }

  /** 监听 Hub 级事件（见 SessionHubEvents）。返回取消函数。 */
  on<K extends keyof SessionHubEvents>(
    name: K,
    handler: (event: SessionHubEvents[K]) => void,
  ): () => void {
    return this.hubEmitter.on(name, handler)
  }

  /**
   * @internal 第一方 Web 的精简模式传输优化：订阅时是否要 token 级事件。
   * 空闲会话立即重订阅，运行中的会话等这一轮结束。
   */
  setStreamTokens(enabled: boolean): void {
    if (this.streamTokens === enabled) return
    this.streamTokens = enabled
    for (const session of this.sessions.values()) session._setStreamTokens(enabled)
  }

  /**
   * 只订阅一个会话的运行状态（chat:start / chat:end / session:updated / system:error），
   * 不加载历史、不收回合内容。用于后台会话的列表状态与完成通知。引用计数：返回的函数归还一份。
   * 事件经 Hub 级事件（`on("runEnded")` 等）送达。
   */
  watchStatus(sessionId: string): () => void {
    const count = this.statusWatchCounts.get(sessionId) ?? 0
    this.statusWatchCounts.set(sessionId, count + 1)
    if (count === 0) {
      this.ensureBound()
      this.ensureConnected()
      // 已经完整订阅的会话本来就收得到这些事件；完整订阅释放时再补状态订阅（见 release）。
      if (!this.sessions.has(sessionId)) this.emitStatusSubscribe([sessionId])
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.statusWatchCounts.get(sessionId) ?? 0) - 1
      if (remaining > 0) {
        this.statusWatchCounts.set(sessionId, remaining)
        return
      }
      this.statusWatchCounts.delete(sessionId)
      this.statusLogCursors.delete(sessionId)
      if (!this.sessions.has(sessionId)) {
        // biome-ignore lint/suspicious/noExplicitAny: session:unsubscribe 是后端自定义事件
        ;(this.client.socket() as any).emit("session:unsubscribe", { session_id: sessionId })
      }
    }
  }

  /**
   * 启动连接门控：身份确认前扣住连接，`ensureConnected` 只登记需求；`releaseConnection` 后连一次。
   * 避免用旧凭证连一次、身份确认后又重连一次。不调用则不受影响。
   */
  holdConnection(): void {
    this.connectionHeld = true
  }

  /**
   * 放开门控。扣住期间登记过连接需求时连一次；`connect: false`（例如身份确认后发现没有登录）只放开、
   * 丢掉登记的需求，之后的 ensureConnected / reconnect 照常生效。
   */
  releaseConnection(options: { connect?: boolean } = {}): void {
    if (!this.connectionHeld) return
    this.connectionHeld = false
    const deferred = this.connectDeferred
    this.connectDeferred = false
    if (deferred && options.connect !== false) this.ensureConnected()
  }

  /** 需要实时连接（例如只订阅产品事件、还没有会话时）。已连接或连接中时什么都不做。 */
  ensureConnected(): void {
    this.connectionDemanded = true
    this.ensureBound()
    if (this.connectionHeld) {
      this.connectDeferred = true
      return
    }
    const socket = this.client.socket()
    if (socket.connected || socket.active || this.authBusyReconnect.pending) return
    this.setConnection("connecting")
    socket.connect()
  }

  /** 当前 Socket.IO 连接状态。 */
  getConnection(): ConnectionStatus {
    return this.connection
  }

  /** 订阅连接状态变化。 */
  onConnectionChange(listener: (status: ConnectionStatus) => void): () => void {
    this.connectionListeners.add(listener)
    return () => {
      this.connectionListeners.delete(listener)
    }
  }

  /**
   * 取得（或复用）一个会话的 AgentSession，并完成历史加载 + 房间订阅。
   *
   * 每次调用都算一份持有，调用方用完必须 `dispose()` 归还。复用同一实例时
   * 只有最后一份归还才退订房间——否则 StrictMode 双跑、路由抖动这类"连两次
   * 只释放一次"的场景会把仍在用的会话退订掉，之后所有 turn/chat 事件静默丢失。
   */
  async connect(sessionId: string, options: SessionConnectOptions = {}): Promise<AgentSession> {
    const existing = this.sessions.get(sessionId)
    if (existing && !existing.isDisposed) {
      this.hold(sessionId)
      try {
        options.setup?.(existing)
      } catch (error) {
        // setup 属于本次持有；失败只归还这一份，不影响其它使用方。
        existing.dispose()
        throw error
      }
      return this.bootstrapPending.get(sessionId) ?? existing
    }
    this.ensureBound()
    const session = new AgentSession(sessionId, this.runtimeFor(), this.connection, {
      streamTokens: this.streamTokens,
    })
    this.sessions.set(sessionId, session)
    this.hold(sessionId)
    try {
      options.setup?.(session)
    } catch (error) {
      session.dispose()
      throw error
    }
    this.ensureConnected()
    const bootstrap = session._bootstrap().then(() => session)
    this.bootstrapPending.set(sessionId, bootstrap)
    try {
      return await bootstrap
    } catch (error) {
      // 启动失败的会话不留给任何人，连同其它在途持有一起清掉
      this.forceRelease(session)
      throw error
    } finally {
      if (this.bootstrapPending.get(sessionId) === bootstrap) {
        this.bootstrapPending.delete(sessionId)
      }
    }
  }

  /** 已有实例则返回，不触发网络请求。 */
  peek(sessionId: string): AgentSession | undefined {
    if (this.bootstrapPending.has(sessionId)) return undefined
    const session = this.sessions.get(sessionId)
    return session && !session.isDisposed ? session : undefined
  }

  /** 手动重连（例如登录态变化后）。 */
  reconnect(): void {
    // 登录态可能早于首个 AgentSession 初始化；必须先绑定连接监听，
    // 否则 connect 事件会在 hub 尚未监听时丢失，状态永久停在 connecting。
    this.ensureBound()
    this.connectionDemanded = true
    this.authBusyReconnect.cancel()
    const socket = this.client.socket()
    socket.disconnect()
    if (this.connectionHeld) {
      this.connectDeferred = true
      this.setConnection("disconnected")
      return
    }
    this.setConnection("connecting")
    socket.connect()
  }

  /** 断开连接（不清理 session 实例）。 */
  disconnect(): void {
    this.connectionDemanded = false
    this.authBusyReconnect.cancel()
    this.client.socket().disconnect()
    this.setConnection("disconnected")
  }

  /** 清理当前身份下缓存的全部会话，避免切换登录身份后复用旧快照。 */
  disposeAll(): void {
    this.authBusyReconnect.cancel()
    this.bootstrapPending.clear()
    // 状态订阅与其续传游标同样属于旧身份
    this.statusWatchCounts.clear()
    this.statusLogCursors.clear()
    for (const session of [...this.sessions.values()]) {
      // 换身份后旧会话一律作废，不看还有几方持有
      this.forceRelease(session)
    }
  }

  /**
   * @internal 底层 socket 被换掉时由 BladeClient 调用（如 setBaseUrl）。
   * 事件监听器绑在旧 socket 实例上，换新实例后必须重绑，否则所有
   * turn:* / chat:* 事件都会静默丢弃。
   */
  _handleSocketReplaced(): void {
    this.authBusyReconnect.cancel()
    this.bound = false
    this.setConnection("disconnected")
    if (!this.needsConnection()) return
    // 已有会话：在新 socket 上重建监听；连接成功事件会重新加入房间并补数
    this.ensureBound()
    this.ensureConnected()
  }

  private runtimeFor(): SessionRuntime {
    return {
      emitEvent: (event, data) => {
        // biome-ignore lint/suspicious/noExplicitAny: 泛化 emit，事件名由调用方保证
        ;(this.client.socket() as any).emit(event, data)
      },
      emitWithAck: (event, data, timeoutMs) => this.client.requestCommand(event, data as Record<string, unknown>, timeoutMs),
      ensureConnected: () => this.ensureConnected(),
      fetchTurnsPage: (sessionId, query, init) =>
        this.client.sessions.getSessionTurnsPage(sessionId, query, init),
      fetchTurnIndex: (sessionId) => this.client.sessions.getSessionTurnIndex(sessionId),
      fetchCommands: (sessionId) =>
        this.options.restoreHistoricalCommands
          ? this.client.sessions.getSessionTurnCommands(sessionId)
          : Promise.resolve([]),
      fetchSessionInfo: (sessionId, options) =>
        this.options.fetchSessionInfo
          ? this.options.fetchSessionInfo(sessionId, { fresh: options?.fresh ?? true })
          : this.client.sessions.getSession(sessionId),
      updateReplay: (sessionId, payload) =>
        this.client.sessions
          .updateReplaySession(sessionId, payload)
          .then((result) => result.replay_state ?? null),
      listDir: (sessionId, dirPath) => this.client.sessions.listDir(sessionId, dirPath),
      countFiles: (sessionId, dirPath) => this.client.sessions.countFiles(sessionId, dirPath),
      downloadFile: (sessionId, filePath, downloadName) =>
        this.client.sessions.downloadFile(sessionId, filePath, downloadName),
      attachAppCli: (sessionId, definition) =>
        this.client.sessions.attachAppCli(sessionId, definition),
      onDispose: (session) => this.release(session),
    }
  }

  /** 记一份持有。 */
  private hold(sessionId: string): void {
    this.holdCounts.set(sessionId, (this.holdCounts.get(sessionId) ?? 0) + 1)
  }

  /**
   * 归还一份持有；还剩别的持有者时返回 false，让 AgentSession 保持可用。
   * 归零才退订房间并从路由表移除。
   */
  private release(session: AgentSession): boolean {
    const remaining = (this.holdCounts.get(session.sessionId) ?? 0) - 1
    if (remaining > 0) {
      this.holdCounts.set(session.sessionId, remaining)
      return false
    }
    this.holdCounts.delete(session.sessionId)
    if (this.sessions.get(session.sessionId) === session) {
      this.sessions.delete(session.sessionId)
    }
    if (!this.needsConnection()) {
      this.authBusyReconnect.cancel()
    }
    // biome-ignore lint/suspicious/noExplicitAny: session:unsubscribe 是后端自定义事件
    ;(this.client.socket() as any).emit("session:unsubscribe", { session_id: session.sessionId })
    // 退订会离开这个会话的所有房间（含状态房间）；仍有状态订阅时补回来。
    if (this.statusWatchCounts.has(session.sessionId)) this.emitStatusSubscribe([session.sessionId])
    else this.statusLogCursors.delete(session.sessionId)
    return true
  }

  private statusCursor(sessionId: string): LogCursor {
    let cursor = this.statusLogCursors.get(sessionId)
    if (!cursor) {
      cursor = new LogCursor()
      this.statusLogCursors.set(sessionId, cursor)
    }
    return cursor
  }

  private emitStatusSubscribe(sessionIds: string[]): void {
    if (sessionIds.length === 0) return
    // biome-ignore lint/suspicious/noExplicitAny: 后端自定义事件
    const socket = this.client.socket() as any
    const payload = (sessionId: string) => ({
      session_id: sessionId,
      mode: "status",
      ...this.statusCursor(sessionId).subscription(),
    })
    if (sessionIds.length === 1) {
      socket.emit("session:subscribe", payload(sessionIds[0]!))
      return
    }
    socket.emit("session:subscribe_batch", {
      sessions: sessionIds.map(payload),
    })
  }

  /** 不管还有几方持有都立即释放（启动失败、切换身份）。 */
  private forceRelease(session: AgentSession): void {
    this.holdCounts.delete(session.sessionId)
    session.dispose()
    if (!this.needsConnection()) {
      this.authBusyReconnect.cancel()
    }
  }

  private needsConnection(): boolean {
    return this.connectionDemanded || this.sessions.size > 0 || this.statusWatchCounts.size > 0
  }

  private setConnection(status: ConnectionStatus): void {
    if (this.connection === status) return
    this.connection = status
    for (const session of this.sessions.values()) {
      session._setConnection(status)
    }
    for (const listener of [...this.connectionListeners]) {
      try {
        listener(status)
      } catch (error) {
        console.warn("[agent-client] 连接状态回调抛出异常：", error)
      }
    }
  }

  /** 事件带 session_id 时精确路由；缺省时按当前唯一活跃会话兜底。 */
  private route(sessionId: string | null | undefined): AgentSession[] {
    if (sessionId) {
      const session = this.sessions.get(sessionId)
      return session && !session.isDisposed ? [session] : []
    }
    const active = [...this.sessions.values()].filter((session) => !session.isDisposed)
    return active.length === 1 ? active : []
  }

  private ensureBound(): void {
    if (this.bound) return
    this.bound = true
    // biome-ignore lint/suspicious/noExplicitAny: 事件桥接层统一收敛混合 payload
    const socket = this.client.socket() as any

    socket.on("connect", () => {
      this.authBusyReconnect.cancel()
      const isReconnect = this.hasConnected
      this.hasConnected = true
      this.setConnection("connected")
      if (isReconnect) {
        for (const session of this.sessions.values()) {
          void session._rejoinAfterReconnect()
          // 队列广播不会重放：断线期间错过的入队 / 编辑只能主动补一次。
          // 不放进 _rejoinAfterReconnect 的订阅串行队列，避免慢 ack 拖住重订阅。
          void session.refreshQueue()
        }
      }
      // 新连接的 sid 不在任何状态房间里：没有完整订阅的状态订阅会话一次补齐。
      this.emitStatusSubscribe(
        [...this.statusWatchCounts.keys()].filter((sessionId) => !this.sessions.has(sessionId)),
      )
    })
    socket.on("connect_error", (error: unknown) => {
      this.setConnection("disconnected")
      if (!this.needsConnection()) {
        this.authBusyReconnect.cancel()
        return
      }
      if (this.authBusyReconnect.schedule(error, () => {
        const current = this.client.socket()
        if (current !== socket || current.connected || current.active) return
        this.setConnection("connecting")
        current.connect()
      })) return
      this.authBusyReconnect.cancel()
    })
    socket.on("disconnect", () => {
      this.authBusyReconnect.cancel()
      this.setConnection("disconnected")
    })
    socket.io.on("reconnect_attempt", () => this.setConnection("reconnecting"))

    socket.on("turn:start", (data: TurnProjection & { session_id?: string }) => {
      for (const session of this.route(data.session_id)) session._handleTurnStart(data)
    })
    socket.on("turn:patch", (data: PatchEnvelope & { session_id?: string }) => {
      for (const session of this.route(data.session_id)) session._handleTurnPatch(data)
    })
    socket.on("turn:end", (data: TurnProjection & { session_id?: string }) => {
      for (const session of this.route(data.session_id)) session._handleTurnEnd(data)
    })
    socket.on(
      "turn:timing",
      (data: {
        session_id?: string
        loop_name?: string
        turn_id?: string
        first_token_delivery_ms?: number
      }) => {
        for (const session of this.route(data.session_id)) {
          session._handleTurnEvents([
            { type: "llm:first_token:delivered", payload: data },
          ])
        }
      },
    )
    socket.on(
      "turn:events",
      (
        data: { session_id?: string; events: RawEvent[]; replayed?: boolean },
        acknowledge?: () => void,
      ) => {
        acknowledgeTurnEvents(acknowledge)
        if (data.session_id && (this.statusWatchCounts.has(data.session_id) || this.sessions.has(data.session_id)) &&
          data.events?.some((event) => event.type === "log:record")) {
          const delivery = this.statusCursor(data.session_id).consume(data.events ?? [])
          for (const event of delivery.events) {
            if (event.type === "chat:start") {
              this.replayPlaybackIds.delete(data.session_id)
              this.hubEmitter.emit("runStarted", { sessionId: data.session_id })
            } else if (event.type === "chat:end") {
              this.hubEmitter.emit("runEnded", {
                sessionId: data.session_id,
                status: typeof event.payload.status === "string" ? event.payload.status : undefined,
                queued: false,
                replayed: data.replayed === true,
                ...(typeof event.payload.chat_run_id === "string" ? { chatRunId: event.payload.chat_run_id } : {}),
              })
            }
          }
        }
        if (data.session_id) {
          for (const event of data.events ?? []) {
            if (event.type === "log:retract") this.replayPlaybackIds.delete(data.session_id)
            if (event.type === "replay:state") {
              this.hubEmitter.emit("sessionUpdated", { sessionId: data.session_id, data: event.payload })
            }
            const playbackId = event.payload.playback_id
            if (typeof playbackId !== "string") continue
            if (event.type === "replay:start") {
              if (this.replayPlaybackIds.get(data.session_id) !== playbackId) {
                this.replayPlaybackIds.set(data.session_id, playbackId)
                this.hubEmitter.emit("runStarted", { sessionId: data.session_id })
              }
            } else if (event.type === "replay:end") {
              const current = this.replayPlaybackIds.get(data.session_id)
              if (current && current !== playbackId) continue
              this.replayPlaybackIds.delete(data.session_id)
              this.hubEmitter.emit("runEnded", { sessionId: data.session_id,
                status: typeof event.payload.status === "string" ? event.payload.status : "completed",
                queued: false, replayed: true })
            }
          }
        }
        for (const session of this.route(data.session_id)) {
          session._handleTurnEvents(data.events ?? [], data.replayed === true)
        }
      },
    )
    socket.on("chat:start", (data?: { session_id?: string }) => {
      for (const session of this.route(data?.session_id)) session._handleChatStart()
      if (data?.session_id) this.hubEmitter.emit("runStarted", { sessionId: data.session_id })
    })
    socket.on(
      "chat:end",
      (data?: ChatEndPayload & { session_id?: string; replayed?: boolean; chat_run_id?: string }) => {
        let stale = false
        for (const session of this.route(data?.session_id)) {
          if (!session._handleChatEnd(data ?? {})) stale = true
        }
        // 过期的排队回滚（取消的是更早的请求，当前运行还在）不是运行结束，不广播给列表状态与通知。
        if (data?.session_id && !stale) {
          this.hubEmitter.emit("runEnded", {
            sessionId: data.session_id,
            ...(typeof data.status === "string" ? { status: data.status } : {}),
            queued: data.queued === true,
            replayed: data.replayed === true,
            ...(typeof data.chat_run_id === "string" ? { chatRunId: data.chat_run_id } : {}),
          })
        }
      },
    )
    socket.on(
      "system:error",
      (data: {
        message: string
        code?: string | number | null
        session_id?: string
      }) => {
        const code = data.code == null ? undefined : String(data.code)
        for (const session of this.route(data.session_id)) {
          session._handleSystemError(data.message, code)
        }
        if (data.session_id) {
          this.hubEmitter.emit("runError", {
            sessionId: data.session_id,
            message: data.message,
            ...(code ? { code } : {}),
          })
        }
      },
    )
    // 队列广播只发给 owner 房间；快照本体就是载荷，旧 revision 由会话实例丢弃。
    socket.on("chat:queue:updated", (data: Record<string, unknown> & { session_id?: string }) => {
      for (const session of this.route(data?.session_id)) session._handleQueueUpdated(data)
    })
    socket.on(
      "system:notification",
      (data: { session_id?: string } & Record<string, unknown>) => {
        for (const session of this.route(data.session_id)) {
          session._handleSystemNotification("root", data)
        }
      },
    )
    socket.on("task:updated", (data: { tasks: unknown[]; session_id?: string }) => {
      for (const session of this.route(data.session_id)) session._handleTaskUpdated(data.tasks)
    })
    socket.on("task:synced", (data: { tasks: unknown[]; session_id?: string }) => {
      for (const session of this.route(data.session_id)) session._handleTaskUpdated(data.tasks)
    })
    socket.on(
      "workspace:files_changed",
      (data: { session_id?: string; file_path?: string; file_paths?: string[] | null }) => {
        for (const session of this.route(data.session_id)) {
          session._handleWorkspaceFilesChanged(data.file_path, data.file_paths)
        }
      },
    )
    socket.on(
      "session:updated",
      (data: {
        session_id?: string
        workspace_path?: string
        chat_group_id?: string | null
        intent?: string
        status?: import("../schemas/session").SessionStatus
        model?: string | null
        bound_skill_id?: string | null
        replay_state?: Record<string, unknown> | null
      }) => {
        for (const session of this.route(data.session_id)) {
          session._handleSessionUpdated(data)
        }
        if (data.session_id) {
          this.hubEmitter.emit("sessionUpdated", {
            sessionId: data.session_id,
            data: data as Record<string, unknown>,
          })
        }
      },
    )
    socket.on("session:rewind", (data: { checkpoint_id: string; session_id?: string }) => {
      for (const session of this.route(data.session_id)) {
        session._handleRewind(data.checkpoint_id)
      }
    })
    socket.on(
      "replay:input_mismatch",
      (data: { session_id?: string; actual_message?: string; expected_message?: string }) => {
        for (const session of this.route(data.session_id)) session._handleReplayMismatch(data)
      },
    )
    socket.on("artifact:created", (data: Record<string, unknown> & { session_id?: string }) => {
      this.routeArtifact(data, "created")
    })
    socket.on("artifact:updated", (data: Record<string, unknown> & { session_id?: string }) => {
      this.routeArtifact(data, "updated")
    })
    socket.on("bg:started", (data: BackgroundTaskEvent & { session_id?: string }) => {
      const taskId =
        typeof data.task_id === "string" ? data.task_id : typeof data.id === "string" ? data.id : ""
      if (!taskId) return
      for (const session of this.route(data.session_id)) {
        session._handleBackgroundTask({
          id: taskId,
          command: typeof data.command === "string" ? data.command : "",
          description: typeof data.description === "string" ? data.description : undefined,
          status: "running",
          elapsedSeconds: typeof data.elapsed_seconds === "number" ? data.elapsed_seconds : 0,
        })
      }
    })
    socket.on(
      "bg:tasks_completed",
      (data: { tasks?: BackgroundTaskEvent[]; session_id?: string }) => {
        for (const session of this.route(data.session_id)) {
          for (const task of data.tasks ?? []) {
            const completed = completedBackgroundTask(task)
            if (completed) session._handleBackgroundTask(completed)
          }
        }
      },
    )
  }

  private routeArtifact(
    data: Record<string, unknown> & { session_id?: string },
    kind: "created" | "updated",
  ): void {
    const filePath = typeof data.file_path === "string" ? data.file_path : ""
    if (!filePath) return
    for (const session of this.route(data.session_id)) {
      session._handleWorkspaceFilesChanged(filePath)
      session._handleArtifact({
        filePath,
        contentType: typeof data.content_type === "string" ? data.content_type : "",
        title: typeof data.title === "string" ? data.title : filePath,
        content: typeof data.content === "string" ? data.content : "",
        oldString: typeof data.old_string === "string" ? data.old_string : undefined,
        newString: typeof data.new_string === "string" ? data.new_string : undefined,
        kind,
      })
    }
  }
}
