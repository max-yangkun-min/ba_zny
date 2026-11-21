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
        routeTaskId={route.routeTaskId}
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
