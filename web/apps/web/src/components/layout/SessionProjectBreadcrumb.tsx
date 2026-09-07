import { chatProjectsApi, useSessionStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Link } from "wouter"

/** Shows the owning chat project for project sessions and links back to it. */
export function SessionProjectBreadcrumb({ className = "" }: { className?: string }) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const projectId = useSessionStore((state) =>
    state.sessions.find((session) => session.id === activeSessionId)?.chat_project_id ?? null,
  )
  const projectQuery = useQuery({
    queryKey: ["chat-projects"],
    queryFn: chatProjectsApi.listChatProjects,
    enabled: Boolean(projectId),
  })
  const project = projectQuery.data?.find((item) => item.id === projectId)
  if (!project) return null

  return (
    <nav
      aria-label="会话层级"
      className={`flex min-w-0 shrink items-center gap-1 text-[13px] text-[hsl(var(--muted-foreground))] ${className}`}
    >
      <Link href="/chat" className="shrink-0 transition-colors hover:text-[hsl(var(--foreground))]">
        项目
      </Link>
      <span aria-hidden="true" className="text-[15px] leading-none">›</span>
      <Link
        href={`/chat/projects/${project.id}`}
        className="max-w-[min(28vw,240px)] truncate transition-colors hover:text-[hsl(var(--foreground))]"
        aria-label={`返回项目：${project.name}`}
        title={`返回项目：${project.name}`}
      >
        {project.name}
      </Link>
      <span aria-hidden="true" className="text-[15px] leading-none">›</span>
    </nav>
  )
}
