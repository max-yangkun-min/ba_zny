import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

export interface RuntimeEvent {
  id: string
  sessionId: string
  type: string
  title: string
  status: "info" | "running" | "done" | "error"
  timestamp: string
  loopName?: string
  detail?: string
}

interface RuntimeState extends ClientAwareState {
  events: Record<string, RuntimeEvent[]>
  addEvent: (sessionId: string, event: Omit<RuntimeEvent, "id" | "sessionId" | "timestamp">) => void
  clearSession: (sessionId: string) => void
}

export const useRuntimeStore = create<RuntimeState>()((set) => ({
  ...createClientActions(set),
  events: {},

  addEvent: (sessionId, event) =>
    set((state) => {
      const current = state.events[sessionId] ?? []
      const nextEvent: RuntimeEvent = {
        ...event,
        id: `${Date.now()}-${current.length}`,
        sessionId,
        timestamp: new Date().toISOString(),
      }
      return {
        events: {
          ...state.events,
          [sessionId]: [...current.slice(-59), nextEvent],
        },
      }
    }),

  clearSession: (sessionId) =>
    set((state) => ({
      events: { ...state.events, [sessionId]: [] },
    })),
}))
