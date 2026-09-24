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

/**
 * 项目对话列表：查询、页面用的可见列表、标题，以及新建 / 删除 / 改名。
 * 当前选中哪个对话由调用方持有（`setActiveSessionId` 会同步路由）。
 */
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

  // 专业设计任务仍使用自己的工作台整页。
  useEffect(() => {
    if (!urlSessionId || !sessionsQuery.data || !projectId) return
    const requested = sessionsQuery.data.find((session) => session.session_id === urlSessionId)
    if (!requested || !isEliteDesignSession(requested)) return
    const target = eliteDesignStudioPath(urlSessionId, projectId)
    const opened = window.open(target, "_blank", "noopener,noreferrer")
    if (!opened) navigate(target, { replace: true })
  }, [navigate, projectId, sessionsQuery.data, urlSessionId])

  // 侧栏拿未经本页过滤的原始列表：可见性判据只有 @/lib/design-sessions 那一份，
  // 侧栏自己会按它筛。本页各处过滤的是「聊天页模型」，两者语义不同，不要合并。
  const sidebarSessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data])
  const sessions = useMemo(() => {
    // 智能体自动执行的看板任务是后台运行现场，不进本页的对话模型；人工接管的
    // 同类任务（is_headless=false）仍需显示。专业设计任务虽然是前台会话、也进
    // 侧栏，但它走自己的工作台整页，不能被本页当成普通对话选中。
    const all = sessionsQuery.data ?? []
    const visible = all.filter(
      (session) =>
        !isEliteDesignSession(session) &&
        (session.session_type !== "agent_board_task" || session.is_headless !== true),
    )
    // 顺着卡片的「后台会话」链接点进来时，URL 指名的就是那个 headless 会话。它不
    // 进侧栏，但必须还能被 activeSession 找到，否则页面会静默回落到第一个对话，
    // 看上去像点了没反应。
    const requested = all.find(
      (session) => session.session_id === urlSessionId && !visible.includes(session),
    )
    return requested ? [requested, ...visible] : visible
  }, [sessionsQuery.data, urlSessionId])
  // 项目首页说的「对话」是人聊出来的那些。智能体自己跑的看板任务会话进协作树，
  // 但不能算进对话数，更不能被「继续最近一次对话」选中——那些会话挂在项目创建者
  // 名下，创建者一看就会跳进一个后台任务的执行现场。
  const conversationSessions = useMemo(
    () => sessions.filter((session) => !isWorkerTaskSession(session)),
    [sessions],
  )

  // 会话标题从已加载的会话缓存里取（不再有全量会话列表）。智能体自动命名等 session:updated
  // 事件由产品事件路由先写进缓存，这里只在收到标题变化时让 getSessionTitle 重新计算。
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
        // 删除失败（例如对话还在运行）时保留对话，并把后端给的原因告诉用户。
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
