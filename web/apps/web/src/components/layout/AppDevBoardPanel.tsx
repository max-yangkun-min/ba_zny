import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { apiFetch } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { Kanban, Loader2 } from "lucide-react"

export interface AppDevBoardProject {
  id: number
  name: string
  description: string
  dir_path: string
  gitea_repo: string
}

export async function fetchAppDevBoardProject(sessionId: string): Promise<AppDevBoardProject> {
  return apiFetch<AppDevBoardProject>(
    `/api/agent-board/sessions/${encodeURIComponent(sessionId)}/board-project`,
  )
}

export function AppDevBoardPanel({ sessionId }: { sessionId: string }) {
  const projectQuery = useQuery({
    queryKey: ["app-dev", "board-project", sessionId],
    queryFn: () => fetchAppDevBoardProject(sessionId),
    enabled: Boolean(sessionId),
    staleTime: 60_000,
  })

  if (projectQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={16} className="animate-spin" />
        <span>加载看板中...</span>
      </div>
    )
  }

  if (projectQuery.isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
          <Kanban size={18} />
        </div>
        <div>
          <p className="text-sm font-medium text-[hsl(var(--foreground))]">看板加载失败</p>
          <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            当前会话暂时无法创建或读取 Agent Board 看板。
          </p>
        </div>
      </div>
    )
  }

  const project = projectQuery.data ?? null
  if (!project) return null

  return (
    <div className="h-full min-h-0 overflow-hidden p-3">
      <div className="h-full min-h-0 overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
        <AgentBoardPanel
          projectId={String(project.id)}
          project={project}
          routeBase={`/p/${project.id}/tasks`}
        />
      </div>
    </div>
  )
}
