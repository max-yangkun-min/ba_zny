import { apiFetch } from "@/agent"
import { useQueryClient } from "@tanstack/react-query"
import { lazy, Suspense, useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { appDevBoardProjectQueryKey, type AppDevBoardProject } from "./app-dev-board-project"

const AgentBoardPanel = lazy(() =>
  import("@/components/agent-board/AgentBoardPanel").then(({ AgentBoardPanel }) => ({ default: AgentBoardPanel })),
)

export function SessionTaskCreateHost({ sessionId }: { sessionId: string | null }) {
  const [project, setProject] = useState<AppDevBoardProject | null>(null)
  const [pending, setPending] = useState(false)
  const queryClient = useQueryClient()

  const close = useCallback(() => setProject(null), [])

  useEffect(() => {
    setProject(null)
  }, [sessionId])

  useEffect(() => {
    if (!sessionId) return
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<{ commandId?: string; sessionId?: string }>).detail
      if (detail?.commandId !== "create_board_task") return
      if (detail.sessionId && detail.sessionId !== sessionId) return
      setPending(true)
      void apiFetch<AppDevBoardProject>(
        `/api/agent-board/sessions/${encodeURIComponent(sessionId)}/task-container`,
      )
        .then((next) => {
          setProject(next)
          queryClient.setQueryData(appDevBoardProjectQueryKey(sessionId), next)
        })
        .catch(() => toast.error("这个对话暂时不能创建后台任务"))
        .finally(() => setPending(false))
    }
    window.addEventListener("blade:session-action", onAction)
    return () => window.removeEventListener("blade:session-action", onAction)
  }, [queryClient, sessionId])

  if (!sessionId || !project) return null
  return (
    <Suspense fallback={null}>
      <AgentBoardPanel
        key={`${sessionId}-${project.id}-${pending ? "loading" : "ready"}`}
        projectId={String(project.id)}
        project={project}
        variant="compact"
        currentSessionId={sessionId}
        externalCreate
        externalCreateOriginSessionId={sessionId}
        onExternalDialogClose={close}
      />
    </Suspense>
  )
}
