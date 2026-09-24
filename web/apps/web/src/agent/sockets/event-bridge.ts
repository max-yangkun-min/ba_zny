/**
 * 内置 Web 的产品事件路由：只处理**非会话**的实时事件（屏幕帧、看板、群聊房间、会话新建广播、
 * 技能变化），以及把 SessionHub 的连接状态与 Hub 级运行事件翻译成界面状态（连接横幅、会话列表缓存、
 * 任务完成通知）。
 *
 * 会话事件（turn:*、chat:*、system:error、session:updated、session:rewind、task:*、artifact:*、bg:*、
 * workspace:files_changed、replay:input_mismatch、system:notification）只由 agent-client 的 SessionHub
 * 监听一次；这里**不**对它们 `socket.on`（#3060 I5）。会话内的副作用见 agent/runtime/session-effects.ts。
 */
import {
  type BladeClient,
  type ConnectionStatus,
  type PaginatedSessionsResult,
  sessionStatusFromChatEnd,
  type SessionHubEvents,
} from "@blade-hq/agent-client/internal"
import type { InfiniteData } from "@tanstack/react-query"
import { queryKeys } from "@/lib/query-keys"
import {
  getSessionQueryClient,
  invalidateChatGroupQueries,
  invalidateSessionLists,
  patchSessionCaches,
  refreshSessionListsFetchedBefore,
  rememberCreatedSessionListRefresh,
  upsertSessionDetail,
} from "../runtime/session-cache"
import { sessionRegistry } from "../runtime/session-registry"
import type { SessionInfo, SessionStatus } from "../schemas/session"
import { useAuthStore } from "../stores/auth-store"
import { useConnectionStore } from "../stores/connection-store"
import { useSessionStore } from "../stores/session-store"
import { useUiStore } from "../stores/ui-store"
import { isSocketConnectionHeld, onSocketConnectionReleased } from "./startup-connection-gate"
import { setAgentSocket, agentSocket } from "./socket-state"
import {
  loadTaskNotificationPrefs,
  notifyTaskEvent,
  setTaskNotificationIdentity,
  type TaskNotifyKind,
} from "./task-notification"

type CaptureFrameEvent = {
  type?: "daemon:capture_frame"
  stream_id?: string
  session_id?: string
  seq?: number
  timestamp?: number
  mime?: string
  width?: number
  height?: number
  data_base64?: string
}

type CaptureStoppedEvent = {
  type?: "daemon:capture_stopped"
  stream_id?: string
  session_id?: string
  reason?: string
}

type AgentBoardBoardTaskChangedEvent = {
  // biome-ignore lint/suspicious/noExplicitAny: app code validates project-specific payloads.
  [key: string]: any
}

type AgentBoardFileOpEvent = {
  project_id: number
  session_id: string
  tool_call_id?: string | null
  action: string
  file_path: string
  description?: string | null
  content_preview?: string | null
  final_content?: string | null
  content_delta?: boolean | null
  is_final?: boolean | null
  created_at: string
}

/** session:updated 载荷（Hub 级事件原文加上 session_id），看板等不在列表里的会话由页面自己消费。 */
export type SessionUpdatedEvent = {
  session_id?: string
  intent?: string
  status?: string
  model?: string | null
  bound_skill_id?: string | null
  replay_state?: Record<string, unknown> | null
  chat_group_id?: string | null
  project_id?: number
  project_name?: string
  workspace_path?: string
}

const captureFrameCache = new Map<string, CaptureFrameEvent>()

export function getCaptureFrame(streamId: string): CaptureFrameEvent | null {
  return captureFrameCache.get(streamId) ?? null
}

/** 已经据此失效过会话列表的看板任务会话，避免每次卡片状态变化都重拉。 */
const seenBoardTaskSessions = new Set<string>()

function hasAuthenticatedSession(client: BladeClient) {
  const token = client.options.token
  const resolved = typeof token === "function" ? token() : token
  if (typeof resolved === "string" && resolved.trim() !== "") return true
  const { token: storedToken, socketAuthToken, user } = useAuthStore.getState()
  const hasValue = (value: string | null | undefined) => typeof value === "string" && value.trim() !== ""
  return Boolean(hasValue(storedToken) || hasValue(socketAuthToken) || user)
}

