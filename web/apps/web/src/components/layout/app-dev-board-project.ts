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
 * 只读探测（`create=false&probe=true`）：看板页签只该出现在真的派过任务的对话上，
 * 不能因为谁打开了一次右侧面板就给每个对话建一条容器。没有看板、或这个对话的运行
 * 环境不支持后台任务时都返回 null，页签就不出现。
 *
 * 这个函数是轮询的（见调用方的 `refetchInterval`），所以必须走 `probe=true` 那条
 * 纯读路径：不带 probe 时服务端每次都会重新解析运行时并对齐容器的工作区/绑定，等于
 * 让"只是看一眼"持续产生写入和 daemon 往返。探测只需要"有没有"，不需要"对齐好没有"
 * ——对齐留给真正要派任务的调用。
 */
export async function fetchAppDevBoardProject(
  sessionId: string,
): Promise<AppDevBoardProject | null> {
  try {
    return await apiFetch<AppDevBoardProject>(
      `/api/agent-board/sessions/${encodeURIComponent(sessionId)}/task-container?create=false&probe=true`,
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
