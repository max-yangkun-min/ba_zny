import type { QueryClient } from "@tanstack/react-query"
import { create } from "zustand"
import * as sessionsApi from "../api/sessions"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"
import { setSessionWorkspaceRootAccessor } from "../lib/session-workspace-root"
import type { ContentBlock, TurnProjection } from "../schemas/projection"
import type { ModeId, SessionInfo, SessionStatus } from "../schemas/session"
import type { Task } from "../schemas/task"
import { setChatStoreSessionAccessor, useChatStore } from "./chat-store"
import { createClientActions, type ClientAwareState } from "./client-aware"
import { useTaskStore } from "./task-store"

export type SessionMode = ModeId
const DEFAULT_SESSION_MODE: SessionMode = "executing"

/** main.tsx 建好 QueryClient 后挂到 globalThis，非 React 上下文（store、socket）都从这里取。 */
function getQueryClient(): QueryClient | undefined {
  return (globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient
}

interface SessionState extends ClientAwareState {
  sessions: SessionInfo[]
  activeSessionId: string | null
  loading: boolean
  modes: Record<string, SessionMode>
  rewindDrafts: Record<string, string>
  errorMessages: Record<string, string>
  /** Session IDs that were just created and haven't had their first history load yet */
  _freshSessions: Set<string>

  fetchAllSessions: () => Promise<void>
  createSession: (intent?: string) => Promise<string>
  registerCreatedSession: (
    session: SessionInfo,
    mode?: SessionMode,
    options?: { fresh?: boolean },
  ) => void
  upsertSession: (session: SessionInfo) => void
  /** 本地刚创建、还没有历史可等的会话；从服务端读到的既有会话不算。 */
  isFreshSession: (sessionId: string) => boolean
  setActiveSession: (id: string) => void
  /** 历史被 rewind / checkout 改写后重新加载：作废在途的旧结果，强制重新请求。 */
  reloadSessionHistory: (id: string) => void
  clearActiveSession: () => void
  deleteSession: (id: string, options?: { deleteWorkspace?: boolean }) => Promise<void>
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void
  updateSessionIntent: (sessionId: string, intent: string) => void
  /**
   * ship-attack v2：通用增量更新 session 字段。用于 session:updated 等事件
   * 广播"后端刚改了 session 元数据（intent / bound_skill_id / ...）"时，
   * 前端原地 patch sessions 缓存，而不需要重新拉整个列表。
   */
  patchSession: (sessionId: string, patch: Partial<SessionInfo>) => void
  pinSession: (sessionId: string, pinned: boolean) => Promise<void>
  setErrorMessage: (sessionId: string, message: string) => void
  clearErrorMessage: (sessionId: string) => void
  setRewindDraft: (sessionId: string, text: string | null) => void
  setMode: (sessionId: string, mode: SessionMode) => void
  togglePlanningMode: (sessionId: string) => void
  toggleSharing: (sessionId: string) => Promise<void>
  reset: () => void
}

// agentSocket will be set after socket init -- see socket.ts
let onSessionChange: ((sessionId: string | null) => void) | null = null
export function setOnSessionChange(fn: (sessionId: string | null) => void) {
  onSessionChange = fn
}

/** 侧栏等使用 React Query 拉取会话列表时，与 zustand patch 同步失效。 */
export function invalidateHomeSidebarSessions() {
  const queryClient = getQueryClient()
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
}

/**
 * 会话历史加载的 query key 前缀；每次加载在后面追加一个世代号。
 * UI 侧用 `useIsSessionHistoryLoading` 按这个前缀读加载态。
 */
export function sessionHistoryQueryKey(sessionId: string) {
  return ["session-history", sessionId] as const
}

/**
 * 每个会话的历史加载世代，不变量：**只有当前世代的加载结果可以写入 store**。
 *
 * 打开会话共用当前世代，因此并发打开（路由 + socket 重连 + Factory 的多个面板）
 * 落在同一个 query key 上，由 React Query 合并成一次请求。
 *
 * 只有 rewind / checkout 改写历史时才推进世代：此时在途的加载带回来的是改写前的
 * 消息，必须作废并重新请求。世代在发起时同步取，与请求返回的先后无关。
 */
const historyGenerations = new Map<string, number>()
let sessionListGeneration = 0
// 只有成功提交的更新世代才能淘汰更旧响应；后发请求失败时，旧成功结果仍可落地。
let committedSessionListGeneration = 0
let sessionListRequestsInFlight = 0

function currentHistoryGeneration(sessionId: string): number {
  return historyGenerations.get(sessionId) ?? 0
}

function advanceHistoryGeneration(sessionId: string): number {
  const generation = currentHistoryGeneration(sessionId) + 1
  historyGenerations.set(sessionId, generation)
  return generation
}

interface SessionHistoryData {
  turns: TurnProjection[]
  /** 任务是附带拉的，失败不影响消息展示。 */
  tasks: Task[] | null
}

type SessionSet = (
  partial: Partial<SessionState> | ((state: SessionState) => Partial<SessionState> | SessionState),
) => void

/**
 * 拉一个会话的历史并灌进 chat-store / task-store，之后完全由 WebSocket 增量维护。
 *
 * 走 React Query 是为了把加载态放进 query cache（UI 侧不用再维护一份布尔状态），
 * 顺带合并并发的重复请求。历史一落库就归 chat-store 管，所以 query cache 用完即
 * 弃（gcTime: 0），不当渲染数据源。
 */
async function loadSessionHistory(
  set: SessionSet,
  get: () => SessionState,
  sessionId: string,
  generation: number,
): Promise<void> {
  const load = async (): Promise<SessionHistoryData> => {
    const [turns, tasks] = await Promise.all([
      sessionsApi.getSessionTurns(sessionId),
      sessionsApi.getSessionTasks(sessionId).catch(() => null),
    ])
    return { turns, tasks }
  }
  const queryClient = getQueryClient()
  const history = queryClient
    ? await queryClient.fetchQuery({
        queryKey: [...sessionHistoryQueryKey(sessionId), generation],
        queryFn: load,
        gcTime: 0,
      })
    : await load()
  // 历史在加载期间被改写（rewind / checkout），这份结果已经过期
  if (currentHistoryGeneration(sessionId) !== generation) return
  applySessionHistory(set, get, sessionId, history)
}

function startHistoryLoad(
  set: SessionSet,
  get: () => SessionState,
  sessionId: string,
  generation: number,
): void {
  loadSessionHistory(set, get, sessionId, generation).catch((error) => {
    if (isSessionAccessRevoked(error)) {
      handleUnreadableSession(set, get, sessionId)
      return
    }
    console.error("Failed to load session data", error)
  })
}

/**
 * 切换会话时后端可能已经走完了一轮对话但前端没订阅，sessions 列表里的 status
 * 还停留在旧值（running / waiting_for_input 混乱），最小会话也可能缺少记忆配置。
 * 异步详情只刷新激活所需字段；记忆只补缺失值，避免旧请求覆盖刚完成的保存。
 */
function refreshSessionDetail(set: SessionSet, sessionId: string): void {
  sessionsApi
    .getSession(sessionId)
    .then((detail) => {
      set((state) => ({
        sessions: state.sessions.some((s) => s.id === sessionId)
          ? state.sessions.map((s) =>
              s.id === sessionId
                ? {
                    ...s,
                    status: detail.status,
                    updated_at: detail.updated_at,
                    memory_enabled: s.memory_enabled ?? detail.memory_enabled,
                    // A detail request may have started before a project
                    // binding and return the old standalone path. Keep an
                    // already-authoritative project path from the store.
                    workspace_path: s.workspace_path ?? detail.workspace_path,
                  }
                : s,
            )
          : [detail, ...state.sessions],
      }))
    })
    .catch(() => {})
}

function isSessionAccessRevoked(error: unknown) {
  if (error instanceof Error) {
    const msg = error.message
    return msg.includes("API 403") || msg.includes("API 404")
  }
  return false
}

function removeSessionArtifacts(sessionId: string) {
  useChatStore.getState().clearMessages(sessionId)
  useTaskStore.getState().setTasks(sessionId, [])
}

function pruneSessionState(state: SessionState, sessionId: string) {
  const nextFresh = new Set(state._freshSessions)
  nextFresh.delete(sessionId)
  const { [sessionId]: _mode, ...modes } = state.modes
  const { [sessionId]: _rewindDraft, ...rewindDrafts } = state.rewindDrafts

  return {
    sessions: state.sessions.filter((session) => session.id !== sessionId),
    activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
    modes,
    rewindDrafts,
    _freshSessions: nextFresh,
  }
}

function navigateAwayFromSession(sessionId: string) {
  if (typeof window === "undefined") return
  if (window.location.pathname !== `/chat/${sessionId}`) return
  window.history.replaceState(window.history.state, "", "/chat")
  window.dispatchEvent(new PopStateEvent("popstate"))
}

function handleUnreadableSession(
  set: (
    partial:
      | Partial<SessionState>
      | ((state: SessionState) => Partial<SessionState> | SessionState),
  ) => void,
  get: () => SessionState,
  sessionId: string,
) {
  const wasActive = get().activeSessionId === sessionId
  removeSessionArtifacts(sessionId)
  set((state) => pruneSessionState(state, sessionId))
  if (wasActive) {
    onSessionChange?.(null)
    navigateAwayFromSession(sessionId)
  }
  invalidateHomeSidebarSessions()
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function extractModeFromBlocks(blocks: ContentBlock[]): SessionMode | null {
  const modeBlock = blocks.find((block) => block.type === "mode_change")
  if (
    modeBlock &&
    isPlainRecord(modeBlock.content) &&
    (modeBlock.content.to === "planning" || modeBlock.content.to === "executing")
  ) {
    return modeBlock.content.to
  }
  return null
}

function toSelectionMap(value: unknown): Record<number, number[]> {
  if (!isPlainRecord(value)) return {}
  const entries = Object.entries(value)
    .map(([questionKey, optionIndexes]) => {
      if (!Array.isArray(optionIndexes)) return null
      const parsedIndexes = optionIndexes
        .map((item) => (typeof item === "number" ? item : Number(item)))
        .filter((item) => Number.isInteger(item))
      return [Number(questionKey), parsedIndexes] as const
    })
    .filter((entry): entry is readonly [number, number[]] => entry !== null)
  return Object.fromEntries(entries) as Record<number, number[]>
}

function toCustomMap(value: unknown): Record<number, string> {
  if (!isPlainRecord(value)) return {}
  const entries = Object.entries(value)
    .filter(([, text]) => typeof text === "string")
    .map(([questionKey, text]) => [Number(questionKey), text] as const)
  return Object.fromEntries(entries) as Record<number, string>
}

function extractAskAnswers(turns: TurnProjection[]): Record<string, AskUserAnswerData> {
  const answers: Record<string, AskUserAnswerData> = {}

  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type !== "ask_user_answer" || typeof block.tool_call_id !== "string") continue
      const content = isPlainRecord(block.content) ? block.content : undefined
      const note = typeof content?.note === "string" ? content.note.trim() : ""
      answers[block.tool_call_id] = {
        selections: toSelectionMap(content?.selections),
        custom: toCustomMap(content?.custom),
        ...(note ? { note } : {}),
      }
    }
  }

  return answers
}