/**
 * 新会话广播带完整会话对象（与列表项同形）时直接插进已加载的列表首页，不回拉；
 * 判断不了它属于哪些列表时（缺模板信息）退回失效。
 */
function insertCreatedSession(session: SessionInfo): boolean {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return true
  const templateId = session.template_id
  if (typeof templateId !== "string") return false
  const isDefault = templateId.startsWith("default")
  const insert = (data: InfiniteData<PaginatedSessionsResult> | undefined) => {
    const first = data?.pages?.[0]
    if (!data || !first) return data
    if (data.pages.some((page) => page.items.some((item) => item.id === session.id))) return data
    return {
      ...data,
      pages: [{ ...first, items: [session, ...first.items], total: first.total + 1 }, ...data.pages.slice(1)],
    }
  }
  if (isDefault) {
    queryClient.setQueriesData<InfiniteData<PaginatedSessionsResult>>(
      { queryKey: queryKeys.sessions.homeSidebar() },
      insert,
    )
    if (!session.chat_group_id) {
      queryClient.setQueriesData<InfiniteData<PaginatedSessionsResult>>(
        { queryKey: queryKeys.sessions.mobileDrawer() },
        insert,
      )
    }
  }
  if (session.chat_group_id) {
    queryClient.setQueriesData<InfiniteData<PaginatedSessionsResult>>(
      { queryKey: queryKeys.chatGroups.sessions(session.chat_group_id) },
      insert,
    )
    // 分组的会话计数变了
    invalidateChatGroupQueries()
  }
  return true
}

/** Hub 级 session:updated → 会话缓存。只改写已知字段，不回拉详情。 */
function applySessionUpdated(event: SessionHubEvents["sessionUpdated"]) {
  const data = event.data as SessionUpdatedEvent
  const patch: Partial<SessionInfo> = {}
  if ("chat_group_id" in data) patch.chat_group_id = data.chat_group_id
  if (typeof data.intent === "string") patch.intent = data.intent
  if (data.status) patch.status = data.status as SessionStatus
  if ("model" in data) patch.model = data.model
  if ("bound_skill_id" in data) patch.bound_skill_id = data.bound_skill_id
  if ("replay_state" in data) patch.replay_state = data.replay_state as SessionInfo["replay_state"]
  if (typeof data.workspace_path === "string") patch.workspace_path = data.workspace_path
  if (Object.keys(patch).length > 0) patchSessionCaches(event.sessionId, patch)
  if ("bound_skill_id" in data) {
    // 绑定技能后详情里的 primary_skill_snapshot 从 null 变成技能快照，事件里没有，需要重取一次。
    void getSessionQueryClient()?.invalidateQueries({ queryKey: queryKeys.sessions.detail(event.sessionId) })
  }
}

function mirrorConnection(status: ConnectionStatus) {
  const store = useConnectionStore.getState()
  if (status === "connected") store.markConnected()
  else if (status === "connecting" || status === "reconnecting") store.markConnecting()
  else store.markDisconnected()
}

export class AppEventRouter {
  // biome-ignore lint/suspicious/noExplicitAny: socket.io listeners are event-specific and forwarded transparently.
  private readonly socket: any
  private readonly boardProjectRefCounts = new Map<number, number>()
  private readonly chatRoomRefCounts = new Map<string, number>()
  private readonly sessionUpdatedListeners = new Set<(data: SessionUpdatedEvent) => void>()
  private readonly sessionCreatedListeners = new Set<(session: SessionInfo | undefined) => void>()
  private readonly detachers: Array<() => void> = []
  private wasConnected = false
  /** 这一次连接尝试开始的时间：握手期间取完的列表不需要补拉（窗口只有握手那几十毫秒）。 */
  private connectAttemptStartedAt = Date.now()

