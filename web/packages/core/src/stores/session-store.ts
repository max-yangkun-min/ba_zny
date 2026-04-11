import { create } from "zustand"
import * as sessionsApi from "../api/sessions"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"
import type { ContentBlock, TurnProjection } from "../schemas/projection"
import type { ModeId, SessionInfo, SessionStatus } from "../schemas/session"
import { setChatStoreSessionAccessor, useChatStore } from "./chat-store"
import { useTaskStore } from "./task-store"

export type SessionMode = ModeId
const DEFAULT_SESSION_MODE: SessionMode = "executing"
const DEFAULT_PENDING_CONTEXT_LABEL = "补充说明"

type QueryClientLike = {
  invalidateQueries: (options: { queryKey: readonly unknown[] }) => Promise<unknown>
}

export interface PendingContext {
  id: string
  label: string
  content: string
}

interface SessionState {
  sessions: SessionInfo[]
  activeSessionId: string | null
  loading: boolean
  modes: Record<string, SessionMode>
  rewindDrafts: Record<string, string>
  draftAppends: Record<string, string>
  pendingContexts: Record<string, PendingContext[]>
  /** Session IDs that were just created and haven't had their first history load yet */
  _freshSessions: Set<string>

  fetchSessions: () => Promise<void>
  createSession: (intent?: string) => Promise<string>
  registerCreatedSession: (session: SessionInfo, mode?: SessionMode) => void
  isFreshSession: (sessionId: string) => boolean
  setActiveSession: (id: string) => void
  clearActiveSession: () => void
  deleteSession: (id: string) => Promise<void>
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void
  updateSessionIntent: (sessionId: string, intent: string) => void
  setRewindDraft: (sessionId: string, text: string | null) => void
  appendDraftText: (sessionId: string, text: string) => void
  clearDraftAppend: (sessionId: string) => void
  addPendingContext: (sessionId: string, ctx: { label?: string; content: string }) => void
  removePendingContext: (sessionId: string, contextId: string) => void
  clearPendingContexts: (sessionId: string) => void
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

function invalidateHomeSidebarSessions() {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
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
  const { [sessionId]: _draftAppend, ...draftAppends } = state.draftAppends
  const { [sessionId]: _pendingContexts, ...pendingContexts } = state.pendingContexts

  return {
    sessions: state.sessions.filter((session) => session.id !== sessionId),
    activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
    modes,
    rewindDrafts,
    draftAppends,
    pendingContexts,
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
  if (blocks.some((block) => block.type === "planning_enter")) return "planning"
  if (blocks.some((block) => block.type === "planning_exit")) return "executing"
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
      answers[block.tool_call_id] = {
        selections: toSelectionMap(isPlainRecord(block.content) ? block.content.selections : undefined),
        custom: toCustomMap(isPlainRecord(block.content) ? block.content.custom : undefined),
      }
    }
  }

  return answers
}

function registerCreatedSessionState(
  set: (
    partial:
      | Partial<SessionState>
      | ((state: SessionState) => Partial<SessionState> | SessionState),
  ) => void,
  session: SessionInfo,
  mode: SessionMode = DEFAULT_SESSION_MODE,
) {
  useChatStore.getState().setTurns(session.id, [])
  useTaskStore.getState().setTasks(session.id, [])
  set((state) => ({
    sessions: [session, ...state.sessions.filter((item) => item.id !== session.id)],
    modes: { ...state.modes, [session.id]: state.modes[session.id] ?? mode },
    _freshSessions: new Set(state._freshSessions).add(session.id),
  }))
}

