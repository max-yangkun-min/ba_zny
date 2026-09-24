import { apiFetchResponse } from "@/agent"
import type { TaskStartInput } from "./types"

export async function fetchJson<T>(url: string, fallback: T): Promise<T> {
  const resp = await apiFetchResponse(url)
  if (!resp.ok) return fallback
  return (await resp.json()) as T
}

export function buildTaskChatDraft(task: TaskStartInput): string {
  const lines = [`请处理看板任务 #${task.taskId}：${task.title.trim()}`]
  const description = task.description.trim()
  if (description) {
    lines.push("", "任务内容：", description)
  }
  return lines.join("\n")
}
