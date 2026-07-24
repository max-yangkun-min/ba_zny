import { apiFetch } from "@/agent"

export interface AppDevBoardProject {
  id: number
  name: string
  description: string
  workspace_path: string
}

export function appDevBoardProjectQueryKey(sessionId: string) {
  return ["app-dev", "board-project", sessionId] as const
}

export async function fetchAppDevBoardProject(
  sessionId: string,
): Promise<AppDevBoardProject | null> {
  try {
    return await apiFetch<AppDevBoardProject>(
      `/api/agent-board/sessions/${encodeURIComponent(sessionId)}/board-project`,
    )
  } catch (error) {
    const status =
      typeof error === "object" && error !== null
        ? ((error as { status?: unknown; response?: { status?: unknown } }).status ??
          (error as { response?: { status?: unknown } }).response?.status)
        : undefined
    if (status === 404) {
      return null
    }
    throw error
  }
}