/** 把拉回来的历史灌进各个 store：任务、AskUser 作答、模式、消息。 */
function applySessionHistory(
  set: (
    partial:
      | Partial<SessionState>
      | ((state: SessionState) => Partial<SessionState> | SessionState),
  ) => void,
  get: () => SessionState,
  sessionId: string,
  { turns, tasks }: SessionHistoryData,
) {
  if (tasks) useTaskStore.getState().setTasks(sessionId, tasks)
  useChatStore.getState().setAskAnswers(sessionId, extractAskAnswers(turns))

  let inferredMode: SessionMode = DEFAULT_SESSION_MODE
  for (const turn of turns) {
    const nextMode = extractModeFromBlocks(turn.blocks)
    if (nextMode) {
      inferredMode = nextMode
    }
  }
  set((state) => {
    if (state.modes[sessionId] == null) {
      return { modes: { ...state.modes, [sessionId]: inferredMode } }
    }
    return state
  })

  // 刚创建的会话：本地乐观消息才是对的，空历史不能覆盖它，否则 create 到
  // 历史返回之间发出的消息会消失。
  const isFresh = get()._freshSessions.has(sessionId)
  if (!isFresh) {
    useChatStore.getState().setTurns(sessionId, turns)
    return
  }
  set((state) => {
    const next = new Set(state._freshSessions)
    next.delete(sessionId)
    return { _freshSessions: next }
  })
  if (turns.length > 0) {
    useChatStore.getState().setTurns(sessionId, turns)
  }
}

