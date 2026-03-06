import { create } from "zustand"
import * as sessionsApi from "../api/sessions"
import { normalizeMessageContent } from "../lib/chat"
import type { SessionInfo, SessionStatus } from "../schemas/session"
import { useChatStore } from "./chat-store"
import { useTaskStore } from "./task-store"

interface SessionState {
  sessions: SessionInfo[]
  activeSessionId: string | null
  loading: boolean

  fetchSessions: () => Promise<void>
  createSession: (intent?: string) => Promise<string>
  setActiveSession: (id: string) => void
  deleteSession: (id: string) => Promise<void>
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
    sessionsApi.getSessionMessages(id).then((rawMsgs) => {
      const messages = rawMsgs
        .filter((m) => m.role !== "tool")
        .map((m) => {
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
}))
