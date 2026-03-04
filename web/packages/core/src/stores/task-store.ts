import { create } from "zustand"
import type { Task } from "../schemas/task"

const EMPTY_TASKS: Task[] = []

interface TaskState {
  tasks: Record<string, Task[]>
  setTasks: (sessionId: string, tasks: Task[]) => void
  getTasks: (sessionId: string) => Task[]
}

export const useTaskStore = create<TaskState>()((set, get) => ({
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
