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

export async function getSessionMessages(
  sessionId: string,
): Promise<{ role: string; content: string; reasoning?: string; tool_calls?: unknown[] }[]> {
  return apiFetch(`/api/sessions/${sessionId}/messages`)
}

export async function getSessionCheckpoints(
  sessionId: string,
): Promise<{ id: string; content: string }[]> {
  return apiFetch(`/api/sessions/${sessionId}/checkpoints`)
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
