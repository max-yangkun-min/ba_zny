import { apiFetch } from "@/agent"

export interface AppDevBoardProject {
  id: number
  name: string
  description: string
  workspace_path: string
  /** 非空表示这是这个对话自己的任务看板，不是软件工厂项目。 */
  owner_session_id?: string | null
}

export function appDevBoardProjectQueryKey(sessionId: string) {
  return ["app-dev", "board-project", sessionId] as const
}

/**
 * 这个对话的任务看板：在项目里就是项目本身，普通对话就是它自己的看板。
 *
 * 只读探测（`create=false`）：看板页签只该出现在真的派过任务的对话上，不能因为
 * 谁打开了一次右侧面板就给每个对话建一条容器。没有看板、或这个对话的运行环境不
 * 支持后台任务时都返回 null，页签就不出现。
 */
export async function fetchAppDevBoardProject(
  sessionId: string,
): Promise<AppDevBoardProject | null> {
  try {
    return await apiFetch<AppDevBoardProject>(
      `/api/agent-board/sessions/${encodeURIComponent(sessionId)}/task-container?create=false`,
    )
  } catch (error) {
    const status =
      typeof error === "object" && error !== null
        ? ((error as { status?: unknown; response?: { status?: unknown } }).status ??
          (error as { response?: { status?: unknown } }).response?.status)
        : undefined
    if (status === 404 || status === 409) {
      return null
    }
    throw error
  }
}
