export interface ProjectHomeStatsInput {
  sessions: Array<{ session_type: string }>
  tasks: Array<{ status: string }>
  publishedApps: Array<{ status: string }>
  gitChanges: Array<unknown>
  /** 服务端截断前的变更总数。缺省时退回列表长度（旧响应没有这个字段）。 */
  gitChangeTotal?: number
}

export interface ProjectHomeStats {
  conversationCount: number
  taskCount: number
  runningTaskCount: number
  runningAppCount: number
  gitChangeCount: number
}

export function buildProjectHomeStats({
  sessions,
  tasks,
  publishedApps,
  gitChanges,
  gitChangeTotal,
}: ProjectHomeStatsInput): ProjectHomeStats {
  return {
    conversationCount: sessions.filter(
      (session) => session.session_type !== "agent_board_task",
    ).length,
    taskCount: tasks.length,
    runningTaskCount: tasks.filter((task) => task.status === "running").length,
    runningAppCount: publishedApps.filter((app) =>
      app.status === "running" || app.status === "restarting"
    ).length,
    gitChangeCount: gitChangeTotal ?? gitChanges.length,
  }
}

export type RepositoryState = "loading" | "error" | "not_git" | "local" | "remote"

export function getRepositoryState(input: {
  loading: boolean
  error: boolean
  isGit?: boolean
  hasRemote?: boolean
}): RepositoryState {
  if (input.loading) return "loading"
  if (input.error) return "error"
  if (!input.isGit) return "not_git"
  return input.hasRemote ? "remote" : "local"
}

export function requireProjectHomeResponse(ok: boolean, message: string): void {
  if (!ok) throw new Error(message)
}
