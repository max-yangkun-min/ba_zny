import { sessionsApi, useSessionStore } from "@/agent"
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

/**
 * 专业设计工作台左侧的软件工厂侧栏。
 *
 * 设计任务是项目里的一条会话，而工作台是整页——不给它侧栏，用户从这里就"掉出"
 * 软件工厂了，回不到别的对话。
 *
 * 只有这条设计会话确实挂在一个软件工厂项目上时才显示：对话自己的任务看板不是项目，
 * `/p/{id}` 那个壳根本不存在，给它挂侧栏点哪都是死链（同 `getTaskConversationUrl`
 * 里那条注释）。这里靠"看板 id 能不能在软件工厂项目列表里找到"来判定，找不到就
 * 什么都不渲染，工作台保持原来的整页形态。
 */
export function StudioFactorySidebar({
  sessionId,
  projectId: urlProjectId,
}: {
  sessionId: string
  /** 路由里带的项目号（`/p/:projectId/elite-design/:sessionId`）。没有就回头问一次
   * 这条会话的任务看板。不管从哪来，都要在软件工厂项目列表里对得上才算数。 */
  projectId?: string
}) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
  const isMobile = useMediaQuery("(max-width: 1024px)")
  // 工作台自己还有 400px 的设计对话栏和 300px 的控制栏，窄屏上再摊开侧栏就没有
  // 舞台了，所以默认跟着屏宽走；用户自己收/展过之后就听他的，不再被屏宽改回去。
  const isNarrow = useMediaQuery("(max-width: 1440px)")
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null)
  const collapsed = manualCollapsed ?? isNarrow
  const [creating, setCreating] = useState(false)

  const { data: board } = useQuery({
    queryKey: appDevBoardProjectQueryKey(sessionId),
    queryFn: () => fetchAppDevBoardProject(sessionId),
    // 路由已经带了项目号就不用再问一遍。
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
      // 侧栏自己会把专业设计任务导航到工作台，这里只处理普通对话。
      onSelectSession={(targetProjectId, targetSessionId) => {
        navigate(`/p/${targetProjectId}/chat/${targetSessionId}?focus=start`)
      }}
      onRenameSession={async (_targetProjectId, targetSessionId, title) => {
        const updated = await sessionsApi.updateSession(targetSessionId, { intent: title })
        patchSession(targetSessionId, {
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
