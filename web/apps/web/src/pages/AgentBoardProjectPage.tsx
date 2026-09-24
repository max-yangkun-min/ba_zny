import { getSocket } from "@/agent"
import { fetchGitStatus } from "@/components/agent-board/api/git"
import { fetchProject, updateProject } from "@/components/agent-board/api/projects"
import { ProjectWorkspace } from "@/components/agent-board/project/ProjectWorkspace"
import { useProjectRoute } from "@/components/agent-board/project/use-project-route"
import { queryKeys } from "@/lib/query-keys"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect } from "react"
import { useLocation } from "wouter"

export function AgentBoardProjectPage() {
  const route = useProjectRoute()
  const { projectId, activeTab, isProjectHome } = route
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()

  // 全新项目刚创建、后端记录还没落库时第一次请求可能 404：有限重试，
  // 不再「拿不到就每 2s 无限轮询」（请求出错时会一直轮下去）。
  const projectQuery = useQuery({
    queryKey: queryKeys.agentBoard.project(projectId),
    queryFn: () => fetchProject(projectId),
    enabled: !!projectId,
    retry: 5,
    retryDelay: 2_000,
  })
  const project = projectQuery.data

  useEffect(() => {
    return getSocket().onSessionUpdated((data) => {
      if (
        data.project_id !== Number(projectId) ||
        typeof data.project_name !== "string" ||
        !data.project_name.trim()
      ) {
        return
      }
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.project(projectId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects }),
      ])
    })
  }, [projectId, queryClient])

  const headerGitQuery = useQuery({
    queryKey: queryKeys.agentBoard.gitStatus(projectId),
    queryFn: () => fetchGitStatus(projectId),
    // 只有明确访问 git tab 或项目首页（首页展示「待确认文件」卡片与 Git 仓库区块）
    // 才拉这份数据；chat/board/code/publish 页都不发，避免为不展示的数据白跑这个
    // 昂贵的接口。git tab 自身的查询由 GitHistoryPanel 挂载时负责。
    enabled: !!projectId && (activeTab === "git" || isProjectHome),
  })
  const handleProjectNameChange = useCallback(
    async (name: string) => {
      const trimmed = name.trim()
      if (!project || !trimmed || trimmed === project.name) return
      await updateProject(project.id, { name: trimmed, description: project.description })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.project(projectId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projects }),
      ])
    },
    [project, projectId, queryClient],
  )
  if (!project) {
    return (
      <div className="grid h-screen place-items-center bg-background text-sm text-muted-foreground">
        {projectQuery.isError ? "项目加载失败" : "正在加载项目..."}
      </div>
    )
  }

  const workspaceInitialTab = activeTab === "board"
    ? "board"
    : activeTab === "git"
      ? "git"
      : activeTab === "code"
        ? "files"
        : activeTab === "publish"
          ? "vibe-preview"
          : activeTab === "chat"
            ? route.rightPanelParam
            : undefined
  return (
    <div className="h-screen overflow-hidden bg-card text-foreground">
      <ProjectWorkspace
        projectId={projectId}
        project={project}
        urlSessionId={route.urlSessionId}
        focus={route.chatFocus}
        targetTurnId={route.chatTurnId}
        initialChatDraft={route.chatInitialDraft}
        initialChatDraftKey={route.chatInitialDraftKey}
        workspaceInitialTab={workspaceInitialTab}
        initialBoardView={route.initialBoardView}
        projectHome={isProjectHome}
        projectView={route.projectView}
        tasksSubTab={route.tasksSubTab}
        gitStatus={headerGitQuery.data}
        gitStatusLoading={headerGitQuery.isLoading}
        gitStatusError={headerGitQuery.isError}
        onProjectNameChange={handleProjectNameChange}
        onSessionChange={(sid, options) =>
          navigate(`/p/${projectId}/chat/${sid}${options?.focus === "start" ? "?focus=start" : ""}`)
        }
      />
    </div>
  )
}