  constructor(private readonly client: BladeClient) {
    this.socket = client.socket()
    const hub = client.hub
    if (isSocketConnectionHeld()) {
      hub.holdConnection()
      this.detachers.push(onSocketConnectionReleased(() => {
        this.syncNotificationIdentity()
        // 身份确认后才决定连不连：没有登录就只放开门控，不用旧凭证去连。
        hub.releaseConnection({ connect: hasAuthenticatedSession(client) })
      }))
    }
    this.bindProductEvents()
    this.detachers.push(
      hub.onConnectionChange((status) => this.handleConnectionChange(status)),
      hub.on("runStarted", ({ sessionId }) => patchSessionCaches(sessionId, { status: "running" })),
      hub.on("runEnded", (event) => this.handleRunEnded(event)),
      hub.on("runError", ({ sessionId }) => patchSessionCaches(sessionId, { status: "failed" })),
      hub.on("sessionUpdated", (event) => {
        applySessionUpdated(event)
        const payload = { ...(event.data as SessionUpdatedEvent), session_id: event.sessionId }
        for (const listener of [...this.sessionUpdatedListeners]) listener(payload)
      }),
      useAuthStore.subscribe((state, previous) => {
        if (state.user?.id !== previous.user?.id) this.syncNotificationIdentity()
      }),
    )
    this.syncNotificationIdentity()
    mirrorConnection(hub.getConnection())
    if (hasAuthenticatedSession(client)) {
      hub.ensureConnected()
    } else {
      useConnectionStore.getState().markDisconnected()
    }
  }

  private syncNotificationIdentity() {
    if (isSocketConnectionHeld()) return
    const userId = useAuthStore.getState().user?.id
    // Extension hosts own authentication outside auth-store and rebuild this router on
    // logout/server changes. The router is their identity boundary.
    setTaskNotificationIdentity(hasAuthenticatedSession(this.client) ? (userId ?? this) : null)
    void loadTaskNotificationPrefs()
  }

  private handleConnectionChange(status: ConnectionStatus) {
    mirrorConnection(status)
    if (status !== "connected") {
      if (status === "disconnected") this.wasConnected = false
      else this.connectAttemptStartedAt = Date.now()
      return
    }
    if (this.wasConnected) return
    this.wasConnected = true
    // 首次连接与重连都补拉连接窗口内可能漏掉的新会话：只刷新在这次连接尝试开始之前就已取完的分页列表，
    // 不拉全量；握手期间才返回的列表已经足够新，再拉一次只是重复请求。
    refreshSessionListsFetchedBefore(this.connectAttemptStartedAt)
    // 新连接的 sid 不在任何看板项目 / 群聊房间里：仍被页面订阅的重新加入。
    for (const projectId of this.boardProjectRefCounts.keys()) {
      this.socket.emit(
        "agent-board:project:subscribe",
        { project_id: projectId },
        (response: { ok?: boolean }) => {
          if (!response?.ok) return
          // 入房间后补取断线期间的变更，后续更新由房间事件继续同步。
          const queryClient = getSessionQueryClient()
          void queryClient?.invalidateQueries({ queryKey: ["agent-board", "project", String(projectId)] })
          void queryClient?.invalidateQueries({ queryKey: ["agent-board", "projects"] })
        },
      )
    }
    for (const roomId of this.chatRoomRefCounts.keys()) {
      this.socket.emit("room:subscribe", { room_id: roomId })
    }
  }

  private handleRunEnded(event: SessionHubEvents["runEnded"]) {
    patchSessionCaches(event.sessionId, { status: sessionStatusFromChatEnd(event.status ?? "completed") })
    // 只有主运行的两种需要用户处理的终态才通知；排队确认与订阅时重发的旧终态不是新完成。
    const kind: TaskNotifyKind | null =
      event.status === "paused" ? "waiting_input" : event.status === "completed" ? "completed" : null
    if (kind && !event.queued && !event.replayed) {
      notifyTaskEvent({
        sessionId: event.sessionId,
        kind,
        dedupeKey: event.chatRunId ? `chat:end:${event.sessionId}:${event.chatRunId}` : undefined,
      })
    }
  }

