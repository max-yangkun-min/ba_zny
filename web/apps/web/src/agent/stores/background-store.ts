import { create } from "zustand"
import type { BackgroundTask } from "../schemas/background"
import { createClientActions, type ClientAwareState } from "./client-aware"

interface BackgroundState extends ClientAwareState {
  tasks: Record<string, BackgroundTask[]>
  selectedTaskId: Record<string, string | null>
  dismissedTaskIds: Record<string, string[]>
  setTasks: (sessionId: string, tasks: BackgroundTask[]) => void
  upsertTask: (sessionId: string, task: BackgroundTask) => void
  selectTask: (sessionId: string, taskId: string | null) => void
  dismissTask: (sessionId: string, taskId: string) => void
}

export const useBackgroundStore = create<BackgroundState>()((set) => ({
  ...createClientActions(set),
  tasks: {},
  selectedTaskId: {},
  dismissedTaskIds: {},

  setTasks: (sessionId, tasks) =>
    set((state) => ({
      tasks: { ...state.tasks, [sessionId]: tasks },
      selectedTaskId: {
        ...state.selectedTaskId,
        [sessionId]: state.selectedTaskId[sessionId] ?? tasks[0]?.id ?? null,
      },
    })),

  upsertTask: (sessionId, task) =>
    set((state) => {
      const existing = state.tasks[sessionId] ?? []
      const index = existing.findIndex((item) => item.id === task.id)
      const next = [...existing]
      if (index >= 0) {
        next[index] = { ...next[index], ...task }
      } else {
        next.unshift(task)
      }
      return {
        tasks: { ...state.tasks, [sessionId]: next },
        selectedTaskId: {
          ...state.selectedTaskId,
          [sessionId]: state.selectedTaskId[sessionId] ?? task.id,
        },
      }
    }),

  selectTask: (sessionId, taskId) =>
    set((state) => ({
      selectedTaskId: { ...state.selectedTaskId, [sessionId]: taskId },
    })),

  dismissTask: (sessionId, taskId) =>
    set((state) => {
      const existing = state.dismissedTaskIds[sessionId] ?? []
      if (existing.includes(taskId)) return state
      return {
        dismissedTaskIds: { ...state.dismissedTaskIds, [sessionId]: [...existing, taskId] },
      }
    }),
}))
