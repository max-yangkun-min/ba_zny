import type { QueryClient } from "@tanstack/react-query"
import { BladeApiError, prependOlder, replaceWindow } from "@blade-hq/agent-client"
import { create } from "zustand"
import * as sessionsApi from "../api/sessions"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"
import { setSessionWorkspaceRootAccessor } from "../lib/session-workspace-root"
import type { TurnProjection } from "../schemas/projection"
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
  historyNextBefore: Record<string, string | null>
  historyLoadingOlder: Record<string, boolean>
  /** Increments after an authoritative history window is committed. */
  historyWindowRevision: Record<string, number>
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
  /** 终态或重连后的权威窗口修复；与其它修复串行，后发失败不淘汰旧成功。 */
  refreshSessionHistory: (
    id: string,
    loadPage?: () => Promise<SessionHistoryData>,
  ) => Promise<void>
  /** 历史被 rewind / checkout 改写后重新加载：作废在途的旧结果，强制重新请求。 */
  reloadSessionHistory: (id: string) => Promise<void>
  loadOlderHistory: (id: string, options?: { beforeCommit?: () => void }) => Promise<boolean>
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

/** 移动端抽屉按用户追加分片键，使用前缀覆盖当前用户的分页缓存。 */
export function invalidateMobileSidebarSessions() {
  const queryClient = getQueryClient()
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["sessions", "mobile-drawer"] })
}

/** 分组侧栏子会话使用的 query 前缀；状态事件不能只刷新普通历史。 */
export function invalidateChatGroupSidebarSessions() {
  const queryClient = getQueryClient()
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
}

/** 所有会话侧栏都读独立缓存，统一从共享 mutation/status 路径失效。 */
function invalidateSessionSidebarQueries() {
  invalidateHomeSidebarSessions()
  invalidateMobileSidebarSessions()
  invalidateChatGroupSidebarSessions()
}

export function chatGroupSidebarSessionsQueryKey(groupId: string) {
  // Keep the group ID directly after "sessions" so the group page's
  // existing prefix invalidation also reaches the sidebar cache.
  return ["chat-groups", "sessions", groupId, "sidebar"] as const
}

/** 分组会话发生变化时，同时刷新分组列表、详情和成员列表。 */
export function invalidateChatGroupQueries(groupId?: string) {
  const queryClient = getQueryClient()
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["chat-groups"], exact: true })
  if (groupId) {
    void queryClient.invalidateQueries({ queryKey: ["chat-groups", groupId] })
    void queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions", groupId] })
  }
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
const historyLiveRevision = new Map<string, number>()
const historyLiveRevisions = new Map<string, Map<string, number>>()
const historyModeRevision = new Map<string, number>()
const olderHistoryGenerations = new Map<string, number>()
const olderHistoryRequests = new Map<string, Promise<boolean>>()
const historyReplaceQueues = new Map<string, Promise<void>>()
// 详情请求按「会话 + 世代」复用：同一世代里重复的 setActiveSession 不该各发一次。
const sessionDetailInFlight = new Map<string, { generation: number; task: Promise<void> }>()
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

function invalidateOlderHistory(sessionId: string) {
  olderHistoryGenerations.set(
    sessionId,
    (olderHistoryGenerations.get(sessionId) ?? 0) + 1,
  )
  olderHistoryRequests.delete(sessionId)
}

function invalidateSessionHistory(sessionId: string) {
  advanceHistoryGeneration(sessionId)
  historyLiveRevision.delete(sessionId)
  historyLiveRevisions.delete(sessionId)
  historyModeRevision.delete(sessionId)
  invalidateOlderHistory(sessionId)
  // 新身份/新 timeline 不能排在旧身份尚未结束的网络请求后面。
  historyReplaceQueues.delete(sessionId)
}

interface SessionHistoryData {
  page: Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>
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
  loadPage?: () => Promise<SessionHistoryData>,
  liveRevisionAtStart = historyLiveRevision.get(sessionId) ?? 0,
  modeRevisionAtStart = historyModeRevision.get(sessionId) ?? 0,
): Promise<void> {
  const load = loadPage ?? (async (): Promise<SessionHistoryData> => {
    const [page, tasks] = await Promise.all([
      sessionsApi.getSessionTurnsPage(sessionId),
      sessionsApi.getSessionTasks(sessionId).catch(() => null),
    ])
    return { page, tasks }
  })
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
  applySessionHistory(
    set,
    get,
    sessionId,
    history,
    liveRevisionAtStart,
    modeRevisionAtStart,
  )
}

