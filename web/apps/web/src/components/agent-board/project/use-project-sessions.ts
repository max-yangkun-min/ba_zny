import {
  findCachedSession,
  getSocket,
  patchSessionCaches,
  registerCreatedSession,
  sessionsApi,
  useSessionStore,
} from "@/agent"
import { fetchProject, fetchProjectSessions } from "@/components/agent-board/api/projects"
import type { AgentBoardProject, AgentBoardSession, BoardTask } from "@/components/agent-board/api/types"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import { createProjectConversation, deleteProjectSession } from "@/lib/project-conversation"
import { queryKeys } from "@/lib/query-keys"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useReducer, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { APP_DEV_SOLUTION_ID, displayBizRole, isWorkerTaskSession, stashBridgePayload } from "./project-model"

export function useProjectSessions({
  projectId,
  project,
  urlSessionId,
  activeSessionId,
  setActiveSessionId,
  taskBySessionId,
}: {
  projectId: string
  project: AgentBoardProject | null
  urlSessionId: string | null
  activeSessionId: string | null
  setActiveSessionId: (sessionId: string | null, options?: { focus?: "start" }) => void
  taskBySessionId: Record<string, BoardTask>
}) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const [creatingConversation, setCreatingConversation] = useState(false)

  const sessionsQuery = useQuery({
    queryKey: queryKeys.agentBoard.projectSessions(projectId),
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })

  useEffect(() => {
    if (!urlSessionId || !sessionsQuery.data || !projectId) return
    const requested = sessionsQuery.data.find((session) => session.session_id === urlSessionId)
    if (!requested || !isEliteDesignSession(requested)) return
    const target = eliteDesignStudioPath(urlSessionId, projectId)
    const opened = window.open(target, "_blank", "noopener,noreferrer")
    if (!opened) navigate(target, { replace: true })
  }, [navigate, projectId, sessionsQuery.data, urlSessionId])

  const sidebarSessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data])
  const sessions = useMemo(() => {
    const all = sessionsQuery.data ?? []
    const visible = all.filter(
      (session) =>
        !isEliteDesignSession(session) &&
        (session.session_type !== "agent_board_task" || session.is_headless !== true),
    )
    const requested = all.find(
      (session) => session.session_id === urlSessionId && !visible.includes(session),
    )
    return requested ? [requested, ...visible] : visible
  }, [sessionsQuery.data, urlSessionId])
  const conversationSessions = useMemo(
    () => sessions.filter((session) => !isWorkerTaskSession(session)),
    [sessions],
  )

  const [titleRevision, bumpTitleRevision] = useReducer((revision: number) => revision + 1, 0)
  useEffect(
    () =>
      getSocket().onSessionUpdated((data) => {
        if (typeof data.intent === "string") bumpTitleRevision()
      }),
    [],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: titleRevision 是有意的重算触发依赖，标题本身从会话缓存读
  const getSessionTitle = useCallback(
    (factorySession: AgentBoardSession) => {
      if (isWorkerTaskSession(factorySession)) {
        const task = taskBySessionId[factorySession.session_id]
        return task?.session_intent?.trim() || task?.title || factorySession.label || "卡片后台对话"
      }
      const intent = findCachedSession(factorySession.session_id)?.intent
      const typeLabel = displayBizRole(factorySession.biz_role_id)
      if (intent && intent !== typeLabel) return intent
      return factorySession.label || typeLabel
    },
    [titleRevision, taskBySessionId],
  )

  const createConversation = useCallback(
    async (targetProjectId = projectId) => {
      const bizRoleId = "default"
      setCreatingConversation(true)
      try {
        const sessionId = await createProjectConversation(Number(targetProjectId), "")
        const now = new Date().toISOString()
        registerCreatedSession({
          id: sessionId,
          intent: "",
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: APP_DEV_SOLUTION_ID,
          biz_role_id: bizRoleId,
          is_persistent: true,
        })
        const targetProject = targetProjectId === projectId
          ? project
          : await queryClient.fetchQuery({
              queryKey: queryKeys.agentBoard.project(targetProjectId),
              queryFn: () => fetchProject(targetProjectId),
            }).catch(() => null)
        queryClient.setQueryData<AgentBoardSession[]>(queryKeys.agentBoard.projectSessions(targetProjectId), (prev) => {
          const current = prev ?? []
          const newItem: AgentBoardSession = {
            id: 0,
            project_id: Number(targetProjectId),
            session_id: sessionId,
            session_type: "conversation",
            label: "未命名",
            solution_id: APP_DEV_SOLUTION_ID,
            biz_role_id: bizRoleId,
            created_at: now,
            workspace_path: targetProject?.workspace_path ?? null,
          }
          return [newItem, ...current.filter((s) => s.session_id !== sessionId)]
        })
        stashBridgePayload(sessionId, {})
        setActiveSession(sessionId)
        void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projectSessions(targetProjectId) })
        if (targetProjectId === projectId) {
          setActiveSessionId(sessionId)
        } else {
          navigate(`/p/${targetProjectId}/chat/${sessionId}?focus=start`)
        }
      } finally {
        setCreatingConversation(false)
      }
    },
    [projectId, project, navigate, queryClient, setActiveSession, setActiveSessionId],
  )

  const removeSession = useCallback(
    async (targetProjectId: string, sessionId: string) => {
      try {
        await deleteProjectSession(Number(targetProjectId), sessionId)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "删除对话失败")
        return
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.projectSessions(targetProjectId) })
      if (targetProjectId === projectId && activeSessionId === sessionId) {
        setActiveSessionId(null)
      }
    },
    [activeSessionId, projectId, queryClient, setActiveSessionId],
  )

  const renameSession = useCallback(
    async (targetProjectId: number, sessionId: string, title: string) => {
      const updated = await sessionsApi.updateSession(sessionId, { intent: title })
      patchSessionCaches(sessionId, { intent: updated.intent, updated_at: updated.updated_at })
      queryClient.setQueryData<AgentBoardSession[]>(
        queryKeys.agentBoard.projectSessions(targetProjectId),
        (current) =>
          current?.map((session) =>
            session.session_id === sessionId ? { ...session, label: title } : session,
          ),
      )
    },
    [queryClient],
  )

  return {
    sessionsQuery,
    sidebarSessions,
    sessions,
    conversationSessions,
    getSessionTitle,
    creatingConversation,
    createConversation,
    removeSession,
    renameSession,
  }
}