function registerCreatedSessionState(
  set: (
    partial:
      | Partial<SessionState>
      | ((state: SessionState) => Partial<SessionState> | SessionState),
  ) => void,
  session: SessionInfo,
  mode: SessionMode = DEFAULT_SESSION_MODE,
  /** fresh：本地刚创建的新会话。直接打开 URL 时从服务端读到的既有会话要传 false，
   *  否则它会被当成没有历史，加载期间不显示加载态。 */
  options: { fresh?: boolean } = {},
) {
  const fresh = options.fresh ?? true
  useChatStore.getState().setTurns(session.id, [])
  useTaskStore.getState().setTasks(session.id, [])
  set((state) => ({
    sessions: [session, ...state.sessions.filter((item) => item.id !== session.id)],
    modes: { ...state.modes, [session.id]: state.modes[session.id] ?? mode },
    _freshSessions: fresh
      ? new Set(state._freshSessions).add(session.id)
      : new Set([...state._freshSessions].filter((id) => id !== session.id)),
  }))
  // 集中在这里失效，而不是让每个创建会话的入口各自记得调用——新入口忘记调用
  // 就会重演"新会话不实时出现在侧栏"这个问题（PR #1769 review 意见）。
  // fresh=false 是恢复已存在的会话，服务端列表里本来就有，不需要刷新。
  if (fresh) {
    invalidateHomeSidebarSessions()
  }
}

