import { patchSessionCaches, sessionsApi } from "@/agent"
import { fetchProjectSessions } from "@/components/agent-board/api/projects"
import { FactoryWorkspaceSidebar } from "@/components/agent-board/FactoryWorkspaceSidebar"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "@/components/layout/app-dev-board-project"
import { useMediaQuery } from "@/hooks/use-media-query"
import { fetchFactoryProjects } from "@/lib/factory-projects"
import { createProjectConversation, deleteProjectSession } from "@/lib/project-conversation"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { queryKeys } from "@/lib/query-keys"

export function StudioFactorySidebar({
  sessionId,
  projectId: urlProjectId,
}: {
  sessionId: string
  projectId?: string
}) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const isNarrow = useMediaQuery("(max-width: 1440px)")
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null)
  const collapsed = manualCollapsed ?? isNarrow
  const [creating, setCreating] = useState(false)

  const { data: board } = useQuery({
    queryKey: appDevBoardProjectQueryKey(sessionId),
    queryFn: () => fetchAppDevBoardProject(sessionId),
    enabled: Boolean(sessionId) && !isMobile && !urlProjectId,
  })
  const candidateProjectId = urlProjectId ? Number(urlProjectId) : board?.id
  const { data: projects } = useQuery({
    queryKey: ["agent-board", "projects"],
    queryFn: fetchFactoryProjects,
    enabled: candidateProjectId !== undefined && Number.isFinite(candidateProjectId),
  })
  const project =
    candidateProjectId === undefined || !Number.isFinite(candidateProjectId)
      ? undefined
      : (projects ?? []).find((item) => item.id === candidateProjectId)
  const projectId = project?.id
  const { data: sessions, isPending: sessionsPending } = useQuery({
    queryKey: queryKeys.agentBoard.projectSessions(projectId),
    queryFn: () => fetchProjectSessions(projectId as number),
    enabled: projectId !== undefined,
  })

  if (isMobile || project === undefined) return null

  return (
    <FactoryWorkspaceSidebar
      currentProject={project}
      currentSessions={sessions ?? []}
      currentSessionsLoading={sessionsPending}
      activeSessionId={sessionId}
      collapsed={collapsed}
      creatingConversation={creating}
      onToggle={() => setManualCollapsed(!collapsed)}
      onCreateConversation={async (targetProjectId) => {
        setCreating(true)
        try {
          const targetSessionId = await createProjectConversation(targetProjectId, "")
          navigate(`/p/${targetProjectId}/chat/${targetSessionId}?focus=start`)
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "新建对话失败")
        } finally {
          setCreating(false)
        }
      }}
      onSelectSession={(targetProjectId, targetSessionId) => {
        navigate(`/p/${targetProjectId}/chat/${targetSessionId}?focus=start`)
      }}
      onRenameSession={async (_targetProjectId, targetSessionId, title) => {
        const updated = await sessionsApi.updateSession(targetSessionId, { intent: title })
        patchSessionCaches(targetSessionId, {
          intent: updated.intent,
          updated_at: updated.updated_at,
        })
      }}
      onRemoveSession={(targetProjectId, targetSessionId) => {
        void deleteProjectSession(targetProjectId, targetSessionId)
          .then(() =>
            queryClient.invalidateQueries({
              queryKey: queryKeys.agentBoard.projectSessions(targetProjectId),
            }),
          )
          .catch((error) => {
            toast.error(error instanceof Error ? error.message : "删除对话失败")
          })
      }}
    />
  )
}
