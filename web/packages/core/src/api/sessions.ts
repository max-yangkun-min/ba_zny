import type { BackgroundTask } from "../schemas/background"
import type { MessageContent } from "../schemas/message"
import type { SessionInfo } from "../schemas/session"
import type { Task } from "../schemas/task"
import { apiFetch } from "./client"

export async function listSessions(): Promise<SessionInfo[]> {
  return apiFetch("/api/sessions")
}

export async function createSession(intent?: string): Promise<{ session_id: string }> {
  return apiFetch("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ intent: intent ?? "" }),
  })
}

export async function getSession(sessionId: string): Promise<SessionInfo> {
  return apiFetch(`/api/sessions/${sessionId}`)
}

export async function getSessionTasks(sessionId: string): Promise<Task[]> {
  return apiFetch(`/api/sessions/${sessionId}/tasks`)
}

export async function getSessionMessages(sessionId: string): Promise<
  {
    role: string
    content: MessageContent
    reasoning?: string
    tool_calls?: unknown[]
    entry_id?: string
    parent_id?: string | null
    loop_name?: string
    timestamp?: string
  }[]
> {
  return apiFetch(`/api/sessions/${sessionId}/messages`)
}

export async function getSessionCheckpoints(
  sessionId: string,
  init?: RequestInit,
): Promise<{ id: string; content: string }[]> {
  return apiFetch(`/api/sessions/${sessionId}/checkpoints`, init)
}

export async function rewindSession(
  sessionId: string,
  checkpointId: string,
): Promise<{ id: string; content: string }> {
  return apiFetch(`/api/sessions/${sessionId}/rewind`, {
    method: "POST",
    body: JSON.stringify({ checkpoint_id: checkpointId }),
  })
}

export async function deleteSession(sessionId: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/sessions/${sessionId}`, { method: "DELETE" })
}

export async function listBackgroundTasks(
  sessionId: string,
  init?: RequestInit,
): Promise<BackgroundTask[]> {
  return apiFetch(`/api/sessions/${sessionId}/background-tasks`, init)
}

export async function getBackgroundTask(
  sessionId: string,
  taskId: string,
  tail = 100,
  init?: RequestInit,
): Promise<BackgroundTask> {
  return apiFetch(`/api/sessions/${sessionId}/background-tasks/${taskId}?tail=${tail}`, init)
}

export async function stopBackgroundTask(
  sessionId: string,
  taskId: string,
): Promise<{ message: string; task?: BackgroundTask | null }> {
  return apiFetch(`/api/sessions/${sessionId}/background-tasks/${taskId}/stop`, {
    method: "POST",
  })
}

export interface FileEntry {
  name: string
  path: string
  is_dir: boolean
}

export async function listDir(sessionId: string, dirPath: string): Promise<FileEntry[]> {
  return apiFetch(`/api/sessions/${sessionId}/ls/${encodeURIComponent(dirPath)}`)
}