async function revalidateViewerSessions(existingSessions: SessionInfo[]): Promise<SessionInfo[]> {
  const viewerSessions = existingSessions.filter((session) => session.viewer_role === "viewer")
  if (viewerSessions.length === 0) {
    return []
  }
  const refreshed = await Promise.all(
    viewerSessions.map(async (session) => {
      try {
        const refreshed = await sessionsApi.getSession(session.id)
        return {
          ...refreshed,
          // Viewer details intentionally omit owner-only workspace paths. Keep
          // project metadata hydrated by the project page across global refreshes.
          workspace_path: session.workspace_path ?? refreshed.workspace_path,
          viewer_role: refreshed.viewer_role ?? session.viewer_role,
        }
      } catch (error) {
        if (isSessionAccessRevoked(error)) {
          return null
        }
        return session
      }
    }),
  )
  return refreshed.filter((session): session is SessionInfo => session !== null)
}

export const useSessionStore = create<SessionState>()((set, get) => ({
  ...createClientActions(set),
  sessions: [],
  activeSessionId: null,
  loading: false,
  modes: {},
  rewindDrafts: {},
  errorMessages: {},
  _freshSessions: new Set(),

  fetchAllSessions: async () => {
    const generation = ++sessionListGeneration
    sessionListRequestsInFlight += 1
    set({ loading: true })
    try {
      const sessionsBeforeRefresh = get().sessions
      const [sessions, viewerSessions] = await Promise.all([
        sessionsApi.listSessions(),
        revalidateViewerSessions(sessionsBeforeRefresh),
      ])
      // The active session can change while the REST request is in flight (for
      // example, the creating client receives session:created before its POST
      // returns). Always merge against the latest navigation-sensitive state.
      const currentState = get()
      if (generation < committedSessionListGeneration) {
        return
      }
      committedSessionListGeneration = generation
      const knownSessionIds = new Set(sessions.map((session) => session.id))
      const currentViewerById = new Map(
        currentState.sessions
          .filter((session) => session.viewer_role === "viewer")
          .map((session) => [session.id, session]),
      )
      // A project page can hydrate viewer metadata while this refresh is in
      // flight. Keep the newer current-state path/role over the old snapshot.
      const viewerSessionsWithCurrentMetadata = viewerSessions.map((session) => {
        const current = currentViewerById.get(session.id)
        return current
          ? {
              ...session,
              workspace_path: current.workspace_path ?? session.workspace_path,
              viewer_role: current.viewer_role ?? session.viewer_role,
            }
          : session
      })
      const mergedSessions = [
        ...sessions,
        ...viewerSessionsWithCurrentMetadata.filter((session) => !knownSessionIds.has(session.id)),
        ...[...currentViewerById.values()].filter(
          (session) =>
            !knownSessionIds.has(session.id) &&
            !sessionsBeforeRefresh.some((before) => before.id === session.id) &&
            !viewerSessionsWithCurrentMetadata.some((candidate) => candidate.id === session.id),
        ),
      ]
      const removedSessionIds = currentState.sessions
        .filter(
          (session) =>
            session.viewer_role === "viewer" &&
            !mergedSessions.some((candidate) => candidate.id === session.id),
        )
        .map((session) => session.id)
      const activeSessionId = currentState.activeSessionId

      for (const sessionId of removedSessionIds) {
        removeSessionArtifacts(sessionId)
      }

      let nextState: Partial<SessionState> = {
        sessions: mergedSessions,
        activeSessionId: currentState.activeSessionId,
        loading: currentState.loading,
        modes: currentState.modes,
        rewindDrafts: currentState.rewindDrafts,
        _freshSessions: currentState._freshSessions,
      }
      for (const sessionId of removedSessionIds) {
        nextState = {
          ...nextState,
          ...pruneSessionState(
            {
              ...currentState,
              sessions: nextState.sessions ?? currentState.sessions,
              activeSessionId: nextState.activeSessionId ?? currentState.activeSessionId,
              loading: nextState.loading ?? currentState.loading,
              modes: nextState.modes ?? currentState.modes,
              rewindDrafts: nextState.rewindDrafts ?? currentState.rewindDrafts,
              _freshSessions: nextState._freshSessions ?? currentState._freshSessions,
            },
            sessionId,
          ),
        }
      }
      set(nextState)

      if (activeSessionId && removedSessionIds.includes(activeSessionId)) {
        onSessionChange?.(null)
        navigateAwayFromSession(activeSessionId)
      }

      invalidateHomeSidebarSessions()
    } finally {
      sessionListRequestsInFlight -= 1
      if (sessionListRequestsInFlight === 0) {
        set({ loading: false })
      }
    }
  },

  createSession: async (intent) => {
    const { session_id } = await sessionsApi.createSession(intent)
    const now = new Date().toISOString()
    get().registerCreatedSession({
      id: session_id,
      intent: intent ?? "",
      status: "created" as const,
      created_at: now,
      updated_at: now,
    })
    get().setActiveSession(session_id)
    get()
      .fetchAllSessions()
      .catch(() => {})
    return session_id
  },

  registerCreatedSession: (session, mode = DEFAULT_SESSION_MODE, options = {}) => {
    registerCreatedSessionState(set, session, mode, options)
  },

  upsertSession: (session) => {
    const alreadyKnown = get().sessions.some((item) => item.id === session.id)
    set((state) => ({
      sessions: alreadyKnown
        ? state.sessions.map((item) => (item.id === session.id ? { ...item, ...session } : item))
        : [session, ...state.sessions],
    }))
    // 只在本地第一次见到这个 session 时失效——像 SolutionShell 这类布局
    // 会在每次拉到 session detail 时都调用 upsertSession（不只是新建时），
    // 无条件失效会让侧栏在用户反复打开同一个已有会话时也频繁重新请求。
    // 首次出现意味着这条会话之前不在任何本地状态里，等价于 registerCreatedSession
    // 的 fresh=true 语义，同样需要让侧栏知道。
    if (!alreadyKnown) {
      invalidateHomeSidebarSessions()
    }
  },

  isFreshSession: (sessionId) => get()._freshSessions.has(sessionId),

  setActiveSession: (id) => {
    set({ activeSessionId: id })
    onSessionChange?.(id)
    refreshSessionDetail(set, id)
    startHistoryLoad(set, get, id, currentHistoryGeneration(id))
  },

  reloadSessionHistory: (id) => {
    refreshSessionDetail(set, id)
    startHistoryLoad(set, get, id, advanceHistoryGeneration(id))
  },

  clearActiveSession: () => {
    set({ activeSessionId: null })
    onSessionChange?.(null)
  },

  deleteSession: async (id, options) => {
    await sessionsApi.deleteSession(id, options)
    invalidateHomeSidebarSessions()
    const wasActive = get().activeSessionId === id
    await get().fetchAllSessions()
    if (!wasActive) {
      return
    }

    // A newer refresh can supersede the one awaited above before it commits.
    // Never navigate back to the session whose deletion already succeeded.
    const nextId = get().sessions.find((session) => session.id !== id)?.id ?? null
    if (nextId) {
      get().setActiveSession(nextId)
      return
    }

    get().clearActiveSession()
  },

  updateSessionStatus: (sessionId, status) => {
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, status } : s)),
    }))
    // 侧栏读的是独立的 React Query 缓存，不会因为这次 set() 自动刷新——不失效的话
    // running/waiting_for_input/completed 的图标永远要等到别的操作顺带刷新侧栏
    // （或者整页刷新）才会出现，见 #1747 后续反馈。
    invalidateHomeSidebarSessions()
    // Only reset streaming on terminal statuses to avoid race conditions
    // where a stale status update from a previous run could cancel streaming
    // for a new in-flight run. The primary streaming reset is via chat:end;
    // this serves as a fallback for missed chat:end events.
    if (status === "failed" || status === "interrupted") {
      useChatStore.getState().setStreaming(sessionId, false)
      if (status === "interrupted") {
        useChatStore.getState().markInterrupted(sessionId)
      } else {
        useChatStore.getState().markFailed(sessionId)
      }
    }
  },

  updateSessionIntent: (sessionId, intent) => {
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, intent } : s)),
    }))
  },

  patchSession: (sessionId, patch) => {
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === sessionId ? { ...s, ...patch } : s,
      ),
    }))
  },

  pinSession: async (sessionId, pinned) => {
    const updated = await sessionsApi.pinSession(sessionId, pinned)
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === sessionId
          ? { ...s, is_pinned: updated.is_pinned, pinned_at: updated.pinned_at }
          : s,
      ),
    }))
    invalidateHomeSidebarSessions()
  },

  setErrorMessage: (sessionId, message) => {
    set((state) => ({
      errorMessages: { ...state.errorMessages, [sessionId]: message },
    }))
  },

  clearErrorMessage: (sessionId) => {
    set((state) => {
      const { [sessionId]: _, ...rest } = state.errorMessages
      return { errorMessages: rest }
    })
  },

  setRewindDraft: (sessionId, text) => {
    set((state) => {
      if (text == null) {
        const { [sessionId]: _, ...rest } = state.rewindDrafts
        return { rewindDrafts: rest }
      }

      return {
        rewindDrafts: {
          ...state.rewindDrafts,
          [sessionId]: text,
        },
      }
    })
  },

  setMode: (sessionId, mode) => {
    set((state) => ({ modes: { ...state.modes, [sessionId]: mode } }))
  },

  togglePlanningMode: (sessionId) => {
    const current = get().modes[sessionId] ?? DEFAULT_SESSION_MODE
    const next = current === "executing" ? "planning" : "executing"
    set((state) => ({ modes: { ...state.modes, [sessionId]: next } }))
  },

  toggleSharing: async (sessionId) => {
    const session = get().sessions.find((s) => s.id === sessionId)
    if (!session) return
    const newShared = !session.shared
    const result = await sessionsApi.updateSharing(sessionId, newShared)
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === sessionId ? { ...s, shared: result.shared } : s,
      ),
    }))
  },

  reset: () => {
    sessionListGeneration += 1
    committedSessionListGeneration = sessionListGeneration
    set({
      sessions: [],
      activeSessionId: null,
      loading: false,
      modes: {},
      rewindDrafts: {},
      errorMessages: {},
      _freshSessions: new Set(),
    })
    invalidateHomeSidebarSessions()
  },
}))

// Wire up lazy accessor to break circular dependency with chat-store
setChatStoreSessionAccessor(() => useSessionStore.getState().activeSessionId)

// 文件预览用工作目录把绝对路径归一成相对路径，好让同一个文件只开一个页签。
setSessionWorkspaceRootAccessor(
  (sessionId) =>
    useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.workspace_path ?? null,
)
