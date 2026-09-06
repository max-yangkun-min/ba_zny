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
    <Link
      href={`/chat/projects/${project.id}`}
      className={`inline-flex min-w-0 shrink-0 items-center gap-0.5 text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))] ${className}`}
      aria-label={`返回项目：${project.name}`}
      title={`返回项目：${project.name}`}
    >
      <span className="max-w-[min(28vw,240px)] truncate">{project.name}</span>
      <span aria-hidden="true" className="text-[15px] leading-none">›</span>
    </Link>
  )
}
