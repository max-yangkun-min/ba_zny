import { create } from "zustand"
import * as sessionsApi from "../api/sessions"
import type { SessionInfo, SessionStatus } from "../schemas/session"
import { useChatStore } from "./chat-store"

interface SessionState {
  sessions: SessionInfo[]
  activeSessionId: string | null
  loading: boolean

  fetchSessions: () => Promise<void>
  createSession: (intent?: string) => Promise<string>
  setActiveSession: (id: string) => void
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void
  updateSessionIntent: (sessionId: string, intent: string) => void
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
    set({ activeSessionId: id })
    onSessionChange?.(id)
    // Load chat history for this session
    sessionsApi.getSessionMessages(id).then((rawMsgs) => {
      const messages = rawMsgs.map((m) => ({
        role: m.role as "user" | "assistant" | "tool",
        content: m.content ?? "",
        tool_calls: m.tool_calls?.map((tc: Record<string, unknown>) => ({
          id: (tc as { id: string }).id,
          name: (tc as { function: { name: string } }).function.name,
          arguments: (tc as { function: { arguments: string } }).function.arguments,
          status: "done" as const,
        })),
      }))
      useChatStore.getState().setMessages(id, messages)
    })
  },

  updateSessionStatus: (sessionId, status) => {
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, status } : s)),
    }))
  },

  updateSessionIntent: (sessionId, intent) => {
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, intent } : s)),
    }))
  },
}))
