import { create } from "zustand"
import * as sessionsApi from "../api/sessions"
import { agentSocket } from "../api/socket"
import { isHiddenInternalMessage, normalizeMessageContent } from "../lib/chat"
import { inferToolStatus } from "../schemas/message"
import type { SessionInfo, SessionStatus } from "../schemas/session"
import { type AgentLoopInfo, setChatStoreSessionAccessor, useChatStore } from "./chat-store"
import { useTaskStore } from "./task-store"
import { useUiStore } from "./ui-store"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"

export type SessionMode = "planning" | "executing"
const DEFAULT_SESSION_MODE: SessionMode = "executing"

interface SessionState {
  sessions: SessionInfo[]
  activeSessionId: string | null
  loading: boolean
  modes: Record<string, SessionMode>
  rewindDrafts: Record<string, string>
  /** Session IDs that were just created and haven't had their first history load yet */
  _freshSessions: Set<string>

  fetchSessions: () => Promise<void>
  createSession: (intent?: string) => Promise<string>
  setActiveSession: (id: string) => void
  deleteSession: (id: string) => Promise<void>
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void
  updateSessionIntent: (sessionId: string, intent: string) => void
  setRewindDraft: (sessionId: string, text: string | null) => void
  setMode: (sessionId: string, mode: SessionMode) => void
  togglePlanningMode: (sessionId: string) => void
  reset: () => void
}

// agentSocket will be set after socket init -- see socket.ts
let onSessionChange: ((sessionId: string) => void) | null = null
export function setOnSessionChange(fn: (sessionId: string) => void) {
  onSessionChange = fn
}

function parseAgentDescription(argumentsJson: string): string {
  try {
    return JSON.parse(argumentsJson)?.description ?? "子智能体"
  } catch {
    return "子智能体"
  }
}

function rebuildAgentLoops(
  messages: {
    role: string
    loop_name?: string
    tool_calls?: { id: string; name: string; arguments: string; status?: string }[]
    timestamp?: string
  }[],
): Record<string, AgentLoopInfo> {
  // Collect non-root loop_names
  const childLoopNames = new Set<string>()
  for (const msg of messages) {
    const ln = msg.loop_name ?? "root"
    if (ln !== "root") childLoopNames.add(ln)
  }
  if (childLoopNames.size === 0) return {}

  // Find Agent tool calls in root messages
  const agentToolCalls: { id: string; description: string; status?: string }[] = []
  for (const msg of messages) {
    if (msg.role !== "assistant" || !msg.tool_calls) continue
    if ((msg.loop_name ?? "root") !== "root") continue
    for (const tc of msg.tool_calls) {
      if (tc.name === "Agent") {
        agentToolCalls.push({
          id: tc.id,
          description: parseAgentDescription(tc.arguments),
          status: tc.status,
        })
      }
    }
  }

  // Match by order, derive loop status from tool_call status
  const loopArray = [...childLoopNames]
  const agentLoops: Record<string, AgentLoopInfo> = {}
  for (let i = 0; i < loopArray.length && i < agentToolCalls.length; i++) {
    const tcStatus = agentToolCalls[i].status
    const loopStatus: AgentLoopInfo["status"] =
      tcStatus === "cancelled" ? "cancelled" : tcStatus === "error" ? "error" : "done"
    agentLoops[loopArray[i]] = {
      toolCallId: agentToolCalls[i].id,
      description: agentToolCalls[i].description,
      status: loopStatus,
    }
  }
  return agentLoops
}

