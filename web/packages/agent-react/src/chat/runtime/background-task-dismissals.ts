/**
 * 用户在本机隐藏过的后台任务（按会话）。只在这个浏览器里记：共享会话里一个人关掉完成提醒，
 * 不能替别人也关掉。
 */
import { useSyncExternalStore } from "react"

type Dismissed = Record<string, string[]>

let state: Dismissed = {}
const listeners = new Set<() => void>()
const NO_IDS: string[] = []

function emit() {
  for (const listener of [...listeners]) listener()
}

export const backgroundTaskDismissals = {
  getState: () => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  dismiss(sessionId: string, taskId: string) {
    const existing = state[sessionId] ?? []
    if (existing.includes(taskId)) return
    state = { ...state, [sessionId]: [...existing, taskId] }
    emit()
  },
  /** 换身份：清空。 */
  reset() {
    state = {}
    emit()
  },
}

export function useDismissedBackgroundTasks(sessionId: string): string[] {
  return useSyncExternalStore(
    backgroundTaskDismissals.subscribe,
    () => state[sessionId] ?? NO_IDS,
    () => state[sessionId] ?? NO_IDS,
  )
}
