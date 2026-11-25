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

export type SessionUpdatedEvent = {
  session_id?: string
  intent?: string
  status?: string
  model?: string | null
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

const seenBoardTaskSessions = new Set<string>()

function hasAuthenticatedSession(client: BladeClient) {
  const token = client.options.token
  const resolved = typeof token === "function" ? token() : token
  if (typeof resolved === "string" && resolved.trim() !== "") return true
  const { token: storedToken, socketAuthToken, user } = useAuthStore.getState()
  const hasValue = (value: string | null | undefined) => typeof value === "string" && value.trim() !== ""
  return Boolean(hasValue(storedToken) || hasValue(socketAuthToken) || user)
}

function insertCreatedSession(session: SessionInfo): boolean {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return true
  const solutionId = session.solution_id
  if (typeof solutionId !== "string") return false
  const isDefault = solutionId === "general_chat"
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
    invalidateChatGroupQueries()
  }
  return true
}

function applySessionUpdated(event: SessionHubEvents["sessionUpdated"]) {
  const data = event.data as SessionUpdatedEvent
  const patch: Partial<SessionInfo> = {}
  if ("chat_group_id" in data) patch.chat_group_id = data.chat_group_id
  if (typeof event.data.pack === "string") patch.pack = event.data.pack
  if (typeof data.intent === "string") patch.intent = data.intent
  if (data.status) patch.status = data.status as SessionStatus
  if ("model" in data) patch.model = data.model
  if ("replay_state" in data) patch.replay_state = data.replay_state as SessionInfo["replay_state"]
  if (typeof data.workspace_path === "string") patch.workspace_path = data.workspace_path
  if (Object.keys(patch).length > 0) patchSessionCaches(event.sessionId, patch)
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
  private connectAttemptStartedAt = Date.now()

  constructor(private readonly client: BladeClient) {
    this.socket = client.socket()
    const hub = client.hub
    if (isSocketConnectionHeld()) {
      hub.holdConnection()
      this.detachers.push(onSocketConnectionReleased(() => {
        this.syncNotificationIdentity()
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
    refreshSessionListsFetchedBefore(this.connectAttemptStartedAt)
    for (const projectId of this.boardProjectRefCounts.keys()) {
      this.socket.emit(
        "agent-board:project:subscribe",
        { project_id: projectId },
        (response: { ok?: boolean }) => {
          if (!response?.ok) return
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
          title: `电脑窗口 ${streamId.slice(-6)}`,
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

  private ensureConnected() {
    if (!hasAuthenticatedSession(this.client)) return
    this.client.hub.ensureConnected()
  }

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

  onChatRoomEvicted(handler: (data: { room_id?: string }) => void) {
    return this.listen("room:evicted", handler)
  }

  onAgentBoardTaskChanged(handler: (data: AgentBoardBoardTaskChangedEvent) => void) {
    return this.listen("agent-board:board-task:changed", handler)
  }

  onAgentBoardFileOp(handler: (data: AgentBoardFileOpEvent) => void) {
    return this.listen("agent-board:file-op", handler)
  }

  onSessionUpdated(handler: (data: SessionUpdatedEvent) => void) {
    this.sessionUpdatedListeners.add(handler)
    return () => {
      this.sessionUpdatedListeners.delete(handler)
    }
  }

  onRunStarted(handler: (event: { session_id: string }) => void) {
    return this.client.hub.on("runStarted", ({ sessionId }) => handler({ session_id: sessionId }))
  }

  onRunEnded(handler: (event: { session_id: string; status?: string }) => void) {
    return this.client.hub.on("runEnded", ({ sessionId, status }) => handler({ session_id: sessionId, status }))
  }

  onSessionCreated(handler: (session: SessionInfo | undefined) => void) {
    this.sessionCreatedListeners.add(handler)
    return () => {
      this.sessionCreatedListeners.delete(handler)
    }
  }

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
