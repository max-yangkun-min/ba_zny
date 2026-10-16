import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { useQuery } from "@tanstack/react-query"
import { Kanban, Loader2 } from "lucide-react"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "./app-dev-board-project"

export function AppDevBoardPanel({
  sessionId,
  taskId = null,
}: {
  sessionId: string
  taskId?: number | null
}) {
  const projectQuery = useQuery({
    queryKey: appDevBoardProjectQueryKey(sessionId),
    queryFn: () => fetchAppDevBoardProject(sessionId),
    enabled: Boolean(sessionId),
    staleTime: 60_000,
  })

  if (projectQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 size={16} className="animate-spin" />
        <span>加载看板中...</span>
      </div>
    )
  }

  if (projectQuery.isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground">
          <Kanban size={18} />
        </div>
        <div>
          <p className="text-sm font-medium text-foreground">看板加载失败</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            当前会话暂时无法创建或读取 Agent Board 看板。
          </p>
        </div>
      </div>
    )
  }

  const project = projectQuery.data ?? null
  if (!project) return null

  return (
    <AgentBoardPanel
      projectId={String(project.id)}
      project={project}
      variant="compact"
      currentSessionId={sessionId}
      initialTaskId={taskId}
      routeBase={project.owner_session_id ? undefined : `/p/${project.id}/tasks`}
    />
  )
}
