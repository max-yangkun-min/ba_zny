import { create } from "zustand"
import * as sessionsApi from "../api/sessions"
import { normalizeMessageContent } from "../lib/chat"
import type { SessionInfo, SessionStatus } from "../schemas/session"
import { useChatStore } from "./chat-store"
import { useTaskStore } from "./task-store"

export type SessionMode = "planning" | "executing"

interface SessionState {
  sessions: SessionInfo[]
  activeSessionId: string | null
  loading: boolean
  modes: Record<string, SessionMode>

  fetchSessions: () => Promise<void>
  createSession: (intent?: string) => Promise<string>
  setActiveSession: (id: string) => void
  deleteSession: (id: string) => Promise<void>
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void
  updateSessionIntent: (sessionId: string, intent: string) => void
  setMode: (sessionId: string, mode: SessionMode) => void
  togglePlanningMode: (sessionId: string) => void
}

// agentSocket will be set after socket init -- see socket.ts
let onSessionChange: ((sessionId: string) => void) | null = null
export function setOnSessionChange(fn: (sessionId: string) => void) {
  onSessionChange = fn
}

export const useSessionStore = create<SessionState>()((set, get) => ({
  sessions: [],
  activeSessionId: null,
  loading: false,
  modes: {},

  fetchSessions: async () => {
    set({ loading: true })
    const sessions = await sessionsApi.listSessions()
    set({ sessions, loading: false })
  },

  createSession: async (intent) => {
    const { session_id } = await sessionsApi.createSession(intent)
    await get().fetchSessions()
    get().setActiveSession(session_id)
    return session_id
  },

  setActiveSession: (id) => {
    // Clear mode for fresh load; will be set by getSessionMode or socket event
    set((state) => {
      const { [id]: _, ...restModes } = state.modes
      return { activeSessionId: id, modes: restModes }
    })
    onSessionChange?.(id)
    sessionsApi.getSessionMessages(id).then((rawMsgs) => {
      const PLANNING_KINDS = new Set(["planning_enter", "planning_exit"])
      const HIDDEN_KINDS = new Set(["planning_summary"])
      const messages = rawMsgs
        .filter((m) => {
          const kind = (m as Record<string, unknown>).kind as string | undefined
          // Hide internal entries like planning_summary
          if (HIDDEN_KINDS.has(kind ?? "")) return false
          // Keep planning marker entries; filter out tool messages
          if (PLANNING_KINDS.has(kind ?? "")) return true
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
              status: "done" as const,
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
              msg.tool_calls[tcIdx] = {
                ...msg.tool_calls[tcIdx],
                result: typeof raw.content === "string" ? raw.content : JSON.stringify(raw.content),
              }
              break
            }
          }
        }
      }

      // Infer mode from planning markers: if last marker is planning_enter, session is in planning.
      // Default to "planning" so new sessions start in planning mode.
      let inferredMode: SessionMode = "planning"
      for (const msg of messages) {
        if (msg.kind === "planning_enter") inferredMode = "planning"
        else if (msg.kind === "planning_exit") inferredMode = "executing"
      }
      // Only apply if no toggle has already set the mode
      set((state) => {
        if (state.modes[id] != null) return state
        return { modes: { ...state.modes, [id]: inferredMode } }
      })

      useChatStore.getState().setMessages(id, messages)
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
    if (status === "interrupted") {
      useChatStore.getState().markInterrupted(sessionId)
    }
  },

  updateSessionIntent: (sessionId, intent) => {
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, intent } : s)),
    }))
  },

  setMode: (sessionId, mode) => {
    set((state) => ({ modes: { ...state.modes, [sessionId]: mode } }))
  },

  togglePlanningMode: (sessionId) => {
    const current = get().modes[sessionId] ?? "planning"
    const next = current === "executing" ? "planning" : "executing"
    set((state) => ({ modes: { ...state.modes, [sessionId]: next } }))
  },
}))
