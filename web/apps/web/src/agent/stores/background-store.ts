import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

/**
 * Client-only view state for background tasks.
 *
 * Task data itself is NOT here: React Query owns it. Keeping a second copy in
 * Zustand meant socket updates and REST refetches wrote to different caches and
 * drifted apart.
 *
 * Dismissal stays client-side on purpose — in a shared session, one viewer
 * closing a completion notice must not close it for everyone.
 */
interface BackgroundState extends ClientAwareState {
  selectedTaskId: Record<string, string | null>
  dismissedTaskIds: Record<string, string[]>
  selectTask: (sessionId: string, taskId: string | null) => void
  dismissTask: (sessionId: string, taskId: string) => void
}

export const useBackgroundStore = create<BackgroundState>()((set) => ({
  ...createClientActions(set),
  selectedTaskId: {},
  dismissedTaskIds: {},

  selectTask: (sessionId, taskId) =>
    set((state) => ({
      selectedTaskId: { ...state.selectedTaskId, [sessionId]: taskId },
    })),

  dismissTask: (sessionId, taskId) =>
    set((state) => {
      const existing = state.dismissedTaskIds[sessionId] ?? []
      if (existing.includes(taskId)) return state
      return {
        dismissedTaskIds: {
          ...state.dismissedTaskIds,
          [sessionId]: [...existing, taskId],
        },
      }
    }),
}))