export function recordLiveTurnRevision(sessionId: string, turnId: string) {
  const revision = (historyLiveRevision.get(sessionId) ?? 0) + 1
  historyLiveRevision.set(sessionId, revision)
  let revisions = historyLiveRevisions.get(sessionId)
  if (!revisions) {
    revisions = new Map()
    historyLiveRevisions.set(sessionId, revisions)
  }
  revisions.set(turnId, revision)
}

function queueHistoryReplace(
  set: SessionSet,
  get: () => SessionState,
  sessionId: string,
  generation: number,
  loadPage?: () => Promise<SessionHistoryData>,
): Promise<void> {
  // 请求在队列外即可启动；freshness 边界也必须在此同步采样，不能等前序
  // replace 结束后才采样，否则排队期间的 live update 会被旧 snapshot 覆盖。
  const liveRevisionAtStart = historyLiveRevision.get(sessionId) ?? 0
  const modeRevisionAtStart = historyModeRevision.get(sessionId) ?? 0
  const operation = async () => {
    if (currentHistoryGeneration(sessionId) !== generation) return
    // The cursor belongs to the currently visible authoritative window.
    // Release any older-page ownership when this replacement actually starts,
    // then restore that window's cursor if the replacement fails. Sampling at
    // operation time matters for queued repairs: an earlier repair may have
    // committed a newer cursor while this one was waiting.
    invalidateOlderHistory(sessionId)
    const previousNextBefore = get().historyNextBefore[sessionId] ?? null
    set((state) => ({
      historyNextBefore: { ...state.historyNextBefore, [sessionId]: null },
      historyLoadingOlder: { ...state.historyLoadingOlder, [sessionId]: false },
    }))
    try {
      await loadSessionHistory(
        set,
        get,
        sessionId,
        generation,
        loadPage,
        liveRevisionAtStart,
        modeRevisionAtStart,
      )
    } catch (error) {
      if (currentHistoryGeneration(sessionId) === generation) {
        set((state) => ({
          historyNextBefore: {
            ...state.historyNextBefore,
            [sessionId]: previousNextBefore,
          },
          historyLoadingOlder: { ...state.historyLoadingOlder, [sessionId]: false },
        }))
      }
      throw error
    }
  }
  const previous = historyReplaceQueues.get(sessionId)
  // 没有前序任务时同步进入 fetch，保持加载态与请求去重在调用返回前可见。
  const run = previous ? previous.catch(() => undefined).then(operation) : operation()
  const tracked = run.finally(() => {
    if (historyReplaceQueues.get(sessionId) === tracked) {
      historyReplaceQueues.delete(sessionId)
    }
  })
  historyReplaceQueues.set(sessionId, tracked)
  return tracked
}

