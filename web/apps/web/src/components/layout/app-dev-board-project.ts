import { apiFetch } from "@/agent"

export interface AppDevBoardProject {
  id: number
  user_id?: string
  name: string
  description: string
  workspace_path: string
  owner_session_id?: string | null
}

export function appDevBoardProjectQueryKey(sessionId: string) {
  return ["app-dev", "board-project", sessionId] as const
}

export async function fetchAppDevBoardProject(
  sessionId: string,
): Promise<AppDevBoardProject | null> {
  return apiFetch<AppDevBoardProject | null>(
    `/api/agent-board/sessions/${encodeURIComponent(sessionId)}/task-container?create=false&probe=true`,
  )
}