async function revalidateViewerSessions(existingSessions: SessionInfo[]): Promise<SessionInfo[]> {
  const viewerSessions = existingSessions.filter((session) => session.viewer_role === "viewer")
  if (viewerSessions.length === 0) {
    return []
  }
  const refreshed = await Promise.all(
    viewerSessions.map(async (session) => {
      try {
        return await sessionsApi.getSession(session.id)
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
  sessions: [],
  activeSessionId: null,
  loading: false,
  modes: {},
  rewindDrafts: {},
  draftAppends: {},
  pendingContexts: {},
  _freshSessions: new Set(),

  fetchSessions: async () => {
    set({ loading: true })
    try {
      const currentState = get()
      const [sessions, viewerSessions] = await Promise.all([
        sessionsApi.listSessions(),
        revalidateViewerSessions(currentState.sessions),
      ])
      const knownSessionIds = new Set(sessions.map((session) => session.id))
      const mergedSessions = [
        ...sessions,
        ...viewerSessions.filter((session) => !knownSessionIds.has(session.id)),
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
        loading: false,
        modes: currentState.modes,
        rewindDrafts: currentState.rewindDrafts,
        draftAppends: currentState.draftAppends,
        pendingContexts: currentState.pendingContexts,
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
              draftAppends: nextState.draftAppends ?? currentState.draftAppends,
              pendingContexts: nextState.pendingContexts ?? currentState.pendingContexts,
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
    } catch (error) {
      set({ loading: false })
      throw error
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
    invalidateHomeSidebarSessions()
    get()
      .fetchSessions()
      .catch(() => {})
    return session_id
  },

  registerCreatedSession: (session, mode = DEFAULT_SESSION_MODE) => {
    registerCreatedSessionState(set, session, mode)
  },

  isFreshSession: (sessionId) => get()._freshSessions.has(sessionId),

  setActiveSession: (id) => {
    set({ activeSessionId: id })
    onSessionChange?.(id)
    const tasksPromise = sessionsApi.getSessionTasks(id).catch(() => null)
    Promise.all([sessionsApi.getSessionTurns(id), tasksPromise])
      .then(([turns, tasks]) => {
        if (tasks) useTaskStore.getState().setTasks(id, tasks)
        useChatStore.getState().setAskAnswers(id, extractAskAnswers(turns))
        let inferredMode: SessionMode = DEFAULT_SESSION_MODE
        for (const turn of turns) {
          const nextMode = extractModeFromBlocks(turn.blocks)
          if (nextMode) {
            inferredMode = nextMode
          }
        }
        set((state) => {
          if (state.modes[id] == null) {
            return { modes: { ...state.modes, [id]: inferredMode } }
          }
          return state
        })

        // Skip overwriting messages for fresh sessions — the optimistic seed is
        // correct and the history response is empty; overwriting would erase any
        // message that was sent between create and this response arriving.
        const isFresh = get()._freshSessions.has(id)
        if (isFresh) {
          set((state) => {
            const next = new Set(state._freshSessions)
            next.delete(id)
            return { _freshSessions: next }
          })
          // Only apply if history is non-empty (e.g. resumed session)
          if (turns.length > 0) {
            useChatStore.getState().setTurns(id, turns)
          }
        } else {
          useChatStore.getState().setTurns(id, turns)
        }
      })
      .catch((error) => {
        if (isSessionAccessRevoked(error)) {
          handleUnreadableSession(set, get, id)
          return
        }
        console.error("Failed to load session data", error)
      })
  },

  clearActiveSession: () => {
    set({ activeSessionId: null })
    onSessionChange?.(null)
  },

  deleteSession: async (id) => {
    await sessionsApi.deleteSession(id)
    invalidateHomeSidebarSessions()
    const wasActive = get().activeSessionId === id
    await get().fetchSessions()
    if (!wasActive) {
      return
    }

    const nextId = get().sessions[0]?.id ?? null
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

  appendDraftText: (sessionId, text) => {
    if (!text) {
      return
    }

    set((state) => ({
      draftAppends: {
        ...state.draftAppends,
        [sessionId]: `${state.draftAppends[sessionId] ?? ""}${text}`,
      },
    }))
  },

  clearDraftAppend: (sessionId) => {
    set((state) => {
      const { [sessionId]: _, ...rest } = state.draftAppends
      return {
        draftAppends: rest,
      }
    })
  },

  addPendingContext: (sessionId, ctx) => {
    const content = ctx.content.trim()
    if (!content) {
      return
    }

    const label = ctx.label?.trim() || DEFAULT_PENDING_CONTEXT_LABEL
    set((state) => ({
      pendingContexts: {
        ...state.pendingContexts,
        [sessionId]: [
          ...(state.pendingContexts[sessionId] ?? []),
          {
            id: crypto.randomUUID(),
            label,
            content,
          },
        ],
      },
    }))
  },

  removePendingContext: (sessionId, contextId) => {
    set((state) => {
      const nextContexts = (state.pendingContexts[sessionId] ?? []).filter(
        (context) => context.id !== contextId,
      )
      if (nextContexts.length === 0) {
        const { [sessionId]: _, ...rest } = state.pendingContexts
        return { pendingContexts: rest }
      }

      return {
        pendingContexts: {
          ...state.pendingContexts,
          [sessionId]: nextContexts,
        },
      }
    })
  },

  clearPendingContexts: (sessionId) => {
    set((state) => {
      const { [sessionId]: _, ...rest } = state.pendingContexts
      return { pendingContexts: rest }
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
    set({
      sessions: [],
      activeSessionId: null,
      loading: false,
      modes: {},
      rewindDrafts: {},
      draftAppends: {},
      pendingContexts: {},
      _freshSessions: new Set(),
    })
    invalidateHomeSidebarSessions()
  },
}))

// Wire up lazy accessor to break circular dependency with chat-store
setChatStoreSessionAccessor(() => useSessionStore.getState().activeSessionId)
