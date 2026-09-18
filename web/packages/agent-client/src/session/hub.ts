import type { BladeClient } from "../blade-client"
import type { PatchEnvelope, TurnProjection } from "../schemas/projection"
import { AuthBusyReconnect } from "../shared/auth-busy"
import { acknowledgeTurnEvents, type RawEvent } from "../shared/projection"
import { AgentSession, type SessionRuntime } from "./agent-session"
import type { ConnectionStatus } from "./state"

const BACKGROUND_STATUSES = [
  "starting",
  "running",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
  "lost",
] as const

type BackgroundStatus = (typeof BACKGROUND_STATUSES)[number]

/** Keep an unknown status honest instead of guessing success. */
function normalizeBackgroundStatus(value: unknown): BackgroundStatus {
  return (BACKGROUND_STATUSES as readonly string[]).includes(value as string)
    ? (value as BackgroundStatus)
    : "running"
}

type BackgroundTaskEvent = {
  id?: string
  task_id?: string
  command?: string
  description?: string
  status?: string
  failure_reason?: string | null
  exit_code?: number | null
  elapsed_seconds?: number
  output_lines_count?: number
  output_preview?: string[]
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

  constructor(client: BladeClient) {
    this.client = client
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
    const session = new AgentSession(sessionId, this.runtimeFor(), this.connection)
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
    this.authBusyReconnect.cancel()
    const socket = this.client.socket()
    socket.disconnect()
    this.setConnection("connecting")
    socket.connect()
  }

  /** 断开连接（不清理 session 实例）。 */
  disconnect(): void {
    this.authBusyReconnect.cancel()
    this.client.socket().disconnect()
    this.setConnection("disconnected")
  }

  /** 清理当前身份下缓存的全部会话，避免切换登录身份后复用旧快照。 */
  disposeAll(): void {
    this.authBusyReconnect.cancel()
    this.bootstrapPending.clear()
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
    if (this.sessions.size === 0) return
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
      emitWithAck: (event, data, timeoutMs) =>
        new Promise((resolve, reject) => {
          // biome-ignore lint/suspicious/noExplicitAny: 泛化 emit，事件名由调用方保证
          ;(this.client.socket() as any)
            .timeout(timeoutMs)
            .emit(event, data, (err: Error | null, response?: Record<string, unknown>) => {
              if (err) {
                reject(err)
                return
              }
              resolve(response)
            })
        }),
      ensureConnected: () => this.ensureConnected(),
      fetchTurnsPage: (sessionId, query, init) =>
        this.client.sessions.getSessionTurnsPage(sessionId, query, init),
      fetchTurnIndex: (sessionId) => this.client.sessions.getSessionTurnIndex(sessionId),
      fetchCommands: (sessionId) => this.client.sessions.getSessionTurnCommands(sessionId),
      fetchSessionInfo: (sessionId) => this.client.sessions.getSession(sessionId),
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
    if (this.sessions.size === 0) {
      this.authBusyReconnect.cancel()
    }
    // biome-ignore lint/suspicious/noExplicitAny: session:unsubscribe 是后端自定义事件
    ;(this.client.socket() as any).emit("session:unsubscribe", { session_id: session.sessionId })
    return true
  }

  /** 不管还有几方持有都立即释放（启动失败、切换身份）。 */
  private forceRelease(session: AgentSession): void {
    this.holdCounts.delete(session.sessionId)
    session.dispose()
    if (this.sessions.size === 0) {
      this.authBusyReconnect.cancel()
    }
  }

  private ensureConnected(): void {
    const socket = this.client.socket()
    if (socket.connected || socket.active || this.authBusyReconnect.pending) return
    this.setConnection("connecting")
    socket.connect()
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
    })
    socket.on("connect_error", (error: unknown) => {
      this.setConnection("disconnected")
      if (this.sessions.size === 0) {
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
        for (const session of this.route(data.session_id)) {
          session._handleTurnEvents(data.events ?? [], data.replayed === true)
        }
      },
    )
    socket.on("chat:start", (data?: { session_id?: string }) => {
      for (const session of this.route(data?.session_id)) session._handleChatStart()
    })
    socket.on("chat:end", (data?: { status?: string; session_id?: string }) => {
      for (const session of this.route(data?.session_id)) {
        session._handleChatEnd(data?.status ?? "completed")
      }
    })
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
      (data: { session_id?: string; file_path?: string }) => {
        for (const session of this.route(data.session_id)) {
          session._handleWorkspaceFilesChanged(data.file_path)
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
            const taskId =
              typeof task.id === "string"
                ? task.id
                : typeof task.task_id === "string"
                  ? task.task_id
                  : ""
            if (!taskId) continue
            session._handleBackgroundTask({
              id: taskId,
              command: typeof task.command === "string" ? task.command : "",
              description: typeof task.description === "string" ? task.description : undefined,
              // Pass the server's status through unchanged. Collapsing it here
              // made subscribers see a successful-looking "done" for tasks the
              // REST API correctly reported as cancelled or lost.
              status: normalizeBackgroundStatus(task.status),
              failureReason:
                typeof task.failure_reason === "string" ? task.failure_reason : undefined,
              exitCode:
                typeof task.exit_code === "number" || task.exit_code === null
                  ? task.exit_code
                  : undefined,
              elapsedSeconds: typeof task.elapsed_seconds === "number" ? task.elapsed_seconds : 0,
              output:
                Array.isArray(task.output_preview) && task.output_preview.length > 0
                  ? task.output_preview.join("\n")
                  : undefined,
            })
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