  private bindProductEvents() {
    const s = this.socket
    const on = (event: string, handler: (...args: never[]) => void) => {
      s.on(event, handler)
      this.detachers.push(() => s.off(event, handler))
    }

    on("daemon:capture_frame", (data: CaptureFrameEvent) => {
      const sessionId = data.session_id
      const streamId = typeof data.stream_id === "string" ? data.stream_id : ""
      if (!sessionId || !streamId || sessionId !== useSessionStore.getState().activeSessionId) return
      captureFrameCache.set(streamId, data)
      useUiStore.getState().upsertArtifact(
        {
          type: "capture",
          content: streamId,
          title: `运行窗口捕获 ${streamId.slice(-6)}`,
          key: `capture:${streamId}`,
          revision: typeof data.seq === "number" ? data.seq : Date.now(),
        },
        { reveal: false, activate: false },
      )
    })

    on("daemon:capture_stopped", (data: CaptureStoppedEvent) => {
      const streamId = typeof data.stream_id === "string" ? data.stream_id : ""
      if (streamId) captureFrameCache.delete(streamId)
    })

    // 用户级广播，可能来自另一个浏览器或设备。载荷带会话对象时直接写缓存；本地刚建的会话由创建
    // 入口登记（见 session-cache.registerSessionInCaches），这里记下「已由广播刷新」避免再失效一次。
    on("session:created", (data: { session_id?: string; session?: SessionInfo }) => {
      if (!data.session_id) return
      rememberCreatedSessionListRefresh(data.session_id)
      const created = data.session && data.session.id === data.session_id ? data.session : undefined
      for (const listener of [...this.sessionCreatedListeners]) listener(created)
      if (data.session && data.session.id === data.session_id) {
        upsertSessionDetail(data.session)
        if (insertCreatedSession(data.session)) return
      }
      invalidateSessionLists()
    })

    // 派看板任务会连带建一条会话，而卡片变化事件是这条会话出现的唯一实时信号：项目会话列表没有轮询，
    // 不失效它的话新任务要刷新才会出现在左侧对话列表里。只在第一次见到某条会话时失效。
    on("agent-board:board-task:changed", (data: AgentBoardBoardTaskChangedEvent) => {
      const projectId = data?.project_id
      const sessionId = data?.task?.session_id
      if (!projectId || !sessionId) return
      const seenKey = `${projectId}:${sessionId}`
      if (seenBoardTaskSessions.has(seenKey)) return
      seenBoardTaskSessions.add(seenKey)
      void getSessionQueryClient()
        ?.invalidateQueries({ queryKey: queryKeys.agentBoard.projectSessions(projectId) })
        .catch(() => undefined)
    })

    on("skills:changed", (data?: { session_id?: string }) => {
      const sessionId = data?.session_id
      if (!sessionId) return
      const queryClient = getSessionQueryClient()
      void queryClient?.invalidateQueries({ queryKey: ["skill-stats", sessionId] })
      void queryClient?.invalidateQueries({ queryKey: ["session-skills", sessionId] })
    })
  }

  /** 需要实时连接（看板、群聊页面在没有会话时也要收事件）。 */
  private ensureConnected() {
    if (!hasAuthenticatedSession(this.client)) return
    this.client.hub.ensureConnected()
  }

  /**
   * 只要一个会话的运行状态（列表状态、完成通知），不加载内容。用于看板卡片、后台建出的会话等。
   * 一直保持到换身份。
   */
  watchSessionStatus(sessionId: string) {
    sessionRegistry.watchStatus(sessionId)
  }

  subscribeAgentBoardProject(projectId: string | number) {
    this.ensureConnected()
    const id = Number(projectId)
    const prev = this.boardProjectRefCounts.get(id) ?? 0
    this.boardProjectRefCounts.set(id, prev + 1)
    if (prev === 0) this.socket.emit("agent-board:project:subscribe", { project_id: id })
  }

  unsubscribeAgentBoardProject(projectId: string | number) {
    const id = Number(projectId)
    const prev = this.boardProjectRefCounts.get(id) ?? 0
    if (prev <= 1) {
      this.boardProjectRefCounts.delete(id)
      this.socket.emit("agent-board:project:unsubscribe", { project_id: id })
    } else {
      this.boardProjectRefCounts.set(id, prev - 1)
    }
  }

  /**
   * 订阅一个群聊房间的实时广播。引用计数：同一个房间可能被列表和房间视图同时订阅，先退出的那个
   * 不该把另一个的广播一起掐掉。
   */
  subscribeChatRoom(roomId: string) {
    this.ensureConnected()
    const prev = this.chatRoomRefCounts.get(roomId) ?? 0
    this.chatRoomRefCounts.set(roomId, prev + 1)
    if (prev === 0) this.socket.emit("room:subscribe", { room_id: roomId })
  }

  unsubscribeChatRoom(roomId: string) {
    const prev = this.chatRoomRefCounts.get(roomId) ?? 0
    if (prev <= 1) {
      this.chatRoomRefCounts.delete(roomId)
      this.socket.emit("room:unsubscribe", { room_id: roomId })
    } else {
      this.chatRoomRefCounts.set(roomId, prev - 1)
    }
  }