function startHistoryLoad(
  set: SessionSet,
  get: () => SessionState,
  sessionId: string,
  generation: number,
): void {
  void queueHistoryReplace(set, get, sessionId, generation).catch((error) => {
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
 *
 * 同一个世代内的重复调用复用同一个在途请求：进入一个会话时 setActiveSession 会被
 * 多个渲染路径各调一次（页面级 effect + 会话级 effect），这些都想要同一份详情，
 * 不该各发一次。世代变化说明调用方要求改写后的新状态（reloadSessionHistory 会先
 * 推进世代），此时必须重新发请求，所以去重键带上世代而不是只按会话。
 */
function refreshSessionDetail(
  set: SessionSet,
  sessionId: string,
  generation = currentHistoryGeneration(sessionId),
): void {
  const pending = sessionDetailInFlight.get(sessionId)
  if (pending && pending.generation === generation) return

  const task = Promise.resolve()
    .then(() => sessionsApi.getSession(sessionId))
    .then((detail) => {
      if (currentHistoryGeneration(sessionId) !== generation) return
      set((state) => ({
        sessions: state.sessions.some((s) => s.id === sessionId)
          ? state.sessions.map((s) =>
              s.id === sessionId
                ? {
                    ...s,
                    status: detail.status,
                    updated_at: detail.updated_at,
                    memory_enabled: s.memory_enabled ?? detail.memory_enabled,
                    // A detail request may have started before a chat group
                    // binding and return the old standalone path. Keep an
                    // already-authoritative path from the store.
                    workspace_path: s.workspace_path ?? detail.workspace_path,
                  }
                : s,
            )
          : [detail, ...state.sessions],
      }))
    })
    .catch(() => {})
    .finally(() => {
      // 只有仍属于本次请求的条目才清理：并发的更新世代不能被旧请求摘掉。
      if (sessionDetailInFlight.get(sessionId)?.task === task) {
        sessionDetailInFlight.delete(sessionId)
      }
    })

  sessionDetailInFlight.set(sessionId, { generation, task })
}

function isSessionAccessRevoked(error: unknown) {
  if (error instanceof BladeApiError) {
    return error.status === 403 || error.status === 404
  }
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
  const { [sessionId]: _nextBefore, ...historyNextBefore } = state.historyNextBefore
  const { [sessionId]: _loadingOlder, ...historyLoadingOlder } = state.historyLoadingOlder
  const { [sessionId]: _windowRevision, ...historyWindowRevision } =
    state.historyWindowRevision

  return {
    sessions: state.sessions.filter((session) => session.id !== sessionId),
    activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
    modes,
    rewindDrafts,
    historyNextBefore,
    historyLoadingOlder,
    historyWindowRevision,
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
  invalidateSessionHistory(sessionId)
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
  { page, tasks }: SessionHistoryData,
  liveRevisionAtStart: number,
  modeRevisionAtStart: number,
) {
  // The cursor belongs to this authoritative window. Any older-page request
  // started against the replaced window must neither commit nor keep owning
  // the dedupe lane after this synchronous commit boundary.
  invalidateOlderHistory(sessionId)
  const turns = replaceWindow(
    useChatStore.getState().turns[sessionId] ?? [],
    page.turns,
    liveRevisionAtStart,
    {
      current: historyLiveRevision.get(sessionId) ?? 0,
      byTurnId: historyLiveRevisions.get(sessionId) ?? new Map(),
    },
  )
  if (tasks) useTaskStore.getState().setTasks(sessionId, tasks)
  useChatStore.getState().setAskAnswers(sessionId, extractAskAnswers(turns))

  set((state) => {
    const modeUnchanged = (historyModeRevision.get(sessionId) ?? 0) === modeRevisionAtStart
    return {
      modes: modeUnchanged
        ? { ...state.modes, [sessionId]: page.currentMode }
        : state.modes,
      historyNextBefore: {
        ...state.historyNextBefore,
        [sessionId]: page.nextBefore,
      },
      historyLoadingOlder: {
        ...state.historyLoadingOlder,
        [sessionId]: false,
      },
      historyWindowRevision: {
        ...state.historyWindowRevision,
        [sessionId]: (state.historyWindowRevision[sessionId] ?? 0) + 1,
      },
    }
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
    historyNextBefore: { ...state.historyNextBefore, [session.id]: null },
    historyLoadingOlder: { ...state.historyLoadingOlder, [session.id]: false },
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
          // workspace metadata hydrated by the group page across global refreshes.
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
  historyNextBefore: {},
  historyLoadingOlder: {},
  historyWindowRevision: {},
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
      // A group page can hydrate viewer metadata while this refresh is in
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
            !mergedSessions.some((candidate) => candidate.id === session.id) &&
            sessionsBeforeRefresh.some((before) => before.id === session.id),
        )
        .map((session) => session.id)
      const activeSessionId = currentState.activeSessionId

      for (const sessionId of removedSessionIds) {
        invalidateSessionHistory(sessionId)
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
    const switching = get().activeSessionId !== id
    const generation = currentHistoryGeneration(id)
    set((state) => ({
      activeSessionId: id,
      ...(switching
        ? {
            historyNextBefore: { ...state.historyNextBefore, [id]: null },
            historyLoadingOlder: { ...state.historyLoadingOlder, [id]: false },
          }
        : {}),
    }))
    onSessionChange?.(id)
    refreshSessionDetail(set, id, generation)
    startHistoryLoad(set, get, id, generation)
  },

  refreshSessionHistory: (id, loadPage) => {
    const generation = currentHistoryGeneration(id)
    refreshSessionDetail(set, id, generation)
    return queueHistoryReplace(set, get, id, generation, loadPage)
  },

  reloadSessionHistory: (id) => {
    invalidateSessionHistory(id)
    const generation = currentHistoryGeneration(id)
    set((state) => ({
      historyNextBefore: { ...state.historyNextBefore, [id]: null },
      historyLoadingOlder: { ...state.historyLoadingOlder, [id]: false },
    }))
    refreshSessionDetail(set, id, generation)
    return queueHistoryReplace(set, get, id, generation).catch((error) => {
      if (isSessionAccessRevoked(error)) {
        handleUnreadableSession(set, get, id)
        return
      }
      console.error("Failed to reload session history", error)
    })
  },

  loadOlderHistory: (id, options = {}) => {
    const existing = olderHistoryRequests.get(id)
    if (existing) return existing
    const before = get().historyNextBefore[id]
    if (!before) return Promise.resolve(false)
    const generation = currentHistoryGeneration(id)
    const olderGeneration = olderHistoryGenerations.get(id) ?? 0
    set((state) => ({
      historyLoadingOlder: { ...state.historyLoadingOlder, [id]: true },
    }))
    const request = sessionsApi
      .getSessionTurnsPage(id, { before })
      .then((page) => {
        if (
          currentHistoryGeneration(id) !== generation ||
          (olderHistoryGenerations.get(id) ?? 0) !== olderGeneration ||
          get().historyNextBefore[id] !== before
        ) return false
        options.beforeCommit?.()
        const turns = prependOlder(useChatStore.getState().turns[id] ?? [], page.turns)
        useChatStore.getState().setTurns(id, turns)
        useChatStore.getState().setAskAnswers(id, extractAskAnswers(turns))
        set((state) => ({
          historyNextBefore: { ...state.historyNextBefore, [id]: page.nextBefore },
          historyLoadingOlder: { ...state.historyLoadingOlder, [id]: false },
        }))
        return page.nextBefore !== before
      })
      .catch((error) => {
        if (
          !(error instanceof BladeApiError) ||
          error.status !== 409 ||
          currentHistoryGeneration(id) !== generation ||
          (olderHistoryGenerations.get(id) ?? 0) !== olderGeneration ||
          get().historyNextBefore[id] !== before
        ) return false
        invalidateSessionHistory(id)
        set((state) => ({
          historyNextBefore: { ...state.historyNextBefore, [id]: null },
          historyLoadingOlder: { ...state.historyLoadingOlder, [id]: false },
        }))
        void queueHistoryReplace(set, get, id, currentHistoryGeneration(id)).catch(() => {})
        return false
      })
      .finally(() => {
        if (olderHistoryRequests.get(id) !== request) return
        olderHistoryRequests.delete(id)
        set((state) => ({
          historyLoadingOlder: { ...state.historyLoadingOlder, [id]: false },
        }))
      })
    olderHistoryRequests.set(id, request)
    return request
  },

  clearActiveSession: () => {
    set({ activeSessionId: null })
    onSessionChange?.(null)
  },

  deleteSession: async (id, options) => {
    await sessionsApi.deleteSession(id, options)
    invalidateSessionHistory(id)
    invalidateSessionSidebarQueries()
    // 删除分组会话还会改变分组计数；列表查询没有 session 前缀，单独失效。
    invalidateChatGroupQueries()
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
    invalidateSessionSidebarQueries()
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
    // session:updated 和断线后的状态修复都通过 patchSession 写入状态；
    // 分组侧栏使用独立的 React Query 缓存，不能只更新 Zustand。
    if (patch.status !== undefined) {
      invalidateSessionSidebarQueries()
    }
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
    invalidateSessionSidebarQueries()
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
    historyModeRevision.set(sessionId, (historyModeRevision.get(sessionId) ?? 0) + 1)
    set((state) => ({ modes: { ...state.modes, [sessionId]: mode } }))
  },

  togglePlanningMode: (sessionId) => {
    historyModeRevision.set(sessionId, (historyModeRevision.get(sessionId) ?? 0) + 1)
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
    const sessionIds = new Set([
      ...get().sessions.map((session) => session.id),
      ...historyGenerations.keys(),
      ...olderHistoryGenerations.keys(),
      ...olderHistoryRequests.keys(),
      ...historyReplaceQueues.keys(),
    ])
    for (const sessionId of sessionIds) invalidateSessionHistory(sessionId)
    set({
      sessions: [],
      activeSessionId: null,
      loading: false,
      modes: {},
      rewindDrafts: {},
      errorMessages: {},
      historyNextBefore: {},
      historyLoadingOlder: {},
      historyWindowRevision: {},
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
