import { create } from "zustand"
import type { Task } from "../schemas/task"
import { createClientActions, type ClientAwareState } from "./client-aware"

const EMPTY_TASKS: Task[] = []

interface TaskState extends ClientAwareState {
  tasks: Record<string, Task[]>
  setTasks: (sessionId: string, tasks: Task[]) => void
  getTasks: (sessionId: string) => Task[]
}

export const useTaskStore = create<TaskState>()((set, get) => ({
  ...createClientActions(set),
  tasks: {},

  setTasks: (sessionId, tasks) => {
    set((state) => ({
      tasks: { ...state.tasks, [sessionId]: tasks },
    }))
  },

  getTasks: (sessionId) => {
    return get().tasks[sessionId] ?? EMPTY_TASKS
  },
}))