export const useSessionStore = create<SessionState>()((set, get) => ({
  sessions: [],
  activeSessionId: null,
  loading: false,
  modes: {},
  rewindDrafts: {},
  _freshSessions: new Set(),

  fetchSessions: async () => {
    set({ loading: true })
    const sessions = await sessionsApi.listSessions()
    set({ sessions, loading: false })
  },

  createSession: async (intent) => {
    const { session_id } = await sessionsApi.createSession(intent)
    useChatStore.getState().setMessages(session_id, [])
    useTaskStore.getState().setTasks(session_id, [])
    const now = new Date().toISOString()
    set((state) => ({
      sessions: [
        {
          id: session_id,
          intent: intent ?? "",
          status: "created" as const,
          created_at: now,
          updated_at: now,
        },
        ...state.sessions,
      ],
      modes: { ...state.modes, [session_id]: state.modes[session_id] ?? DEFAULT_SESSION_MODE },
      _freshSessions: new Set(state._freshSessions).add(session_id),
    }))
    get().setActiveSession(session_id)
    get()
      .fetchSessions()
      .catch(() => {})
    return session_id
  },

  setActiveSession: (id) => {
    set({ activeSessionId: id })
    onSessionChange?.(id)
    sessionsApi.getSessionMessages(id).then((rawMsgs) => {
      const PLANNING_KINDS = new Set(["planning_enter", "planning_exit"])
      const HIDDEN_KINDS = new Set(["planning_summary"])
      const askAnswers = Object.fromEntries(
        rawMsgs
          .filter((m) => (m as Record<string, unknown>).kind === "ask_user_answer")
          .flatMap((m) => {
            const data = (m as Record<string, unknown>).data as Record<string, unknown> | undefined
            if (!data) {
              return []
            }
            const toolCallId = data?.tool_call_id
            if (typeof toolCallId !== "string") {
              return []
            }
            return [
              [
                toolCallId,
                {
                  selections:
                    typeof data.selections === "object" && data.selections != null
                      ? (data.selections as AskUserAnswerData["selections"])
                      : {},
                  custom:
                    typeof data.custom === "object" && data.custom != null
                      ? (data.custom as AskUserAnswerData["custom"])
                      : {},
                } satisfies AskUserAnswerData,
              ],
            ]
          }),
      )
      const messages = rawMsgs
        .filter((m) => {
          const kind = (m as Record<string, unknown>).kind as string | undefined
          // Hide internal entries like planning_summary
          if (HIDDEN_KINDS.has(kind ?? "")) return false
          if (kind === "ask_user_answer") return false
          // Keep planning marker entries; filter out tool messages
          if (PLANNING_KINDS.has(kind ?? "")) return true
          if (
            isHiddenInternalMessage({
              role: (m.role as "user" | "assistant" | "tool" | "error") ?? "assistant",
              content: normalizeMessageContent(m.content ?? ""),
            })
          ) {
            return false
          }
          return m.role !== "tool"
        })
        .map((m) => {
          const raw = m as Record<string, unknown>
          const kind = raw.kind as string | undefined

          // Planning marker entries — render as special ChatMessage
          if (PLANNING_KINDS.has(kind ?? "")) {
            return {
              role: "assistant" as const,
              content: "",
              kind,
              entry_id: raw.entry_id as string | undefined,
              parent_id: raw.parent_id as string | null | undefined,
              loop_name: (raw.loop_name as string) ?? "root",
              timestamp: raw.timestamp as string | undefined,
              tool_calls: undefined as undefined,
            }
          }

          const reasoning =
            m.reasoning ?? ((m as Record<string, unknown>)._reasoning as string | undefined)
          return {
            role: m.role as "user" | "assistant",
            content: normalizeMessageContent(m.content ?? ""),
            ...(reasoning ? { reasoning } : {}),
            entry_id: m.entry_id,
            parent_id: m.parent_id,
            loop_name: m.loop_name ?? "root",
            timestamp: m.timestamp,
            tool_calls: (m.tool_calls as Record<string, unknown>[] | undefined)?.map((tc) => ({
              id: (tc as { id: string }).id,
              name: (tc as { function: { name: string } }).function.name,
              arguments: (tc as { function: { arguments: string } }).function.arguments,
              status: "pending" as "pending" | "done" | "error" | "cancelled",
              result: undefined as string | undefined,
            })),
          }
        })

      // Attach tool results to their matching tool_calls
      for (const raw of rawMsgs) {
        if (raw.role !== "tool") continue
        const toolCallId = (raw as Record<string, unknown>).tool_call_id as string | undefined
        for (let i = messages.length - 1; i >= 0; i--) {
          const msg = messages[i]
          if (msg.role === "assistant" && msg.tool_calls) {
            const tcIdx = toolCallId
              ? msg.tool_calls.findIndex((tc) => tc.id === toolCallId)
              : msg.tool_calls.findIndex((tc) => tc.result == null)
            if (tcIdx >= 0) {
              const resultStr =
                typeof raw.content === "string" ? raw.content : JSON.stringify(raw.content)
              msg.tool_calls[tcIdx] = {
                ...msg.tool_calls[tcIdx],
                result: resultStr,
                status: inferToolStatus(resultStr),
              }
              break
            }
          }
        }
      }

      // Finalize tool_call statuses: any still-pending after binding = done
      // (tool result was matched but status remains pending only if no tool msg existed)
      for (const msg of messages) {
        if (msg.role !== "assistant" || !msg.tool_calls) continue
        for (let i = 0; i < msg.tool_calls.length; i++) {
          if (msg.tool_calls[i].status === "pending") {
            msg.tool_calls[i] = {
              ...msg.tool_calls[i],
              status: msg.tool_calls[i].result != null ? "done" : "cancelled",
            }
          }
        }
      }

      // Infer mode from planning markers
      let inferredMode: SessionMode = DEFAULT_SESSION_MODE
      for (const msg of messages) {
        if (msg.kind === "planning_enter") inferredMode = "planning"
        else if (msg.kind === "planning_exit") inferredMode = "executing"
      }
      set((state) => {
        if (state.modes[id] == null) {
          return { modes: { ...state.modes, [id]: inferredMode } }
        }
        return state
      })

      // Auto-open plan panel when history contains an active planning phase
      // (mirrors the live socket path in chat-store.ts addPlanningMarker)
      // Guard: only apply if this session is still active (user may have switched)
      if (inferredMode === "planning" && get().activeSessionId === id) {
        const ui = useUiStore.getState()
        ui.setActiveRightTab("situation")
        if (ui.rightPanelCollapsed) {
          ui.toggleRightPanel()
        }
      }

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
        if (messages.length > 0) {
          useChatStore.getState().setAskAnswers(id, askAnswers)
          useChatStore.getState().setMessages(id, messages)
        }
      } else {
        useChatStore.getState().setAskAnswers(id, askAnswers)
        useChatStore.getState().setMessages(id, messages)
      }

      // Rebuild agentLoops from history
      const agentLoops = rebuildAgentLoops(messages)
      useChatStore.getState().setAgentLoops(id, agentLoops)

      agentSocket?.applyPendingPlanYaml(id)
    })
    sessionsApi.getSessionTasks(id).then((tasks) => {
      useTaskStore.getState().setTasks(id, tasks)
    })
  },

  deleteSession: async (id) => {
    await sessionsApi.deleteSession(id)
    const wasActive = get().activeSessionId === id
    await get().fetchSessions()
    if (wasActive) {
      const nextId = get().sessions[0]?.id ?? null
      set({ activeSessionId: nextId })
      if (nextId) {
        get().setActiveSession(nextId)
      }
    }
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

  setMode: (sessionId, mode) => {
    set((state) => ({ modes: { ...state.modes, [sessionId]: mode } }))
  },

  togglePlanningMode: (sessionId) => {
    const current = get().modes[sessionId] ?? DEFAULT_SESSION_MODE
    const next = current === "executing" ? "planning" : "executing"
    set((state) => ({ modes: { ...state.modes, [sessionId]: next } }))
  },

  reset: () => {
    set({
      sessions: [],
      activeSessionId: null,
      loading: false,
      modes: {},
      rewindDrafts: {},
      _freshSessions: new Set(),
    })
  },
}))

// Wire up lazy accessor to break circular dependency with chat-store
setChatStoreSessionAccessor(() => useSessionStore.getState().activeSessionId)