  private listen<T>(event: string, handler: (data: T) => void) {
    this.socket.on(event, handler)
    return () => {
      this.socket.off(event, handler)
    }
  }

  onChatRoomMessage(handler: (data: { room_id?: string }) => void) {
    return this.listen("room:message", handler)
  }

  onChatRoomStage(handler: (data: { room_id?: string; stage?: unknown }) => void) {
    return this.listen("room:stage", handler)
  }

  onChatRoomMembersChanged(handler: (data: { room_id?: string }) => void) {
    return this.listen("room:members_changed", handler)
  }

  /** 自己被移出协同空间。服务端同时会把我们的 sid 踢出实时房间。 */
  onChatRoomEvicted(handler: (data: { room_id?: string }) => void) {
    return this.listen("room:evicted", handler)
  }

  onAgentBoardTaskChanged(handler: (data: AgentBoardBoardTaskChangedEvent) => void) {
    return this.listen("agent-board:board-task:changed", handler)
  }

  onAgentBoardFileOp(handler: (data: AgentBoardFileOpEvent) => void) {
    return this.listen("agent-board:file-op", handler)
  }

  /**
   * 会话属性变更（智能体意图、状态等）。事件由 SessionHub 统一接收，这里转成原始载荷形态交给页面；
   * 看板任务这类不在侧栏列表里的会话由页面自行消费。
   */
  onSessionUpdated(handler: (data: SessionUpdatedEvent) => void) {
    this.sessionUpdatedListeners.add(handler)
    return () => {
      this.sessionUpdatedListeners.delete(handler)
    }
  }

  /**
   * 任意已订阅（完整或状态订阅）会话的运行开始 / 结束。事件由 SessionHub 统一接收，这里转给页面
   * （看板卡片状态等），页面不要自己 `socket.on("chat:*")`。
   */
  onRunStarted(handler: (event: { session_id: string }) => void) {
    return this.client.hub.on("runStarted", ({ sessionId }) => handler({ session_id: sessionId }))
  }

  onRunEnded(handler: (event: { session_id: string; status?: string }) => void) {
    return this.client.hub.on("runEnded", ({ sessionId, status }) => handler({ session_id: sessionId, status }))
  }

  /** 新会话广播（用户级）。载荷带会话对象时给出，旧后端只有 id 时为 undefined。 */
  onSessionCreated(handler: (session: SessionInfo | undefined) => void) {
    this.sessionCreatedListeners.add(handler)
    return () => {
      this.sessionCreatedListeners.delete(handler)
    }
  }

  /** 第一方 Web 精简模式：不订阅 token 级事件（运行中的会话等这一轮结束再切换）。 */
  setStreamTokens(streamTokens: boolean) {
    this.client.hub.setStreamTokens(streamTokens)
  }

  reconnect() {
    this.client.hub.reconnect()
  }

  disconnect() {
    this.client.hub.disconnect()
    useConnectionStore.getState().markDisconnected()
  }

  destroy() {
    for (const detach of this.detachers.splice(0)) detach()
    setTaskNotificationIdentity(null)
    this.sessionUpdatedListeners.clear()
    this.sessionCreatedListeners.clear()
  }

  /**
   * 非会话的产品事件（语音识别 asr:* 等）的收发。会话事件不要在这里监听：它们只由 SessionHub 消费，
   * 需要时订阅 AgentSession 的语义事件。
   */
  // biome-ignore lint/suspicious/noExplicitAny: socket.io listeners are event-specific and forwarded transparently.
  on(event: string, listener: (...args: any[]) => void) {
    this.socket.on(event, listener)
    return this
  }

  // biome-ignore lint/suspicious/noExplicitAny: socket.io listeners are event-specific and forwarded transparently.
  off(event: string, listener: (...args: any[]) => void) {
    this.socket.off(event, listener)
    return this
  }

  // biome-ignore lint/suspicious/noExplicitAny: generic emit for custom product events (ASR 等).
  emit(event: string, data?: any) {
    this.socket.emit(event, data)
    return this
  }
}

export type AgentSocket = AppEventRouter

export function bridgeSocketEvents(client: BladeClient) {
  agentSocket?.destroy()
  const next = new AppEventRouter(client)
  setAgentSocket(next)
  return next
}
