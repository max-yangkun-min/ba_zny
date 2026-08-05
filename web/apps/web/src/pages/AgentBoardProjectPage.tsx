import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { CenterPanel } from "@/components/layout/CenterPanel"
import type { ChatViewClassNames } from "@/agent/components/chat/customization"
import { RightPanel, type ExtraTab } from "@/components/layout/RightPanel"
import { MobileFactoryPanelDrawer } from "@/components/mobile/factory/MobileFactoryPanelDrawer"
import {
  MobileFactoryNavigationLoading,
  startMobileFactoryNavigation,
} from "@/components/mobile/factory/MobileFactoryNavigationLoading"
import { deleteProjectSession } from "@/lib/project-conversation"
import { prependProjectContextToMessage } from "@/lib/project-message-context"
import { toast } from "sonner"
import { AgentBoardPanel } from "@/components/agent-board/AgentBoardPanel"
import { DiffView } from "@/components/agent-board/git-graph/DiffView"
import { GitGraphSection } from "@/components/agent-board/git-graph/GitGraphSection"
import {
  FactoryWorkspaceSidebar,
} from "@/components/agent-board/FactoryWorkspaceSidebar"
import { useMediaQuery } from "@/hooks/use-media-query"
import { factoryProjectSessionPath } from "@/lib/factory-project-navigation"
import { solutionRouteSegment } from "@/lib/solution-route"
import {
  apiFetchResponse,
  getSocket,
  sessionsApi,
  useAuthStore,
  useChatStore,
  useConnectionStore,
  useSessionStore,
  type MessageContent,
  resolveTextPreviewType,
  buildBinaryPreviewTarget,
  getSessionSqlitePath,
  isOfficePdfPreviewable,
  isSqlitePreviewable,
  getAuthedUrl,
  type PreviewTarget,
} from "@/agent"
import type { PublishedApp } from "@/agent"
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query"
import { ProjectMembersPanel } from "@/components/agent-board/ProjectMembers"
import { MyTodosView } from "@/components/agent-board/MyTodosView"
import { ProjectTasksView } from "@/components/agent-board/ProjectTasksView"
import { ReadOnlyPreview } from "@/components/preview/ReadOnlyPreview"
import {
  ArrowUpRight,
  CalendarDays,
  Check,
  ChevronRight,
  Code2,
  Copy,
  Files,
  FolderGit2,
  GitBranch,
  RefreshCw,
  LayoutGrid,
  Loader2,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  Rocket,
  Save,
  Users,
  X,
} from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useRoute, useSearch } from "wouter"
import {
  FileTree,
  FileTreeFile,
  FileTreeFolder,
} from "@/components/ai-elements/file-tree"
import {
  fetchProjectDirEntries,
  fetchProjectFile,
  fetchSessionDirEntries,
  fetchSessionFile,
  saveSessionFile,
  type AgentBoardDirEntry,
} from "./agent-board-api"
import { factoryChatClassNames } from "@/components/layout/factory-chat-layout"
import { projectRefetchInterval, shouldRefetchProjectOnCodeTab } from "./project-refresh"
import { useRightPanelReveal } from "@/components/layout/use-right-panel-reveal"
import {
  buildProjectHomeStats,
  getRepositoryState,
  requireProjectHomeResponse,
} from "./project-home-model"

// ── Types & API ────────────────────────────────────────────────────────────

const API = "/api/agent-board"
const APP_DEV_SOLUTION_ID = "app-dev"
const PROJECT_BRIDGE_KEY_PREFIX = "agent-board-project-session-init"
const MonacoCodeView = lazy(async () => ({
  default: (await import("@/components/preview/MonacoCodeView")).MonacoCodeView,
}))

interface AgentBoardProject {
  id: number
  user_id?: string
  name: string
  description: string
  workspace_path: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
}

interface AgentBoardSession {
  id: number
  project_id: number
  session_id: string
  session_type: string
  label: string
  solution_id: string
  biz_role_id: string
  created_at: string
  is_headless?: boolean
  board_task_id?: number | null
  owner_user_id?: string | null
  owner_username?: string | null
  owner_display_name?: string | null
}

interface AgentBoardBoardTask {
  id: number
  project_id: number
  title: string
  description: string
  status: string
  assignee_type: "user" | "agent"
  assignee_name: string
  assignee_user_id: string | null
  origin_owner_user_id: string | null
  agent_config_id: number | null
  session_id: string | null
  origin_session_id: string | null
  solution_id: string | null
  biz_role_id: string | null
  session_intent?: string
  created_at: string
  updated_at: string
}

interface AgentBoardBoardTaskChangedEvent {
  project_id?: number
  action?: "created" | "updated" | "deleted"
  task?: AgentBoardBoardTask
}

interface AgentBoardGitChange {
  path: string
  index_status: string
  worktree_status: string
  status: "modified" | "staged" | "untracked"
}

interface AgentBoardGitStatus {
  is_git: boolean
  has_project_repo: boolean
  project_repo: string
  branch: string
  remote_url: string
  changes: AgentBoardGitChange[]
}

const BIZ_ROLE_DISPLAY_NAME: Record<string, string> = {
  default: "开发智能体",
}

function displayBizRole(bizRoleId: string): string {
  return BIZ_ROLE_DISPLAY_NAME[bizRoleId] ?? bizRoleId
}

async function fetchProject(id: string): Promise<AgentBoardProject> {
  const resp = await apiFetchResponse(`${API}/projects/${id}`)
  if (!resp.ok) throw new Error("Failed to load project")
  return resp.json()
}

async function fetchProjectSessions(projectId: string): Promise<AgentBoardSession[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/sessions`)
  requireProjectHomeResponse(resp.ok, "项目对话加载失败")
  return resp.json()
}

async function updateProjectName(project: AgentBoardProject, name: string): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${project.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, description: project.description }),
  })
  if (!resp.ok) throw new Error("项目名称修改失败")
}

async function fetchBoardTasks(projectId: string): Promise<AgentBoardBoardTask[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks`)
  requireProjectHomeResponse(resp.ok, "项目任务加载失败")
  return resp.json()
}


async function updateBoardTask(projectId: string, taskId: number, payload: Record<string, unknown>): Promise<AgentBoardBoardTask> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/board-tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to update board task")
  return resp.json()
}


async function fetchProjectPublishedApps(projectId: string): Promise<PublishedApp[]> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/published-apps`)
  requireProjectHomeResponse(resp.ok, "项目发布状态加载失败")
  const data: { items: PublishedApp[] } = await resp.json()
  return data.items
}

async function registerSession(
  projectId: string,
  payload: {
    session_id: string
    session_type: string
    label: string
    solution_id: string
    biz_role_id: string
  },
): Promise<AgentBoardSession> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("Failed to register session")
  return resp.json()
}

function isManagerConversationSession(session: AgentBoardSession) {
  return !isWorkerTaskSession(session)
}

function isWorkerTaskSession(session: AgentBoardSession) {
  return session.session_type === "agent_board_task"
}

function sortDirEntries(entries: AgentBoardDirEntry[]) {
  return [...entries].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
    return a.name.localeCompare(b.name, "zh-CN")
  })
}

async function saveProjectFile(projectId: string, filePath: string, content: string): Promise<void> {
  const resp = await apiFetchResponse(`/api/agent-board/projects/${projectId}/files/${encodeURIComponent(filePath)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  })
  if (!resp.ok) throw new Error("Failed to save file")
}

async function fetchGitStatus(projectId: string): Promise<AgentBoardGitStatus> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/status`)
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

async function initProjectGit(projectId: string): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/init`, { method: "POST" })
  if (!resp.ok) throw new Error(await resp.text())
}

async function stageProjectChanges(projectId: string): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/stage`, { method: "POST" })
  if (!resp.ok) throw new Error(await resp.text())
}

async function stageProjectChange(projectId: string, path: string): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/stage-file`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  })
  if (!resp.ok) throw new Error(await resp.text())
}

async function commitAndPushProject(projectId: string, message: string): Promise<void> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/commit-push`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  })
  if (!resp.ok) throw new Error(await resp.text())
}

async function fetchGitFileDiff(projectId: string, path: string): Promise<{ type: "new" | "diff"; content: string; truncated?: boolean }> {
  const resp = await apiFetchResponse(`${API}/projects/${projectId}/git/diff?path=${encodeURIComponent(path)}`)
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

// ── Agent config (from DB) ─────────────────────────────────────────────────

interface AgentBoardAgentConfig {
  id: number
  project_id: number
  agent_key: string
  alias: string
  solution_id: string
  biz_role_id: string
  sort_order: number
  created_at: string
  updated_at: string
}

async function fetchAgentConfigs(projectId: string): Promise<AgentBoardAgentConfig[]> {
  const resp = await fetch(`${API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) return []
  return resp.json()
}

type TabKey = "chat" | "board" | "code" | "git" | "publish"

function getProjectDisplayName(project: AgentBoardProject | null | undefined) {
  const rawName = project?.name?.trim()
  if (!rawName) return "加载中..."
  const head = rawName.split(/[：:]/)[0]?.trim() || rawName
  const cleaned = head
    .replace(/[-_]?UI[-_]?\d+/i, "")
    .replace(/[：:\-_\s]+$/g, "")
    .trim()
  return cleaned || head
}

function getProjectPathDisplayName(fallbackPath: string) {
  return fallbackPath.split("/").filter(Boolean).at(-1) || fallbackPath
}

// ── Main component ─────────────────────────────────────────────────────────

export function AgentBoardProjectPage() {
  const [, paramsProjectTask] = useRoute("/p/:projectId/tasks/:taskId")
  const [, paramsProjectTasks] = useRoute("/p/:projectId/tasks")
  const [, paramsProjectChatSession] = useRoute("/p/:projectId/chat/:sessionId")
  const [, paramsProjectChat] = useRoute("/p/:projectId/chat")
  const [, paramsProjectGit] = useRoute("/p/:projectId/git")
  const [, paramsProjectFiles] = useRoute("/p/:projectId/files")
  const [, paramsProjectPublish] = useRoute("/p/:projectId/publish")
  const [, paramsProjectMembers] = useRoute("/p/:projectId/members")
  const [, paramsProjectMyTodos] = useRoute("/p/:projectId/my-todos")
  const [, paramsProjectHome] = useRoute("/p/:projectId")
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const search = useSearch()
  const projectId =
    paramsProjectTask?.projectId ??
    paramsProjectTasks?.projectId ??
    paramsProjectChatSession?.projectId ??
    paramsProjectChat?.projectId ??
    paramsProjectGit?.projectId ??
    paramsProjectFiles?.projectId ??
    paramsProjectPublish?.projectId ??
    paramsProjectMembers?.projectId ??
    paramsProjectMyTodos?.projectId ??
    paramsProjectHome?.projectId ??
    ""
  const activeTab: TabKey = paramsProjectTask || paramsProjectTasks
    ? "board"
    : paramsProjectGit
      ? "git"
      : paramsProjectFiles
        ? "code"
        : paramsProjectPublish
          ? "publish"
          : "chat"
  const urlSessionId = paramsProjectChatSession?.sessionId ?? null
  // /tasks/<段> 既可能是 4 个 tab 关键字，也可能是数字任务 id（任务详情）。
  const TASK_TAB_KEYS = ["tree", "types", "time-line", "my-todos"] as const
  const taskSegment = paramsProjectTask?.taskId ?? ""
  const isTaskTabKeyword = (TASK_TAB_KEYS as readonly string[]).includes(taskSegment)
  const tasksSubTab: (typeof TASK_TAB_KEYS)[number] | null = paramsProjectTasks
    ? "types" // 裸 /tasks 默认状态看板
    : isTaskTabKeyword
      ? (taskSegment as (typeof TASK_TAB_KEYS)[number])
      : null
  const routeTaskId =
    paramsProjectTask && !isTaskTabKeyword && /^\d+$/.test(taskSegment)
      ? Number(taskSegment)
      : null
  const searchParams = new URLSearchParams(search)
  const initialBoardView = searchParams.get("view") === "list" ? "list" : "board"
  const chatFocus = searchParams.get("focus") === "start" ? "start" : null
  const chatTurnId = searchParams.get("turn") || null
  const draftFromUrl = searchParams.get("draft")?.trim() || ""
  const [chatDraft, setChatDraft] = useState<{ sessionId: string; text: string } | null>(() =>
    urlSessionId && draftFromUrl ? { sessionId: urlSessionId, text: draftFromUrl } : null,
  )
  useEffect(() => {
    if (!draftFromUrl || !urlSessionId || typeof window === "undefined") return
    setChatDraft({ sessionId: urlSessionId, text: draftFromUrl })
    const nextParams = new URLSearchParams(window.location.search)
    nextParams.delete("draft")
    const nextSearch = nextParams.toString()
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`,
    )
  }, [draftFromUrl, urlSessionId])
  const chatInitialDraft = chatDraft?.sessionId === urlSessionId ? chatDraft.text : ""
  const chatInitialDraftKey = chatDraft?.sessionId === urlSessionId ? chatDraft.sessionId : undefined
  const isProjectHome = Boolean(paramsProjectHome)
  const projectView: "members" | "my-todos" | "tasks" | null = paramsProjectMembers
    ? "members"
    : paramsProjectMyTodos
      ? "my-todos"
      : tasksSubTab
        ? "tasks"
        : null

  const projectQuery = useQuery({
    queryKey: ["agent-board", "project", projectId],
    queryFn: () => fetchProject(projectId),
    enabled: !!projectId,
    refetchInterval: (query) =>
      projectRefetchInterval({
        activeTab,
        hasRepo: Boolean(query.state.data),
      }),
  })

  const project = projectQuery.data
  const projectHasRepo = Boolean(project)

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
        queryClient.invalidateQueries({ queryKey: ["agent-board", "project", projectId] }),
        queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] }),
      ])
    })
  }, [projectId, queryClient])

  useEffect(() => {
    if (!projectId || !shouldRefetchProjectOnCodeTab({ activeTab, hasRepo: projectHasRepo })) {
      return
    }
    void projectQuery.refetch()
  }, [activeTab, projectHasRepo, projectId, projectQuery.refetch])

  const headerGitQuery = useQuery({
    queryKey: ["agent-board", "git-status", projectId],
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
    staleTime: 30_000,
  })
  const headerGit = headerGitQuery.data
  const handleProjectNameChange = useCallback(
    async (name: string) => {
      const trimmed = name.trim()
      if (!project || !trimmed || trimmed === project.name) return
      await updateProjectName(project, trimmed)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["agent-board", "project", projectId] }),
        queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] }),
      ])
    },
    [project, projectId, queryClient],
  )
  if (!project) {
    return (
      <div className="grid h-screen place-items-center bg-[hsl(var(--background))] text-sm text-[hsl(var(--muted-foreground))]">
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
            ? searchParams.get("right_panel") || undefined
            : undefined
  return (
    <div className="h-screen overflow-hidden bg-[hsl(var(--card))] text-[hsl(var(--foreground))]">
      <ChatPanel
        projectId={projectId}
        project={project ?? null}
        urlSessionId={urlSessionId}
        focus={chatFocus}
        targetTurnId={chatTurnId}
        initialChatDraft={chatInitialDraft}
        initialChatDraftKey={chatInitialDraftKey}
        workspaceInitialTab={workspaceInitialTab}
        initialTaskId={routeTaskId}
        initialBoardView={initialBoardView}
        projectHome={isProjectHome}
        projectView={projectView}
        tasksSubTab={tasksSubTab}
        gitStatus={headerGit}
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

// ── Chat Panel ─────────────────────────────────────────────────────────────

function normalizeText(value?: string | null) {
  const text = (value ?? "").trim()
  return text.length > 0 ? text : ""
}

function stashBridgePayload(
  sessionId: string,
  payload: { draftAppend?: string | null },
) {
  if (typeof window === "undefined") return
  localStorage.setItem(`${PROJECT_BRIDGE_KEY_PREFIX}:${sessionId}`, JSON.stringify(payload))
}

function getMessageContentText(content: MessageContent): string {
  if (typeof content === "string") return content.trim()
  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim()
}

function ChatPanel({
  projectId,
  project,
  urlSessionId,
  focus,
  targetTurnId,
  initialChatDraft,
  initialChatDraftKey,
  workspaceInitialTab,
  initialBoardView,
  projectHome = false,
  projectView = null,
  tasksSubTab = null,
  gitStatus,
  gitStatusLoading = false,
  gitStatusError = false,
  onProjectNameChange,
  onSessionChange,
}: {
  projectId: string
  project: AgentBoardProject | null
  urlSessionId: string | null
  focus: "start" | null
  targetTurnId: string | null
  initialChatDraft?: string
  initialChatDraftKey?: string
  workspaceInitialTab?: string
  initialTaskId?: number | null
  initialBoardView?: "board" | "list"
  projectHome?: boolean
  projectView?: "members" | "my-todos" | "tasks" | null
  tasksSubTab?: "tree" | "types" | "time-line" | "my-todos" | null
  gitStatus?: AgentBoardGitStatus
  gitStatusLoading?: boolean
  gitStatusError?: boolean
  onProjectNameChange?: (name: string) => Promise<void>
  onSessionChange: (sessionId: string, options?: { focus?: "start" }) => void
}) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const currentUserId = useAuthStore((s) => s.user?.id)
  const registerCreatedSession = useSessionStore((s) => s.registerCreatedSession)
  const [activeSessionId, setActiveSessionIdRaw] = useState<string | null>(urlSessionId)
  // 点标题旁看板任务号 → 弹出该任务详情浮层（复用 AgentBoardPanel 的外部弹层）。
  const [boardDialogTaskId, setBoardDialogTaskId] = useState<number | null>(null)
  const [showLeftPanel, setShowLeftPanel] = useState(true)
  const [showRightPanel, setShowRightPanel] = useState(false)
  const [mobileOpeningSessionId, setMobileOpeningSessionId] = useState<string | null>(null)
  const activeSessionItemRef = useRef<HTMLDivElement | null>(null)
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const isCompactScreen = useMediaQuery("(max-width: 900px)")
  const isNarrowScreen = useMediaQuery("(max-width: 1440px)")
  const effectiveShowLeftPanel = showLeftPanel && !isCompactScreen && !isMobile
  const effectiveShowRightPanel = showRightPanel && !isCompactScreen && !isMobile
  const compactShowingRightPanel = isCompactScreen && !isMobile && showRightPanel
  useEffect(() => {
    if (projectHome) {
      setActiveSessionIdRaw(null)
    } else if (urlSessionId) {
      setActiveSessionIdRaw(urlSessionId)
    }
  }, [projectHome, urlSessionId])
  useEffect(() => {
    if (isCompactScreen || isMobile) {
      setShowLeftPanel(false)
      setShowRightPanel(false)
      return
    }
    setShowLeftPanel(true)
  }, [isCompactScreen, isMobile])
  const setRightPanelOpen = useCallback(
    (open: boolean) => {
      setShowRightPanel(open)
      const shouldCollapseLeft = isNarrowScreen ||
        (typeof window !== "undefined" && window.matchMedia("(max-width: 1440px)").matches)
      if (open && shouldCollapseLeft) setShowLeftPanel(false)
    },
    [isNarrowScreen],
  )
  const revealRightPanel = useCallback(() => setRightPanelOpen(true), [setRightPanelOpen])
  useEffect(() => {
    if (isNarrowScreen && showRightPanel) setShowLeftPanel(false)
  }, [isNarrowScreen, showRightPanel])
  const setActiveSessionId = useCallback(
    (sid: string | null, options?: { focus?: "start" }) => {
      setActiveSessionIdRaw(sid)
      if (sid) {
        onSessionChange(sid, options)
      }
    },
    [onSessionChange],
  )
  const [creatingType, setCreatingType] = useState<string | null>(null)

  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const patchSession = useSessionStore((s) => s.patchSession)

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const boardTasksQuery = useQuery({
    queryKey: ["agent-board", "board-tasks", projectId],
    queryFn: () => fetchBoardTasks(projectId),
    enabled: !!projectId,
    refetchInterval: 10_000,
  })
  const publishedAppsQuery = useQuery({
    queryKey: ["agent-board", "published-apps", projectId],
    queryFn: () => fetchProjectPublishedApps(projectId),
    enabled: projectHome && !!projectId,
  })

  useEffect(() => {
    if (!projectId) return
    const socket = getSocket()
    const projectIdNumber = Number(projectId)
    const queryKey = ["agent-board", "board-tasks", projectId] as const
    const applyTaskChange = (event: AgentBoardBoardTaskChangedEvent) => {
      if (event.project_id !== projectIdNumber || !event.task) return
      const changedTask = event.task
      queryClient.setQueryData<AgentBoardBoardTask[]>(queryKey, (current) => {
        const tasks = current ?? []
        if (event.action === "deleted") {
          return tasks.filter((task) => task.id !== changedTask.id)
        }
        const existingIndex = tasks.findIndex((task) => task.id === changedTask.id)
        if (existingIndex === -1) return [...tasks, changedTask]
        return tasks.map((task, index) => (index === existingIndex ? changedTask : task))
      })
    }

    socket.subscribeAgentBoardProject(projectIdNumber)
    const offTaskChanged = socket.onAgentBoardTaskChanged(applyTaskChange)
    return () => {
      offTaskChanged()
      socket.unsubscribeAgentBoardProject(projectIdNumber)
    }
  }, [projectId, queryClient])

  const boardTasks = boardTasksQuery.data ?? []
  // 只统计「本对话直接派生」且正在跑的智能体任务，不含项目内其它对话的任务。
  const runningAgentTaskCount = boardTasks.filter(
    (task) =>
      task.assignee_type === "agent" &&
      task.status === "running" &&
      task.origin_session_id != null &&
      task.origin_session_id === activeSessionId,
  ).length
  const [workspaceTabRequest, setWorkspaceTabRequest] = useState({
    tab: workspaceInitialTab,
    activationId: 0,
  })
  // 「有应用预览就落在预览，否则落在文件」只是默认落位建议：用户自己选过的页签
  // 只要在本会话可用就优先，页签不可用（例如记着「浏览器」但这个会话智能体没开过）
  // 时才轮到它，不能让记忆把会话顶到一个空面板上。
  const [workspaceDefaultTab, setWorkspaceDefaultTab] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!workspaceInitialTab) {
      // 路由不再指定页签了（例如从 /p/:id/git 回到普通对话）：必须把上一次的强制请求清掉。
      // 留着它等于让一条已经不成立的「路由指定」永久压着默认落位和用户记住的页签。
      setWorkspaceTabRequest((current) =>
        current.tab === undefined ? current : { ...current, tab: undefined },
      )
      return
    }
    setWorkspaceTabRequest((current) => ({
      tab: workspaceInitialTab,
      activationId: current.activationId + 1,
    }))
  }, [workspaceInitialTab])
  // 用户手动点右侧页签 → 写进 URL 的 right_panel 参数（replace，保留其它 query），
  // 刷新时据此恢复；自动跳转不会触发这里，不影响 chat 动态切页签。
  const handleRightPanelTabChange = useCallback(
    (tabId: string) => {
      const params = new URLSearchParams(window.location.search)
      params.set("right_panel", tabId)
      navigate(`${window.location.pathname}?${params.toString()}`, { replace: true })
    },
    [navigate],
  )
  const taskBySessionId = useMemo(
    () =>
      Object.fromEntries(
        boardTasks
          .filter((item): item is AgentBoardBoardTask & { session_id: string } => Boolean(item.session_id))
          .map((item) => [item.session_id, item]),
      ),
    [boardTasks],
  )
  const sessions = useMemo(() => {
    const allSessions = sessionsQuery.data ?? []
    // 默认显示所有"人发起"的会话（含人从看板任务发起的交互式会话）；只有智能体
    // 自动跑的 headless 看板会话不进列表——除非正在查看它。
    const visible = allSessions.filter(
      (session) => isManagerConversationSession(session) || session.is_headless !== true,
    )
    const activeHidden = allSessions.find(
      (session) => session.session_id === urlSessionId && !visible.includes(session),
    )
    return activeHidden ? [activeHidden, ...visible] : visible
  }, [sessionsQuery.data, urlSessionId])
  // 项目首页与任务/成员/我的待办等项目级视图都不默认选中任何对话（避免选到
  // 别人的会话显示奇怪）；只有真正的对话视图才在无指定会话时回落到第一个。
  const activeSession =
    projectHome || projectView !== null
      ? null
      : (sessions.find((s) => s.session_id === activeSessionId) ?? sessions[0] ?? null)
  useRightPanelReveal(
    revealRightPanel,
    Boolean(activeSession) && !projectHome && projectView === null,
  )
  useEffect(() => {
    if (mobileOpeningSessionId && activeSession?.session_id === mobileOpeningSessionId) {
      setMobileOpeningSessionId(null)
    }
  }, [activeSession?.session_id, mobileOpeningSessionId])
  const previewSessionQuery = useQuery({
    queryKey: ["app-dev-preview-session", activeSession?.session_id],
    queryFn: ({ signal }) => sessionsApi.getSession(activeSession!.session_id, { signal }),
    enabled: Boolean(activeSession?.session_id) && !workspaceInitialTab,
    staleTime: 0,
  })
  const previewDecisionSessionRef = useRef<string | null>(null)
  useEffect(() => {
    const sessionId = activeSession?.session_id ?? null
    if (workspaceInitialTab) {
      setRightPanelOpen(true)
      return
    }
    if (!sessionId) {
      previewDecisionSessionRef.current = null
      setRightPanelOpen(false)
      return
    }
    if (previewDecisionSessionRef.current !== sessionId) {
      previewDecisionSessionRef.current = null
      setRightPanelOpen(false)
    }
    if (previewSessionQuery.isFetching || !previewSessionQuery.data) return
    if (previewDecisionSessionRef.current === sessionId) return
    previewDecisionSessionRef.current = sessionId
    const hasPreview = Boolean(previewSessionQuery.data.preview_url?.trim())
    setRightPanelOpen(!isMobile)
    setWorkspaceDefaultTab(hasPreview ? "vibe-preview" : "files")
  }, [activeSession?.session_id, previewSessionQuery.data, isMobile, previewSessionQuery.isFetching, setRightPanelOpen, workspaceInitialTab])
  useEffect(() => {
    if (!activeSession) return
    setActiveSession(activeSession.session_id)
  }, [activeSession, setActiveSession])
  useEffect(() => {
    if (!activeSession || activeSession.session_id !== activeSessionId || !effectiveShowLeftPanel) return
    const frame = window.requestAnimationFrame(() => {
      activeSessionItemRef.current?.scrollIntoView({ block: "nearest" })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activeSession, activeSessionId, effectiveShowLeftPanel])
  // Read session intents from session store (auto-generated titles)
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const getSessionTitle = useCallback(
    (factorySession: AgentBoardSession) => {
      if (isWorkerTaskSession(factorySession)) {
        const task = taskBySessionId[factorySession.session_id]
        return task?.session_intent?.trim() || task?.title || factorySession.label || "卡片后台对话"
      }
      const storeSession = allStoreSessions.find((s) => s.id === factorySession.session_id)
      const intent = storeSession?.intent
      const typeLabel = displayBizRole(factorySession.biz_role_id)
      if (intent && intent !== typeLabel) return intent
      return factorySession.label || typeLabel
    },
    [allStoreSessions, taskBySessionId],
  )

  const createConversation = useCallback(
    async (targetProjectId = projectId) => {
      const solutionId = "app-dev"
      const bizRoleId = "default"
      setCreatingType(bizRoleId)
      try {
        const resp = await apiFetchResponse("/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            intent: "",
            solution_id: solutionId,
            biz_role_id: bizRoleId,
          }),
        })
        if (!resp.ok) throw new Error("创建会话失败")
        const { session_id: sessionId } = (await resp.json()) as { session_id: string }
        const now = new Date().toISOString()
        registerCreatedSession({
          id: sessionId,
          intent: "",
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: solutionId,
          biz_role_id: bizRoleId,
          is_persistent: true,
        })
        try {
          await registerSession(targetProjectId, {
            session_id: sessionId,
            session_type: "conversation",
            label: "未命名",
            solution_id: solutionId,
            biz_role_id: bizRoleId,
          })
        } catch (error) {
          // 关联项目失败时删掉刚建的空会话，否则每次重试都会留下一个孤立草稿。
          await useSessionStore
            .getState()
            .deleteSession(sessionId, { deleteWorkspace: true })
            .catch(() => undefined)
          throw error
        }
        queryClient.setQueryData<AgentBoardSession[]>(["agent-board", "sessions", targetProjectId], (prev) => {
          const current = prev ?? []
          const newItem: AgentBoardSession = {
            id: 0,
            project_id: Number(targetProjectId),
            session_id: sessionId,
            session_type: "conversation",
            label: "未命名",
            solution_id: solutionId,
            biz_role_id: bizRoleId,
            created_at: now,
          }
          return [newItem, ...current.filter((s) => s.session_id !== sessionId)]
        })
        stashBridgePayload(sessionId, {})
        setActiveSession(sessionId)
        void queryClient.invalidateQueries({ queryKey: ["agent-board", "sessions", targetProjectId] })
        if (targetProjectId === projectId) {
          setActiveSessionId(sessionId)
        } else {
          navigate(`/p/${targetProjectId}/chat/${sessionId}?focus=start`)
        }
      } finally {
        setCreatingType(null)
      }
    },
    [
      projectId,
      navigate,
      queryClient,
      registerCreatedSession,
      setActiveSession,
      setActiveSessionId,
    ],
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
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "sessions", targetProjectId] })
      if (targetProjectId === projectId && activeSessionId === sessionId) {
        setActiveSessionId(null)
      }
    },
    [activeSessionId, projectId, queryClient, setActiveSessionId],
  )

  const factoryExtraTabs = useMemo<ExtraTab[]>(() => {
    const tabs: ExtraTab[] = []
    if (project && (boardTasks.length > 0 || workspaceInitialTab === "board")) {
      tabs.push({
        id: "board",
        label: "任务进度",
        render: () => (
          <AgentBoardPanel
            projectId={projectId}
            project={project}
            variant="compact"
            initialView={initialBoardView}
            currentSessionId={activeSessionId}
          />
        ),
      })
    }
    // 「指派给我」与「成员」已迁移到项目首页卡片（/p/:id/my-todos、/p/:id/members），
    // 不再作为右侧面板 tab。
    if (project) {
      tabs.push({
        id: "git",
        label: "文件变更",
        render: () => (
          <GitChangesPanel
            project={project}
            sessionId={activeSession?.session_id ?? null}
            runningWorkerCount={runningAgentTaskCount}
          />
        ),
      })
    }
    // 「版本记录」的有无取决于工作目录里到底有没有 .git，而不是"这是不是一个项目"。
    // 没有 .git 时它只能是一张空面板，纯噪音；「文件变更」不一样，它在没有 .git 时
    // 仍然列出未跟踪文件、并提供初始化入口，所以照常显示。
    // 只有明确查出来「没有 .git」才隐藏：状态还没回来或请求失败时保持显示，
    // 否则一次 status 超时就会让真有仓库的项目丢掉整个版本记录入口和它的重试界面。
    if (project && gitStatus?.is_git !== false) {
      tabs.push({
        id: "git-history",
        label: "版本记录",
        render: () => (
          <GitHistoryPanel
            project={project}
            sessionId={activeSession?.session_id ?? null}
            runningWorkerCount={runningAgentTaskCount}
            restoreSession={
              // 看板任务的后台会话是只读围观视图，不能作为恢复指令的目标
              activeSession && !isWorkerTaskSession(activeSession)
                ? { id: activeSession.session_id }
                : null
            }
          />
        ),
      })
    }
    return tabs
  }, [
    activeSession,
    activeSessionId,
    boardTasks.length,
    gitStatus?.is_git,
    initialBoardView,
    projectId,
    project,
    runningAgentTaskCount,
    workspaceInitialTab,
  ])

  // 打开右侧「任务进度」看板（与任务进度提示条、标题旁看板任务号共用）。
  const openTaskBoard = useCallback(() => {
    setRightPanelOpen(true)
    setWorkspaceTabRequest((current) => ({
      tab: "board",
      activationId: current.activationId + 1,
    }))
  }, [setRightPanelOpen])

  const taskProgressBanner = runningAgentTaskCount > 0 ? (
    <button
      type="button"
      onClick={openTaskBoard}
      className="inline-flex h-8 shrink-0 items-center gap-2 rounded-full border border-violet-200 bg-violet-50 px-3 text-left text-xs font-medium text-violet-700 shadow-sm transition-colors hover:border-violet-300 hover:bg-violet-100 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-300"
    >
      <Loader2 size={14} className="shrink-0 animate-spin" />
      <span>{runningAgentTaskCount} 个开发任务进行中</span>
      <ChevronRight size={13} className="shrink-0" />
    </button>
  ) : null

  const factoryChatLayoutClassNames = factoryChatClassNames(isMobile)

  const leadingLayoutControls = isMobile ? (
    <button
      type="button"
      className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover"
      onClick={() => {
        setShowRightPanel(false)
        setShowLeftPanel(true)
      }}
      title="展开左侧栏"
      aria-label="展开左侧栏"
    >
      <PanelLeft size={17} />
    </button>
  ) : null

  const layoutControls = isMobile ? (
    <div className="flex items-center gap-1">
      <button
        type="button"
        className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover"
        onClick={() => setRightPanelOpen(true)}
        title="展开项目内容"
        aria-label="展开项目内容"
      >
        <Files size={16} />
      </button>
    </div>
  ) : isCompactScreen ? null : (
    <div className="flex items-center">
      <button
        type="button"
        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
        onClick={() => setRightPanelOpen(!showRightPanel)}
        title={showRightPanel ? "隐藏侧边面板" : "显示侧边面板"}
      >
        <PanelRight size={16} />
      </button>
    </div>
  )

  const factorySidebar = (
    <FactoryWorkspaceSidebar
      currentProject={project}
      currentSessions={sessions}
      currentSessionsLoading={sessionsQuery.isPending}
      activeSessionId={activeSession?.session_id ?? null}
      collapsed={isMobile ? false : !showLeftPanel}
      creatingConversation={Boolean(creatingType)}
      onToggle={() => setShowLeftPanel((value) => !value)}
      onCreateConversation={async (targetProjectId) => {
        await createConversation(String(targetProjectId))
        if (isMobile) setShowLeftPanel(false)
      }}
      onSelectDraft={(draftSessionId) => {
        if (!isMobile) {
          navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${draftSessionId}`)
          return
        }
        startMobileFactoryNavigation(
          () => {
            setShowLeftPanel(false)
            setMobileOpeningSessionId(draftSessionId)
          },
          () => navigate(`/sol/${APP_DEV_SOLUTION_ID}/sess/${draftSessionId}`),
        )
      }}
      onSelectSession={(targetProjectId, sessionId) => {
        const openSession = () => {
          if (targetProjectId === Number(projectId)) {
            setActiveSessionId(sessionId, { focus: "start" })
          } else {
            navigate(`/p/${targetProjectId}/chat/${sessionId}?focus=start`)
          }
        }
        if (!isMobile) {
          openSession()
          return
        }
        startMobileFactoryNavigation(
          () => {
            setShowLeftPanel(false)
            setMobileOpeningSessionId(sessionId)
          },
          openSession,
        )
      }}
      onRenameSession={async (targetProjectId, sessionId, title) => {
        const updated = await sessionsApi.updateSession(sessionId, { intent: title })
        patchSession(sessionId, { intent: updated.intent, updated_at: updated.updated_at })
        queryClient.setQueryData<AgentBoardSession[]>(
          ["agent-board", "sessions", String(targetProjectId)],
          (sessions) =>
            sessions?.map((session) =>
              session.session_id === sessionId ? { ...session, label: title } : session,
            ),
        )
      }}
      onRemoveSession={(targetProjectId, sessionId) => {
        void removeSession(String(targetProjectId), sessionId)
      }}
    />
  )

  return (
    <div className="relative flex h-full min-w-0 overflow-hidden">
      {isMobile && mobileOpeningSessionId ? <MobileFactoryNavigationLoading /> : null}
      {!isCompactScreen && !isMobile ? factorySidebar : null}

      {isMobile ? (
        <>
          <MobileFactoryPanelDrawer
            open={showLeftPanel}
            onOpenChange={setShowLeftPanel}
            side="left"
            title="软件工厂"
            showHeader={false}
          >
            {factorySidebar}
          </MobileFactoryPanelDrawer>
          {!projectHome && !projectView ? (
            <MobileFactoryPanelDrawer
              open={showRightPanel}
              onOpenChange={setShowRightPanel}
              side="right"
              title="项目内容"
            >
              <RightPanel
                extraTabs={factoryExtraTabs}
                showAppDevBoard={false}
                sessionId={activeSession?.session_id ?? null}
                compactLayout
                workspaceMode
                workspaceInitialTab={workspaceTabRequest.tab}
                workspaceDefaultTab={workspaceDefaultTab}
                workspaceTabActivationId={workspaceTabRequest.activationId}
                projectMessageContext={project}
                onManualTabChange={handleRightPanelTabChange}
              />
            </MobileFactoryPanelDrawer>
          ) : null}
        </>
      ) : null}

      {projectHome && project ? (
        <ProjectOverview
          project={project}
          currentUserId={currentUserId}
          sessions={sessions}
          sessionsLoading={sessionsQuery.isLoading}
          sessionsError={sessionsQuery.isError}
          tasks={boardTasks}
          tasksLoading={boardTasksQuery.isLoading}
          tasksError={boardTasksQuery.isError}
          publishedApps={publishedAppsQuery.data ?? []}
          publishedAppsLoading={publishedAppsQuery.isLoading}
          publishedAppsError={publishedAppsQuery.isError}
          gitStatus={gitStatus}
          gitStatusLoading={gitStatusLoading}
          gitStatusError={gitStatusError}
          creatingConversation={Boolean(creatingType)}
          onCreateConversation={() => createConversation(projectId)}
          onOpenSidebar={() => setShowLeftPanel(true)}
        />
      ) : projectView === "members" && project ? (
        <main className="min-w-0 flex-1 overflow-y-auto bg-[hsl(var(--background))]">
          <div className="w-full max-w-[760px] px-4 py-6">
            <ProjectMembersPanel projectId={project.id} currentUserId={currentUserId} />
          </div>
        </main>
      ) : projectView === "my-todos" && project ? (
        <MyTodosView projectId={projectId} currentUserId={currentUserId} />
      ) : projectView === "tasks" && project ? (
        <ProjectTasksView
          projectId={projectId}
          currentUserId={currentUserId}
          subTab={tasksSubTab ?? "types"}
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {isCompactScreen && !isMobile ? (
          <div className="flex shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
            <select
              value={activeSession?.session_id ?? ""}
              disabled={sessionsQuery.isLoading || sessions.length === 0}
              onChange={(event) => {
                if (event.target.value) setActiveSessionId(event.target.value, { focus: "start" })
              }}
              className="h-9 min-w-0 flex-1 truncate rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 text-[13px]"
              aria-label="选择项目对话"
            >
              <option value="">{sessionsQuery.isLoading ? "加载项目对话中..." : "还没有项目对话"}</option>
              {sessions.map((session) => (
                <option key={session.session_id} value={session.session_id}>{getSessionTitle(session)}</option>
              ))}
            </select>
            <button
              type="button"
              className="h-9 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium"
              onClick={() => void createConversation()}
            >
              新建
            </button>
            <button
              type="button"
              className="h-9 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium"
              onClick={() => setRightPanelOpen(!showRightPanel)}
            >
              {compactShowingRightPanel ? "对话" : "成果"}
            </button>
          </div>
        ) : null}

        <PanelGroup
          autoSaveId="agent-board-project-main-v3"
          direction="horizontal"
          className="min-h-0 flex-1 overflow-hidden"
        >
          <Panel
            id="project-session-preview"
            order={1}
            defaultSize={effectiveShowRightPanel ? 42 : 100}
            minSize={isCompactScreen ? 70 : 30}
          >
            {compactShowingRightPanel ? (
              <RightPanel
                extraTabs={factoryExtraTabs}
                showAppDevBoard={false}
                sessionId={activeSession?.session_id ?? null}
                workspaceMode
                workspaceInitialTab={workspaceTabRequest.tab}
                workspaceDefaultTab={workspaceDefaultTab}
                workspaceTabActivationId={workspaceTabRequest.activationId}
                projectMessageContext={project}
                onManualTabChange={handleRightPanelTabChange}
              />
            ) : activeSession ? (
              <SessionPreview
                session={activeSession}
                title={getSessionTitle(activeSession)}
                project={project}
                task={taskBySessionId[activeSession.session_id] ?? null}
                onOpenTask={setBoardDialogTaskId}
                onProjectNameChange={onProjectNameChange}
                taskProgressBanner={taskProgressBanner}
                onTaskTitleChange={async (taskId, nextTitle) => {
                  await updateBoardTask(projectId, taskId, { title: nextTitle })
                  void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
                }}
                scrollToStartKey={focus === "start" ? `${activeSession.session_id}:start` : null}
                scrollToEntryKey={targetTurnId}
                initialDraft={initialChatDraft}
                initialDraftKey={initialChatDraftKey}
                onTaskDescriptionChange={async (taskId, nextDescription) => {
                  await updateBoardTask(projectId, taskId, { description: nextDescription })
                  void queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
                }}
                surface="embedded"
                leadingControls={leadingLayoutControls}
                layoutControls={layoutControls}
                chatClassNames={factoryChatLayoutClassNames}
              />
            ) : (
              <div className="relative grid h-full place-items-center border-r border-[hsl(var(--border))] text-sm text-[hsl(var(--muted-foreground))]">
                <div className="absolute left-3 top-3">{leadingLayoutControls}</div>
                <div className="absolute right-3 top-3">{layoutControls}</div>
                选择或创建一个对话
              </div>
            )}
          </Panel>

          {effectiveShowRightPanel ? (
            <>
              <PanelResizeHandle className="w-[3px] bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring))]" />
              <Panel id="project-right-panel" order={2} defaultSize={58} minSize={42} maxSize={72}>
                <RightPanel
                  extraTabs={factoryExtraTabs}
                  showAppDevBoard={false}
                  sessionId={activeSession?.session_id ?? null}
                  workspaceMode
                  workspaceInitialTab={workspaceTabRequest.tab}
                workspaceDefaultTab={workspaceDefaultTab}
                  workspaceTabActivationId={workspaceTabRequest.activationId}
                  projectMessageContext={project}
                  onManualTabChange={handleRightPanelTabChange}
                />
              </Panel>
            </>
          ) : null}
        </PanelGroup>
        </div>
      )}
      {boardDialogTaskId != null ? (
        <AgentBoardPanel
          projectId={projectId}
          project={project}
          variant="compact"
          externalDialogTaskId={boardDialogTaskId}
          onExternalDialogClose={() => setBoardDialogTaskId(null)}
        />
      ) : null}
    </div>
  )
}

function ProjectOverview({
  project,
  currentUserId,
  sessions,
  sessionsLoading,
  sessionsError,
  tasks,
  tasksLoading,
  tasksError,
  publishedApps,
  publishedAppsLoading,
  publishedAppsError,
  gitStatus,
  gitStatusLoading,
  gitStatusError,
  creatingConversation,
  onCreateConversation,
  onOpenSidebar,
}: {
  project: AgentBoardProject
  currentUserId?: string
  sessions: AgentBoardSession[]
  sessionsLoading: boolean
  sessionsError: boolean
  tasks: AgentBoardBoardTask[]
  tasksLoading: boolean
  tasksError: boolean
  publishedApps: PublishedApp[]
  publishedAppsLoading: boolean
  publishedAppsError: boolean
  gitStatus?: AgentBoardGitStatus
  gitStatusLoading: boolean
  gitStatusError: boolean
  creatingConversation: boolean
  onCreateConversation: () => Promise<void>
  onOpenSidebar: () => void
}) {
  const [, navigate] = useLocation()
  const stats = buildProjectHomeStats({
    sessions,
    tasks,
    publishedApps,
    gitChanges: gitStatus?.changes ?? [],
  })
  const myTodoCount =
    tasks.filter(
      (task) =>
        task.assignee_type === "user" &&
        task.assignee_user_id === currentUserId &&
        task.status === "todo" &&
        !task.session_id,
    ).length +
    tasks.filter(
      (task) => task.status === "review" && task.origin_owner_user_id === currentUserId,
    ).length
  const membersQuery = useQuery({
    queryKey: ["agent-board", "members", project.id],
    queryFn: async () => {
      const resp = await apiFetchResponse(`${API}/projects/${project.id}/members`)
      if (!resp.ok) return [] as unknown[]
      return (await resp.json()) as unknown[]
    },
  })
  const memberCount = membersQuery.data?.length ?? 0
  const repositoryState = getRepositoryState({
    loading: gitStatusLoading,
    error: gitStatusError,
    isGit: gitStatus?.is_git,
    hasRemote: gitStatus?.has_project_repo,
  })
  // 「项目对话」显示项目里全部对话数量（与左侧列表一致，含各成员的对话）。
  const conversationCount = sessions.length
  // 「继续最近一次对话」跳到「我的」最近一次对话，而不是项目里别人的最近对话。
  const myLatestSession = [...sessions]
    .filter((s) => s.owner_user_id === currentUserId)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]

  const requestConversation = () => {
    void (async () => {
      try {
        await onCreateConversation()
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "创建对话失败，请重试")
      }
    })()
  }

  const openLatestConversation = () => {
    if (sessionsLoading || sessionsError) return
    if (!myLatestSession) {
      requestConversation()
      return
    }
    navigate(
      factoryProjectSessionPath(project.id, myLatestSession.session_id, {
        focus: "start",
      }),
    )
  }

  const copyRepositoryUrl = async () => {
    const url = gitStatus?.remote_url?.trim()
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      toast.success("Git 地址已复制")
    } catch {
      toast.error("复制失败，请手动选择地址")
    }
  }

  return (
    <main className="min-w-0 flex-1 overflow-y-auto bg-[hsl(var(--background))]">
      <div className="mx-auto w-full max-w-[1500px] px-4 py-5 sm:px-6 lg:px-8 lg:py-8">
        <section className="relative overflow-hidden rounded-3xl border border-blue-200/70 bg-gradient-to-br from-blue-50 via-white to-violet-50 p-6 shadow-sm dark:border-blue-900/60 dark:from-blue-950/45 dark:via-[hsl(var(--card))] dark:to-violet-950/35 sm:p-8">
          <div className="absolute -right-20 -top-24 h-64 w-64 rounded-full bg-blue-300/20 blur-3xl" />
          <div className="relative">
            <div className="mb-5 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={onOpenSidebar}
                className="grid h-10 w-10 place-items-center rounded-xl border border-blue-200/70 bg-white/80 text-blue-700 shadow-sm min-[1025px]:hidden dark:border-blue-800 dark:bg-blue-950/70 dark:text-blue-200"
                aria-label="打开项目列表"
                title="打开项目列表"
              >
                <PanelLeft size={18} />
              </button>
              <span className="rounded-full border border-blue-200/70 bg-white/70 px-3 py-1 text-xs font-semibold text-blue-700 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-200">
                项目首页
              </span>
            </div>

            <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
              <div className="min-w-0">
                <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-blue-600 text-2xl font-bold text-white shadow-lg shadow-blue-600/20">
                  {Array.from(project.name.trim())[0] ?? "项"}
                </div>
                <h1 className="break-words text-3xl font-bold tracking-tight text-[hsl(var(--foreground))] sm:text-4xl">
                  {project.name}
                </h1>
                <p className="mt-3 max-w-3xl text-base leading-7 text-[hsl(var(--muted-foreground))]">
                  {project.description || "还没有项目说明，可以在后续对话中逐步完善项目目标和范围。"}
                </p>
              </div>
              <button
                type="button"
                disabled={creatingConversation}
                onClick={requestConversation}
                className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 text-sm font-semibold text-white shadow-lg shadow-blue-600/20 transition hover:bg-blue-700 disabled:cursor-wait disabled:opacity-60"
              >
                {creatingConversation ? (
                  <Loader2 size={17} className="animate-spin" />
                ) : (
                  <Plus size={18} />
                )}
                {creatingConversation ? "正在创建对话" : "新建对话"}
              </button>
            </div>
          </div>
        </section>

        <section className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <ProjectMetricCard
            icon={MessageSquare}
            label="项目对话"
            value={sessionsLoading ? "…" : sessionsError ? "—" : conversationCount}
            description={
              sessionsLoading
                ? "正在读取项目对话"
                : sessionsError
                ? "项目对话暂时无法读取"
                : myLatestSession
                  ? "继续最近一次对话"
                  : "开始第一次对话"
            }
            tone="blue"
            onClick={openLatestConversation}
            disabled={sessionsLoading || sessionsError}
          />
          <ProjectMetricCard
            icon={LayoutGrid}
            label="项目任务"
            value={tasksLoading ? "…" : tasksError ? "—" : stats.taskCount}
            description={
              tasksError
                ? "项目任务暂时无法读取"
                : stats.runningTaskCount > 0
                ? `${stats.runningTaskCount} 个任务进行中`
                : "查看项目任务安排"
            }
            tone="violet"
            onClick={() => navigate(`/p/${project.id}/tasks`)}
            badge={
              myTodoCount > 0
                ? {
                    label: `${myTodoCount} 待办`,
                    onClick: () => navigate(`/p/${project.id}/tasks/my-todos`),
                  }
                : undefined
            }
          />
          <ProjectMetricCard
            icon={Rocket}
            label="运行中的应用"
            value={
              publishedAppsLoading ? "…" : publishedAppsError ? "—" : stats.runningAppCount
            }
            description={publishedAppsError ? "发布状态暂时无法读取" : "查看预览与发布"}
            tone="emerald"
            onClick={() => navigate(`/p/${project.id}/publish`)}
          />
          <ProjectMetricCard
            icon={GitBranch}
            label="待确认文件"
            value={gitStatusLoading ? "…" : gitStatusError ? "—" : stats.gitChangeCount}
            description={gitStatusError ? "Git 状态暂时无法读取" : "查看项目文件变更"}
            tone="amber"
            onClick={() => navigate(`/p/${project.id}/git`)}
          />
        </section>

        <section className="mt-6 grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1.35fr)_minmax(320px,0.65fr)]">
          <div className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 shadow-sm">
            <div className="flex items-center gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                <FolderGit2 size={20} />
              </span>
              <div>
                <h2 className="text-base font-semibold">Git 仓库</h2>
                <p className="text-sm text-[hsl(var(--muted-foreground))]">
                  项目代码的版本来源
                </p>
              </div>
            </div>

            <div className="mt-5 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 p-4">
              {repositoryState === "loading" ? (
                <span className="inline-flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={15} className="animate-spin" />
                  正在读取 Git 信息…
                </span>
              ) : null}
              {repositoryState === "error" ? (
                <p className="text-sm text-red-600 dark:text-red-400">
                  Git 信息暂时无法读取，请稍后重试。
                </p>
              ) : null}
              {repositoryState === "not_git" ? (
                <div>
                  <p className="font-medium">当前项目尚未启用 Git</p>
                  <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                    仍然可以继续对话和编辑项目文件。
                  </p>
                </div>
              ) : null}
              {repositoryState === "local" ? (
                <div>
                  <p className="font-medium">本地 Git 仓库</p>
                  <p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                    尚未关联远端 Git 地址。
                  </p>
                </div>
              ) : null}
              {repositoryState === "remote" ? (
                <div>
                  <div className="flex items-start gap-3">
                    <code className="min-w-0 flex-1 break-all text-sm leading-6 text-blue-700 dark:text-blue-300">
                      {gitStatus?.remote_url}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyRepositoryUrl()}
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
                      title="复制 Git 地址"
                      aria-label="复制 Git 地址"
                    >
                      <Copy size={14} />
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            {gitStatus?.is_git ? (
              <div className="mt-4 flex flex-wrap gap-2 text-sm">
                <span className="rounded-lg border border-[hsl(var(--border))] px-3 py-1.5">
                  当前分支：<strong>{gitStatus.branch || "HEAD"}</strong>
                </span>
                <span className="rounded-lg border border-[hsl(var(--border))] px-3 py-1.5">
                  待确认文件：<strong>{gitStatus.changes.length}</strong>
                </span>
              </div>
            ) : null}
          </div>

          <div className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 shadow-sm">
            <h2 className="text-base font-semibold">项目资料</h2>
            <dl className="mt-5 space-y-5">
              <div>
                <dt className="flex items-center gap-2 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                  <Files size={14} />
                  工作目录
                </dt>
                <dd className="mt-2 break-all rounded-lg bg-[hsl(var(--muted))]/45 px-3 py-2 font-mono text-sm">
                  {project.workspace_path}
                </dd>
              </div>
              <div>
                <dt className="flex items-center gap-2 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                  <CalendarDays size={14} />
                  创建时间
                </dt>
                <dd className="mt-2 text-sm font-medium">
                  {new Intl.DateTimeFormat("zh-CN", {
                    dateStyle: "long",
                    timeStyle: "short",
                  }).format(new Date(project.created_at))}
                </dd>
              </div>
            </dl>
          </div>
        </section>

        <section className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => navigate(`/p/${project.id}/members`)}
            className="group flex items-start gap-4 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-[#2f6df6]/40 hover:shadow-md"
          >
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300">
              <Users size={20} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2">
                <span className="text-base font-semibold text-[hsl(var(--foreground))]">
                  项目成员
                </span>
                <ChevronRight
                  size={17}
                  className="shrink-0 text-[hsl(var(--muted-foreground))] transition-transform group-hover:translate-x-0.5"
                />
              </span>
              <span className="mt-1 block text-sm text-[hsl(var(--muted-foreground))]">
                {membersQuery.isLoading
                  ? "正在读取成员…"
                  : `${memberCount} 位成员 · 添加或移除协作成员`}
              </span>
            </span>
          </button>
        </section>
      </div>

    </main>
  )
}

function ProjectMetricCard({
  icon: Icon,
  label,
  value,
  description,
  tone,
  onClick,
  badge,
  disabled = false,
}: {
  icon: typeof MessageSquare
  label: string
  value: string | number
  description: string
  tone: "blue" | "violet" | "emerald" | "amber"
  onClick: () => void
  badge?: {
    label: string
    onClick: () => void
  }
  disabled?: boolean
}) {
  const toneClass = {
    blue: "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300",
    violet: "bg-violet-50 text-violet-700 dark:bg-violet-950 dark:text-violet-300",
    emerald: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
    amber: "bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300",
  }[tone]

  return (
    <div className="relative rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-sm transition hover:border-blue-300 hover:shadow-md dark:hover:border-blue-800">
      {badge ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            badge.onClick()
          }}
          className="absolute right-4 top-4 z-10 rounded-full bg-[#2f6df6] px-2.5 py-1 text-xs font-semibold text-white shadow-sm hover:bg-[#255de0]"
        >
          {badge.label}
        </button>
      ) : null}
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        className="group block w-full rounded-2xl p-5 text-left transition enabled:hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-70"
      >
        <span className={`grid h-10 w-10 place-items-center rounded-xl ${toneClass}`}>
          <Icon size={19} />
        </span>
        <span className="mt-4 block text-3xl font-bold tabular-nums">{value}</span>
        <span className="mt-1 block text-sm font-semibold">{label}</span>
        <span className="mt-2 flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))] group-hover:text-blue-600 dark:group-hover:text-blue-400">
          {description}
          <ChevronRight size={13} />
        </span>
      </button>
    </div>
  )
}

// ── Session Preview (reuses CenterPanel / WorkspaceFilesPanel / AccessUrlPanel) ──

function SessionPreview({
  session,
  title,
  project,
  task,
  onOpenTask,
  onProjectNameChange,
  taskProgressBanner,
  onTaskTitleChange,
  onTaskDescriptionChange,
  surface = "card",
  leadingControls,
  layoutControls,
  chatClassNames,
  scrollToStartKey,
  scrollToEntryKey,
  initialDraft,
  initialDraftKey,
}: {
  session: AgentBoardSession
  title: string
  project: AgentBoardProject | null
  task: AgentBoardBoardTask | null
  onOpenTask?: (taskId: number) => void
  onProjectNameChange?: (name: string) => Promise<void>
  taskProgressBanner?: React.ReactNode
  onTaskTitleChange: (taskId: number, nextTitle: string) => Promise<void>
  onTaskDescriptionChange: (taskId: number, nextDescription: string) => Promise<void>
  surface?: "card" | "embedded"
  leadingControls?: React.ReactNode
  layoutControls?: React.ReactNode
  chatClassNames?: ChatViewClassNames
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
  initialDraft?: string
  initialDraftKey?: string
}) {
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const patchSession = useSessionStore((s) => s.patchSession)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const currentUserId = useAuthStore((s) => s.user?.id)
  const sessionId = session.session_id
  // 只读判定按「归属」而非会话类型：只有不是本人拥有的会话才只读。多人协作里
  // 自己的任务会话（agent_board_task）也是自己的，应可编辑，不能再一律按类型置为 viewer。
  const isOwnedByMe = !session.owner_user_id || session.owner_user_id === currentUserId

  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState("")
  const [editingProjectName, setEditingProjectName] = useState(false)
  const [projectNameValue, setProjectNameValue] = useState("")
  const existingMessages = useChatStore((state) => state.messages[sessionId])
  const isFirstSend = (existingMessages?.length ?? 0) === 0
  const syncedDescriptionRef = useRef<string | null>(null)

  const isWorkerSession = isWorkerTaskSession(session)

  useEffect(() => {
    if ((existingMessages?.length ?? 0) > 0) {
      localStorage.removeItem(`factory-session-initializing:${sessionId}`)
    }
  }, [existingMessages?.length, sessionId])

  useEffect(() => {
    setActiveSession(sessionId)
    patchSession(sessionId, { viewer_role: isOwnedByMe ? "owner" : "viewer" })
  }, [isOwnedByMe, sessionId, setActiveSession, patchSession])

  const ready = activeSessionId === sessionId

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.code !== "KeyD") {
        return
      }
      e.preventDefault()
      if (!e.repeat) {
        window.open(`/debug/${sessionId}`, "_blank", "noopener,noreferrer")
      }
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [sessionId])

  const startEdit = useCallback(() => {
    setEditValue(title)
    setEditing(true)
  }, [title])

  const saveEdit = useCallback(async () => {
    const trimmed = editValue.trim()
    if (trimmed && trimmed !== title) {
      await sessionsApi.updateSession(sessionId, { intent: trimmed })
      patchSession(sessionId, { intent: trimmed })
      if (task) {
        await onTaskTitleChange(task.id, trimmed)
      }
    }
    setEditing(false)
  }, [editValue, title, sessionId, patchSession, task, onTaskTitleChange])

  const startProjectNameEdit = useCallback(() => {
    setProjectNameValue(project?.name ?? "")
    setEditingProjectName(true)
  }, [project?.name])

  const saveProjectName = useCallback(async () => {
    const trimmed = projectNameValue.trim()
    if (trimmed && onProjectNameChange) await onProjectNameChange(trimmed)
    setEditingProjectName(false)
  }, [onProjectNameChange, projectNameValue])

  const onBeforeSend = useCallback(
    (content: MessageContent) => {
      if (!isFirstSend) {
        return content
      }

      return prependProjectContextToMessage(content, project, project?.id?.toString())
    },
    [isFirstSend, project],
  )

  useEffect(() => {
    if (!task || normalizeText(task.description) || !existingMessages?.length) return
    const firstUserMessage = existingMessages.find((message) => message.role === "user")
    if (!firstUserMessage) return
    const description = getMessageContentText(firstUserMessage.content)
    if (!description || syncedDescriptionRef.current === description) return
    syncedDescriptionRef.current = description
    void onTaskDescriptionChange(task.id, description)
  }, [existingMessages, onTaskDescriptionChange, task])

  return (
    <div
      className={
        surface === "embedded"
          ? "flex h-full min-w-0 flex-col overflow-hidden border-r border-[hsl(var(--border))] bg-[hsl(var(--card))]"
          : "flex h-full min-w-0 flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
      }
    >
      {/* Header */}
      <div className="flex h-14 items-center justify-between gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4">
        {leadingControls}
        <div className="min-w-0 flex-1">
          {editingProjectName ? (
            <div className="flex items-center gap-1">
              <input
                className="min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1 text-sm font-semibold outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
                value={projectNameValue}
                onChange={(event) => setProjectNameValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void saveProjectName()
                  if (event.key === "Escape") setEditingProjectName(false)
                }}
                // biome-ignore lint/a11y/noAutofocus: inline project rename needs focus
                autoFocus
              />
              <button type="button" className="grid h-7 w-7 place-items-center rounded text-emerald-600 hover:bg-[hsl(var(--muted))]" onClick={() => void saveProjectName()}>
                <Check size={14} />
              </button>
              <button type="button" className="grid h-7 w-7 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]" onClick={() => setEditingProjectName(false)}>
                <X size={14} />
              </button>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[15px] font-semibold">{project ? getProjectDisplayName(project) : "加载中..."}</span>
              {onProjectNameChange ? (
                <button type="button" className="grid h-6 w-6 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]" onClick={startProjectNameEdit} title="修改项目名称">
                  <Pencil size={12} />
                </button>
              ) : null}
            </div>
          )}

          {!editingProjectName ? editing ? (
            <div className="mt-0.5 flex items-center gap-1">
              <input
                className="min-w-0 flex-1 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-1.5 text-[11px] outline-none"
                value={editValue}
                onChange={(event) => setEditValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void saveEdit()
                  if (event.key === "Escape") setEditing(false)
                }}
                // biome-ignore lint/a11y/noAutofocus: inline conversation rename needs focus
                autoFocus
              />
              <button type="button" className="text-emerald-600" onClick={() => void saveEdit()}><Check size={12} /></button>
              <button type="button" className="text-[hsl(var(--muted-foreground))]" onClick={() => setEditing(false)}><X size={12} /></button>
            </div>
          ) : (
            <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))]">
              <span className="truncate">{title}</span>
              <button type="button" className="grid h-4 w-4 shrink-0 place-items-center rounded hover:bg-[hsl(var(--muted))]" onClick={startEdit} title="修改对话名称"><Pencil size={9} /></button>
              {task && onOpenTask ? (
                <button
                  type="button"
                  onClick={() => onOpenTask(task.id)}
                  title={`关联看板任务 #${task.id}，点击查看任务详情`}
                  className="ml-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-[#2f6df6]/40 bg-[#eaf1ff] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#2f6df6] transition-colors hover:bg-[#dbe7ff] dark:bg-[#16233d] dark:text-[#7da2ff] dark:hover:bg-[#1d2c48]"
                >
                  <LayoutGrid size={10} />#{task.id}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {layoutControls}
        </div>
      </div>

      {/* Chat */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {!ready ? (
          <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
            加载中...
          </div>
        ) : (
          <CenterPanel
            sessionId={sessionId}
            onBeforeSend={isWorkerSession ? undefined : onBeforeSend}
            scrollToStartKey={scrollToStartKey}
            scrollToEntryKey={scrollToEntryKey}
            initialDraft={initialDraft}
            initialDraftKey={initialDraftKey}
            emptyState={<ProjectSessionEmptyState sessionId={sessionId} />}
            composerBanner={taskProgressBanner}
            chatClassNames={chatClassNames}
          />
        )}
      </div>
    </div>
  )
}

function ProjectSessionEmptyState({ sessionId }: { sessionId: string }) {
  const connectionStatus = useConnectionStore((state) => state.status)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const errorMessage = useSessionStore((state) => state.errorMessages[sessionId])
  const [elapsedMs, setElapsedMs] = useState(0)
  const startedAt = Number(localStorage.getItem(`factory-session-initializing:${sessionId}`) || 0)

  useEffect(() => {
    if (!startedAt) return
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAt))
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  if (!startedAt) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))]">
        <MessageSquare size={40} strokeWidth={1.5} />
        <span className="text-base font-medium">开始项目对话</span>
        <span className="text-sm opacity-60">在下方输入需求，智能体会继续推进项目</span>
      </div>
    )
  }

  const waitingLong = elapsedMs >= 15_000
  const stage = errorMessage
    ? { title: "初始化未完成", detail: errorMessage }
    : connectionStatus !== "connected"
      ? { title: "正在连接智能体", detail: "正在建立实时连接，请稍候…" }
      : isStreaming
        ? { title: "正在等待模型响应", detail: "智能体已经收到需求，正在准备首个回复…" }
        : { title: "正在创建项目会话", detail: "正在准备工作空间和项目上下文…" }

  return (
    <div className="mx-auto flex max-w-md flex-col items-center px-6 py-20 text-center">
      <div className="grid h-12 w-12 place-items-center rounded-2xl bg-[#2f6df6]/10 text-[#2f6df6]">
        {errorMessage ? <RefreshCw size={20} /> : <Loader2 size={20} className="animate-spin" />}
      </div>
      <h2 className="mt-4 text-base font-semibold text-[hsl(var(--foreground))]">{stage.title}</h2>
      <p className="mt-2 text-sm leading-6 text-[hsl(var(--muted-foreground))]">{stage.detail}</p>
      {waitingLong && !errorMessage ? (
        <p className="mt-3 rounded-full bg-amber-500/10 px-3 py-1 text-xs text-amber-700 dark:text-amber-300">
          仍在处理中，复杂项目可能需要更长时间
        </p>
      ) : null}
      {(waitingLong || errorMessage) ? (
        <div className="mt-5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-xs font-semibold hover:bg-[hsl(var(--muted))]"
          >
            重试连接
          </button>
          <button
            type="button"
            onClick={() => window.location.assign("/projects")}
            className="rounded-lg px-3 py-2 text-xs font-semibold text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
          >
            返回软件工厂
          </button>
        </div>
      ) : null}
    </div>
  )
}

// ── Code Panel ─────────────────────────────────────────────────────────────

interface OpenFileTab {
  path: string
  name: string
  content: string
  originalContent: string
  language: string
  isLoading: boolean
  error: string | null
  binaryPreview: PreviewTarget | null
}

function getFileLanguage(name: string) {
  const lower = name.toLowerCase()
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript"
  if (lower.endsWith(".js") || lower.endsWith(".jsx")) return "javascript"
  if (lower.endsWith(".json")) return "json"
  if (lower.endsWith(".md")) return "markdown"
  if (lower.endsWith(".css")) return "css"
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html"
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "yaml"
  if (lower.endsWith(".py")) return "python"
  if (lower.endsWith(".go")) return "go"
  if (lower.endsWith(".sh")) return "shell"
  if (lower.endsWith(".sql")) return "sql"
  return "plaintext"
}

export function CodePanel({ project, sessionId: sessionIdForWorkspace }: { project: Pick<AgentBoardProject, "id" | "workspace_path"> | null; sessionId?: string }) {
  const projectId = String(project?.id ?? "")
  const rootPath = sessionIdForWorkspace ? `/root/智能助手工作空间/${sessionIdForWorkspace}` : (project?.workspace_path?.trim() || "/root")
  const projectLocationLabel = getProjectPathDisplayName(rootPath)
  const [selectedTreePath, setSelectedTreePath] = useState<string | null>(null)
  const [openTabs, setOpenTabs] = useState<OpenFileTab[]>([])
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
  const [pathKinds, setPathKinds] = useState<Map<string, "dir" | "file">>(new Map())

  useEffect(() => {
    setSelectedTreePath(null)
    setOpenTabs([])
    setActiveFilePath(null)
    setSaveError(null)
    setExpandedPaths(new Set([rootPath]))
    setPathKinds(new Map([[rootPath, "dir"]]))
  }, [rootPath])

  const treeQuery = useQuery({
    queryKey: sessionIdForWorkspace
      ? ["session", "dir-entries", sessionIdForWorkspace, rootPath]
      : ["agent-board", "dir-entries", projectId, rootPath],
    queryFn: () => sessionIdForWorkspace
      ? fetchSessionDirEntries(sessionIdForWorkspace, rootPath)
      : fetchProjectDirEntries(projectId, rootPath),
    enabled: sessionIdForWorkspace ? !!sessionIdForWorkspace : !!projectId,
    select: sortDirEntries,
  })

  const handleEntriesLoaded = useCallback((entries: AgentBoardDirEntry[]) => {
    if (!entries.length) return
    setPathKinds((prev) => {
      const next = new Map(prev)
      for (const entry of entries) {
        next.set(entry.path, entry.is_dir ? "dir" : "file")
      }
      return next
    })
  }, [])

  useEffect(() => {
    if (!treeQuery.data) return
    handleEntriesLoaded(treeQuery.data)
  }, [handleEntriesLoaded, treeQuery.data])

  const activeTab = useMemo(
    () => openTabs.find((tab) => tab.path === activeFilePath) ?? null,
    [activeFilePath, openTabs],
  )

  const openFile = useCallback(
    async (path: string, name?: string) => {
      setSelectedTreePath(path)
      setActiveFilePath(path)
      setSaveError(null)

      const existing = openTabs.find((tab) => tab.path === path)
      if (existing) return

      const fileName = name ?? path.split("/").filter(Boolean).at(-1) ?? path
      const encodedPath = encodeURIComponent(path)
      const fileUrl = sessionIdForWorkspace
        ? `/api/sessions/${sessionIdForWorkspace}/files/${encodedPath}`
        : `/api/agent-board/projects/${projectId}/files-raw/${encodedPath}`
      const downloadUrl = getAuthedUrl(fileUrl)
      let binaryTarget = buildBinaryPreviewTarget(fileUrl, downloadUrl, path, fileName)

      // SQLite（PocketBase 的 pb_data/data.db 就是它）是二进制，绝不能落到下面的
      // 文本分支——编辑器里一保存就把数据库写坏了。有会话时走只读的数据库预览，
      // 没有会话时至少退成下载。
      if (!binaryTarget && isSqlitePreviewable(fileName)) {
        binaryTarget = sessionIdForWorkspace
          ? {
              type: "sqlite",
              content: getSessionSqlitePath(sessionIdForWorkspace, path),
              sourceUrl: downloadUrl,
              title: fileName,
              key: path,
            }
          : { type: "download", content: downloadUrl, title: fileName, key: path }
      }

      // 需要后端 soffice 转 PDF 的 Office 格式（Visio 等），仅在 session 关联时可用
      if (!binaryTarget && sessionIdForWorkspace && isOfficePdfPreviewable(fileName)) {
        const pdfUrl = getAuthedUrl(
          `/api/sessions/${sessionIdForWorkspace}/preview-pdf/${encodedPath}`,
        )
        binaryTarget = { type: "pdf", content: pdfUrl, title: fileName, key: path }
      }

      if (binaryTarget) {
        setOpenTabs((current) => {
          if (current.some((tab) => tab.path === path)) return current
          return [
            ...current,
            {
              path,
              name: fileName,
              content: "",
              originalContent: "",
              language: "",
              isLoading: false,
              error: null,
              binaryPreview: binaryTarget,
            },
          ]
        })
        return
      }

      setOpenTabs((current) => {
        if (current.some((tab) => tab.path === path)) return current
        return [
          ...current,
          {
            path,
            name: fileName,
            content: "",
            originalContent: "",
            language: getFileLanguage(fileName),
            isLoading: true,
            error: null,
            binaryPreview: null,
          },
        ]
      })

      try {
        const file = sessionIdForWorkspace
          ? await fetchSessionFile(sessionIdForWorkspace, path)
          : await fetchProjectFile(projectId, path)
        setOpenTabs((current) =>
          current.map((tab) =>
            tab.path === path
              ? {
                  ...tab,
                  name: file.name,
                  content: file.content,
                  originalContent: file.content,
                  language: getFileLanguage(file.name),
                  isLoading: false,
                  error: null,
                }
              : tab,
          ),
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : "无法打开文件"
        setOpenTabs((current) =>
          current.map((tab) =>
            tab.path === path
              ? {
                  ...tab,
                  isLoading: false,
                  error: message,
                }
              : tab,
          ),
        )
      }
    },
    [openTabs, projectId, sessionIdForWorkspace],
  )

  const handleSave = useCallback(async () => {
    if ((!projectId && !sessionIdForWorkspace) || !activeTab || activeTab.isLoading) return
    setSaveError(null)
    try {
      if (sessionIdForWorkspace) {
        await saveSessionFile(sessionIdForWorkspace, activeTab.path, activeTab.content)
      } else {
        await saveProjectFile(projectId, activeTab.path, activeTab.content)
      }
      setOpenTabs((current) =>
        current.map((tab) =>
          tab.path === activeTab.path
            ? {
                ...tab,
                originalContent: tab.content,
                error: null,
              }
            : tab,
        ),
      )
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存失败")
    }
  }, [activeTab, projectId, sessionIdForWorkspace])

  const closeTab = useCallback(
    (path: string) => {
      setOpenTabs((current) => current.filter((tab) => tab.path !== path))
      setActiveFilePath((current) => {
        if (current !== path) return current
        const remaining = openTabs.filter((tab) => tab.path !== path)
        return remaining.at(-1)?.path ?? null
      })
    },
    [openTabs],
  )

  const treeSelectedPath = selectedTreePath ?? activeFilePath ?? rootPath
  const activeLines = activeTab?.content.split("\n") ?? []
  const activeDisplayPath = activeTab?.path
    ? activeTab.path.replace(rootPath, "").replace(/^\/+/, "")
    : ""

  return (
    <PanelGroup direction="horizontal" className="h-full min-h-0">
      <Panel defaultSize={28} minSize={22} maxSize={42}>
        <section className="flex h-full min-h-0 flex-col border-r border-[hsl(var(--border))] bg-[#fbfbfc]">
          <div className="border-b border-[hsl(var(--border))] bg-white px-3 py-3">
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-1.5">
                <GitBranch size={15} className="shrink-0 text-[#5b5bd6]" />
                <h3 className="truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
                  项目文件
                </h3>
              </div>
              <p className="mt-1.5 line-clamp-2 text-[12px] leading-5 text-[hsl(var(--muted-foreground))]">
                展示项目工作目录中的当前文件
              </p>
            </div>
            <div className="mt-2.5 truncate rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/35 px-2.5 py-1.5 font-mono text-[12px] text-[hsl(var(--muted-foreground))]" title={rootPath}>
              {projectLocationLabel}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {treeQuery.isLoading ? (
              <div className="flex min-h-[420px] items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
                加载目录中...
              </div>
            ) : treeQuery.isError || !treeQuery.data ? (
              <div className="flex min-h-[420px] items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
                无法加载目录
              </div>
            ) : (
              <FileTree
                className="agent-board-filetree h-full !rounded-none !border-0 !bg-transparent p-0 font-sans text-[12px] leading-5 [&>div]:p-0 [&_.size-4.text-primary]:hidden [&_.ml-4]:ml-2 [&_.border-l]:border-l-[hsl(var(--border))] [&_.rounded.px-2.py-1]:!px-1.5 [&_.rounded.px-2.py-1]:!py-0.5 [&_.border-none.bg-transparent.px-2.py-1]:!px-1.5 [&_.border-none.bg-transparent.px-2.py-1]:!py-0.5"
                expanded={expandedPaths}
                onExpandedChange={setExpandedPaths}
                selectedPath={treeSelectedPath ?? undefined}
                onSelect={(path) => {
                  setSelectedTreePath(path)
                  if (pathKinds.get(path) === "dir") return
                  void openFile(path)
                }}
              >
                {treeQuery.data.map((entry) =>
                  entry.is_dir ? (
                    <AgentBoardTreeNodeView
                      key={entry.path}
                      projectId={projectId}
                      sessionId={sessionIdForWorkspace}
                      path={entry.path}
                      name={entry.name}
                      expandedPaths={expandedPaths}
                      onEntriesLoaded={handleEntriesLoaded}
                    />
                  ) : (
                    <FileTreeFile key={entry.path} path={entry.path} name={entry.name} />
                  ),
                )}
              </FileTree>
            )}
          </div>
        </section>
      </Panel>

      <PanelResizeHandle className="w-[3px] bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />

      <Panel minSize={30}>
        <section className="flex h-full min-h-0 flex-col bg-[hsl(var(--card))]">
        {openTabs.length > 0 ? (
          <div className="flex h-[38px] shrink-0 items-end justify-between gap-2 overflow-x-auto border-b border-[hsl(var(--border))] bg-[#fafafa] px-2">
            <div className="flex items-end gap-1">
              {openTabs.map((tab) => {
                const isActive = tab.path === activeFilePath
                const isDirty = tab.content !== tab.originalContent
                return (
                  <div
                    key={tab.path}
                    className={`flex min-w-0 items-center border-x border-t text-xs transition-colors ${
                      isActive
                        ? "border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
                        : "border-transparent bg-[hsl(var(--muted))]/20 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))]"
                    }`}
                  >
                    <button
                      type="button"
                      className="flex min-w-0 items-center gap-2 px-3 py-1 text-left"
                      onClick={() => {
                        setActiveFilePath(tab.path)
                        setSelectedTreePath(tab.path)
                      }}
                    >
                      <span className="min-w-0 truncate">{tab.name}</span>
                      {isDirty ? <span className="shrink-0 h-2 w-2 rounded-full bg-[hsl(var(--foreground))]/70" /> : null}
                    </button>
                    <button
                      type="button"
                      className="mr-1 grid h-4 w-4 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                      onClick={(e) => {
                        e.stopPropagation()
                        closeTab(tab.path)
                      }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                )
              })}
            </div>
            <button
              type="button"
              className="mb-0.5 mr-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40"
              disabled={!activeTab || activeTab.isLoading || activeTab.content === activeTab.originalContent}
              onClick={() => void handleSave()}
              title="保存"
              aria-label="保存"
            >
              <Save size={14} />
            </button>
          </div>
        ) : null}

        <div className="flex h-[38px] shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-4">
          <Code2 size={13} className="text-[hsl(var(--muted-foreground))]" />
          <div className="truncate font-mono text-[11.5px] text-[hsl(var(--muted-foreground))]">
            {activeDisplayPath || "请选择文件树中的文件以打开文件。"}
          </div>
          <div className="flex-1" />
          {activeTab ? (
            <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
              {activeTab.language} · {activeLines.length} 行
            </span>
          ) : null}
        </div>

        {saveError ? (
          <div className="border-b border-[hsl(var(--border))] bg-red-500/10 px-3.5 py-2 text-xs text-red-600">
            {saveError}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 bg-white">
          {!activeTab ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
              请选择文件树中的文件以打开文件。
            </div>
          ) : activeTab.isLoading ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
              加载文件中...
            </div>
          ) : activeTab.error ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-[hsl(var(--muted-foreground))]">
              {activeTab.error}
            </div>
          ) : activeTab.binaryPreview || resolveTextPreviewType(activeTab.name) !== "file" ? (
            <ReadOnlyPreview
              target={activeTab.binaryPreview ?? {
                type: resolveTextPreviewType(activeTab.name),
                content: activeTab.content,
                title: activeTab.name,
                key: activeTab.path,
              }}
            />
          ) : (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
                  加载代码视图中...
                </div>
              }
            >
              <MonacoCodeView
                content={activeTab.content}
                filePath={activeTab.path}
                placeholder="文件内容为空"
              />
            </Suspense>
          )}
        </div>
        </section>
      </Panel>
    </PanelGroup>
  )
}

function AgentBoardTreeNodeView({
  projectId,
  sessionId: sessionIdForWorkspace,
  path,
  name,
  expandedPaths,
  onEntriesLoaded,
}: {
  projectId: string
  sessionId?: string
  path: string
  name: string
  expandedPaths: Set<string>
  onEntriesLoaded: (entries: AgentBoardDirEntry[]) => void
}) {
  const isExpanded = expandedPaths.has(path)
  const query = useQuery({
    queryKey: sessionIdForWorkspace
      ? ["session", "dir-entries", sessionIdForWorkspace, path]
      : ["agent-board", "dir-entries", projectId, path],
    queryFn: () => sessionIdForWorkspace
      ? fetchSessionDirEntries(sessionIdForWorkspace, path)
      : fetchProjectDirEntries(projectId, path),
    enabled: isExpanded && (sessionIdForWorkspace ? !!sessionIdForWorkspace : Boolean(projectId)),
    staleTime: 30_000,
    select: sortDirEntries,
  })

  useEffect(() => {
    if (query.data) {
      onEntriesLoaded(query.data)
    }
  }, [query.data, onEntriesLoaded])

  return (
    <FileTreeFolder path={path} name={name}>
      {isExpanded ? (
        query.isLoading ? (
          <div className="px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">加载中...</div>
        ) : query.data?.map((entry) =>
          entry.is_dir ? (
            <AgentBoardTreeNodeView
              key={entry.path}
              projectId={projectId}
              sessionId={sessionIdForWorkspace}
              path={entry.path}
              name={entry.name}
              expandedPaths={expandedPaths}
              onEntriesLoaded={onEntriesLoaded}
            />
          ) : (
            <FileTreeFile key={entry.path} path={entry.path} name={entry.name} />
          ),
        )
      ) : null}
    </FileTreeFolder>
  )
}

// ── Git Panel ──────────────────────────────────────────────────────────────

function formatGitError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  try {
    const parsed = JSON.parse(message) as { detail?: string }
    return parsed.detail || message
  } catch {
    return message
  }
}

function gitChangeLabel(change: AgentBoardGitChange) {
  if (change.status === "staged") return { label: "Added", className: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" }
  if (change.status === "untracked") return { label: "New", className: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400" }
  return { label: "Modified", className: "border-[hsl(var(--primary))]/25 bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]" }
}


// 前台会话一律运行在项目共享目录（#1425 移除了独立 worktree 会话），恢复只需知道会话 ID
export interface GitPanelRestoreSession {
  id: string
}

/** 智能体一轮对话结束（可能提交/恢复了版本）后，自动刷新 git 状态与版本记录。
 *
 * 两个信号都要听：当前查看会话的流式下降沿，以及项目里运行中的看板任务数下降
 * ——用户停留在主会话时，后台任务提交的版本否则永远不会出现在面板里。
 */
function useRefreshGitOnTurnEnd(
  projectId: string,
  sessionId: string | null,
  runningWorkerCount = 0,
) {
  const queryClient = useQueryClient()
  const streaming = useChatStore((s) => (sessionId ? (s.isStreaming[sessionId] ?? false) : false))
  // 需要检测外部 store 状态的下降沿（true→false），ref+effect 是标准做法
  const prevStreaming = useRef(streaming)
  const prevWorkerCount = useRef(runningWorkerCount)
  useEffect(() => {
    const turnEnded = prevStreaming.current && !streaming
    const workerFinished = runningWorkerCount < prevWorkerCount.current
    if ((turnEnded || workerFinished) && projectId) {
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "git-status", projectId] })
      // 版本记录必须 reset 而非 invalidate：后续页带着旧 head 快照参数，直接重拉会混出两代历史
      void queryClient.resetQueries({ queryKey: ["agent-board", "git-log", projectId] })
    }
    prevStreaming.current = streaming
    prevWorkerCount.current = runningWorkerCount
  }, [projectId, queryClient, streaming, runningWorkerCount])
}

/** 文件变更：左侧文件列表 + 提交，右侧点开文件后显示 diff。平面布局，无卡片。 */
export function GitChangesPanel({
  project,
  sessionId = null,
  runningWorkerCount = 0,
}: {
  project: Pick<AgentBoardProject, "id" | "workspace_path"> | null
  /** 当前打开的会话，用于在智能体一轮对话结束后自动刷新 */
  sessionId?: string | null
  /** 项目里运行中的看板任务数，任一任务结束也触发刷新 */
  runningWorkerCount?: number
}) {
  const queryClient = useQueryClient()
  const projectId = project?.id ? String(project.id) : ""
  useRefreshGitOnTurnEnd(projectId, sessionId, runningWorkerCount)
  const [message, setMessage] = useState("chore: 更新项目文件")
  const [actionError, setActionError] = useState("")
  const [actionStatus, setActionStatus] = useState("")
  const [runningAction, setRunningAction] = useState<"init" | "stage" | "push" | null>(null)
  const [stagingPath, setStagingPath] = useState<string | null>(null)
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null)

  const diffQuery = useQuery({
    queryKey: ["agent-board", "git-diff", projectId, selectedDiffPath],
    queryFn: () => fetchGitFileDiff(projectId, selectedDiffPath!),
    enabled: !!projectId && !!selectedDiffPath,
  })

  const gitQuery = useQuery({
    queryKey: ["agent-board", "git-status", projectId],
    queryFn: () => fetchGitStatus(projectId),
    enabled: !!projectId,
  })

  const gitStatus = gitQuery.data ?? null
  const changes = gitStatus?.changes ?? []
  const stagedCount = changes.filter((change) => change.index_status !== " " && change.index_status !== "?").length
  const canCommit = Boolean(gitStatus?.is_git && stagedCount > 0 && message.trim())

  const refreshGit = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["agent-board", "git-status", projectId] })
    // reset 而非 invalidate：后续页带着旧 head 快照参数，直接重拉会混出两代历史
    void queryClient.resetQueries({ queryKey: ["agent-board", "git-log", projectId] })
  }, [projectId, queryClient])

  const runAction = useCallback(
    async (action: "init" | "stage" | "push") => {
      setRunningAction(action)
      setActionError("")
      setActionStatus("")
      try {
        if (action === "init") {
          const ok = window.confirm("当前项目没有被 Git 管理，是否需要初始化？")
          if (!ok) return
          await initProjectGit(projectId)
          setActionStatus("已初始化 Git")
        } else if (action === "stage") {
          await stageProjectChanges(projectId)
          setActionStatus("已添加变更")
        } else {
          await commitAndPushProject(projectId, message.trim())
          setActionStatus("已提交")
        }
        refreshGit()
      } catch (error) {
        setActionError(formatGitError(error))
      } finally {
        setRunningAction(null)
      }
    },
    [message, projectId, refreshGit],
  )

  const stageOneChange = useCallback(
    async (path: string) => {
      setStagingPath(path)
      setActionError("")
      setActionStatus("")
      try {
        await stageProjectChange(projectId, path)
        setActionStatus(`已添加 ${path}`)
        refreshGit()
      } catch (error) {
        setActionError(formatGitError(error))
      } finally {
        setStagingPath(null)
      }
    },
    [projectId, refreshGit],
  )

  if (!project) {
    return (
      <div className="grid h-full place-items-center text-sm text-[hsl(var(--muted-foreground))]">
        项目加载中...
      </div>
    )
  }

  return (
    <div className="factory-git-panel flex h-full min-h-0 overflow-hidden bg-[hsl(var(--card))]">
      {/* 左：提交表单 + 文件列表 */}
      <div className="factory-git-changes flex w-72 min-w-0 shrink-0 flex-col border-r border-[hsl(var(--border))]">
        <div className="factory-git-section-header flex shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-3 py-2">
          {gitStatus?.is_git ? (
            <>
              <span className="min-w-0 truncate font-mono text-xs text-[hsl(var(--muted-foreground))]" title={gitStatus.project_repo || undefined}>
                {gitStatus.branch}
              </span>
              <span className={`shrink-0 border px-1.5 py-0.5 text-[10px] font-semibold ${
                gitStatus.has_project_repo
                  ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                  : "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400"
              }`}
              >
                {gitStatus.has_project_repo ? "有远端地址" : "本地仓库"}
              </span>
            </>
          ) : (
            <span className="text-xs font-semibold">变更</span>
          )}
          <button
            type="button"
            className="ml-auto grid h-6 w-6 shrink-0 place-items-center text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title="刷新"
            onClick={refreshGit}
          >
            <RefreshCw size={13} className={gitQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>

        {gitQuery.isLoading ? (
          <div className="flex items-center gap-2 p-3 text-sm text-[hsl(var(--muted-foreground))]">
            <Loader2 size={14} className="animate-spin" />
            加载中...
          </div>
        ) : !gitStatus?.is_git ? (
          <div className="grid gap-3 p-4">
            <strong className="text-sm">当前项目没有被 Git 管理</strong>
            <p className="text-sm text-[hsl(var(--muted-foreground))]">
              初始化后可以查看变更并添加到提交中。
            </p>
            <button
              type="button"
              className="w-fit bg-[hsl(var(--primary))] px-3 py-2 text-sm font-bold text-[hsl(var(--primary-foreground))] disabled:opacity-60"
              disabled={runningAction === "init"}
              onClick={() => void runAction("init")}
            >
              {runningAction === "init" ? "初始化中..." : "初始化 Git"}
            </button>
          </div>
        ) : (
          <>
            <div className="grid shrink-0 gap-2 border-b border-[hsl(var(--border))] p-3">
              <textarea
                className="min-h-14 resize-none border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2.5 py-1.5 text-sm outline-none focus:ring-1 focus:ring-[hsl(var(--ring))]"
                rows={2}
                placeholder="提交说明"
                value={message}
                onChange={(event) => setMessage(event.target.value)}
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  className="flex-1 border border-[hsl(var(--primary))]/30 px-2 py-1.5 text-xs font-bold text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/10 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={changes.length === 0 || runningAction !== null}
                  onClick={() => void runAction("stage")}
                >
                  {runningAction === "stage" ? "添加中..." : "添加全部变更"}
                </button>
                <button
                  type="button"
                  className="flex-1 bg-[hsl(var(--primary))] px-2 py-1.5 text-xs font-extrabold text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={!canCommit || runningAction !== null}
                  title={stagedCount === 0 ? "请先添加变更，再提交" : undefined}
                  onClick={() => void runAction("push")}
                >
                  {runningAction === "push" ? "提交中..." : "提交"}
                </button>
              </div>
              {actionError ? (
                <p className="border border-red-500/25 bg-red-500/10 px-2 py-1 text-xs text-red-700 dark:text-red-400">
                  {actionError}
                </p>
              ) : null}
              {actionStatus ? (
                <p className="border border-emerald-500/25 bg-emerald-500/10 px-2 py-1 text-xs text-emerald-700 dark:text-emerald-400">
                  {actionStatus}
                </p>
              ) : null}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {changes.length === 0 ? (
                <p className="py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                  没有未提交的变更
                </p>
              ) : (
                changes.map((change) => {
                  const label = gitChangeLabel(change)
                  const canStage = change.status === "modified" || change.status === "untracked"
                  const isSelected = selectedDiffPath === change.path
                  return (
                    <div
                      key={`${change.index_status}${change.worktree_status}:${change.path}`}
                      className={`git-change-row grid cursor-pointer grid-cols-[1fr_auto_24px] items-center gap-2 border-b border-[hsl(var(--border))]/60 px-3 py-2 font-mono text-xs transition-colors ${
                        isSelected
                          ? "bg-[hsl(var(--primary))]/10"
                          : "hover:bg-[hsl(var(--muted))]"
                      }`}
                      onClick={() => setSelectedDiffPath(isSelected ? null : change.path)}
                      onKeyDown={(e) => { if (e.key === "Enter") setSelectedDiffPath(isSelected ? null : change.path) }}
                    >
                      <span className="truncate" title={change.path}>{change.path}</span>
                      <span className={`border px-1.5 py-0.5 text-center font-sans text-[10px] font-semibold ${label.className}`}>
                        {label.label}
                      </span>
                      {canStage ? (
                        <button
                          type="button"
                          className="grid h-6 w-6 place-items-center text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                          title="添加到已暂存"
                          disabled={stagingPath === change.path || runningAction !== null}
                          onClick={(e) => { e.stopPropagation(); void stageOneChange(change.path) }}
                        >
                          {stagingPath === change.path ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                        </button>
                      ) : (
                        <span />
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </>
        )}
      </div>

      {/* 右：diff 详情 */}
      <div className="factory-git-diff flex min-h-0 min-w-0 flex-1 flex-col">
        {selectedDiffPath ? (
          <>
            <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3 py-2">
              <span className="truncate font-mono text-xs font-semibold">{selectedDiffPath}</span>
              <button
                type="button"
                className="grid h-5 w-5 shrink-0 place-items-center text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
                onClick={() => setSelectedDiffPath(null)}
              >
                <X size={12} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {diffQuery.isLoading ? (
                <div className="flex items-center gap-2 p-3 text-xs text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={12} className="animate-spin" /> 加载中...
                </div>
              ) : diffQuery.isError ? (
                <p className="p-3 text-xs text-red-500">加载失败</p>
              ) : (
                <DiffView type={diffQuery.data?.type ?? "diff"} content={diffQuery.data?.content ?? ""} truncated={diffQuery.data?.truncated} />
              )}
            </div>
          </>
        ) : (
          <div className="grid h-full place-items-center text-sm text-[hsl(var(--muted-foreground))]">
            点击左侧文件查看改动
          </div>
        )}
      </div>
    </div>
  )
}

/** 版本记录：左侧提交图，点开节点后右侧显示该版本的文件变化。 */
export function GitHistoryPanel({
  project,
  sessionId = null,
  runningWorkerCount = 0,
  restoreSession = null,
}: {
  project: Pick<AgentBoardProject, "id" | "workspace_path"> | null
  /** 当前查看的会话（含只读的看板后台会话），用于对话轮次结束后自动刷新 */
  sessionId?: string | null
  /** 项目里运行中的看板任务数，任一任务结束也触发刷新 */
  runningWorkerCount?: number
  /** 可作为恢复目标的会话；只读围观会话传 null，恢复禁用但刷新照常 */
  restoreSession?: GitPanelRestoreSession | null
}) {
  const projectId = project?.id ? String(project.id) : ""
  useRefreshGitOnTurnEnd(projectId, sessionId, runningWorkerCount)

  const restoreDisabledReason = restoreSession ? null : "请先打开一个对话"
  const handleRestore = useCallback(
    async (shortSha: string) => {
      if (!restoreSession) return
      // 直接经 socket 发送独立消息，不经过共享输入框——避免把用户没发出去的草稿一并带上
      if (useChatStore.getState().isStreaming[restoreSession.id]) {
        toast.error("智能体正在工作中，请等它完成后再恢复")
        return
      }
      try {
        // 指令只带经过校验的 SHA。提交标题是仓库数据（导入的仓库可能被恶意构造），
        // 拼进指令等于把不可信内容提升为用户指示
        await getSocket().send(
          restoreSession.id,
          `请把项目恢复到版本 ${shortSha} 的状态。如果当前有未提交的改动，恢复完成后这些改动必须仍以未提交的状态保留在工作区里；如果无法保证（比如和恢复内容有冲突），先询问我该怎么处理，再继续操作。`,
          "executing",
        )
      } catch {
        toast.error("恢复指令发送失败，请重试")
        return
      }
      // send 在会话恰好转为工作中时会静默放弃发送；只有真正进入流式才算发出
      if (useChatStore.getState().isStreaming[restoreSession.id]) {
        toast.success("恢复指令已发送给智能体")
      } else {
        toast.error("恢复指令没有发出，请等当前回复结束后再试")
      }
    },
    [restoreSession],
  )

  if (!project) {
    return (
      <div className="grid h-full place-items-center text-sm text-[hsl(var(--muted-foreground))]">
        项目加载中...
      </div>
    )
  }

  return (
    <div className="h-full min-h-0 bg-[hsl(var(--card))]">
      <GitGraphSection
        projectId={projectId}
        onRestore={handleRestore}
        restoreDisabledReason={restoreDisabledReason}
      />
    </div>
  )
}

// ── Publish Panel ──────────────────────────────────────────────────────────

const PUBLISH_STATUS_LABELS: Record<string, string> = {
  running: "运行中",
  restarting: "重启中",
  exited: "已停止",
}

const PUBLISH_STATUS_DOT: Record<string, string> = {
  running: "bg-emerald-500",
  restarting: "bg-amber-400 animate-pulse",
  exited: "bg-[hsl(var(--muted-foreground))]/50",
}

function resolvePublishedAppUrl(url: string): string {
  if (typeof window === "undefined") return url
  return url.replace("{HOST}", window.location.hostname)
}

function formatPublishTime(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "—"
  const millis = value > 10_000_000_000 ? value : value * 1000
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(millis))
}

export function PublishPanel({ projectId }: { projectId: string }) {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const _projectSessions = sessionsQuery.data ?? []
  const appsQuery = useQuery({
    queryKey: ["agent-board", "published-apps", projectId],
    queryFn: () => fetchProjectPublishedApps(projectId),
    enabled: !!projectId,
    refetchInterval: 30_000,
  })

  const apps = appsQuery.data ?? []
  const activeApp = useMemo(
    () =>
      selectedSessionId
        ? apps.find((a) => a.session_id === selectedSessionId) ?? apps[0] ?? null
        : apps[0] ?? null,
    [apps, selectedSessionId],
  )
  const serviceUrl = activeApp ? resolvePublishedAppUrl(activeApp.url) : null
  const probe = usePortProbe(serviceUrl ?? "")
  const probeDisplay = getProbeDisplay(serviceUrl ? probe.data : undefined)
  const activeStatusLabel = activeApp
    ? (PUBLISH_STATUS_LABELS[activeApp.status] ?? activeApp.status)
    : "等待预览"

  return (
    <div className="flex h-full min-h-0 bg-background">
      <main className="min-w-0 flex-1 overflow-y-auto bg-background">
        <section className="border-b border-border bg-card px-6 py-5">
          <div className="mb-3 flex items-center gap-2">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-emerald-50 text-sm font-bold text-emerald-600 dark:bg-emerald-950 dark:text-emerald-400">
              1
            </span>
            <h3 className="text-base font-semibold text-foreground">开发预览</h3>
            <span className="rounded-md border border-emerald-100 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400">
              临时 · 仅你可见
            </span>
            <div className="flex-1" />
            <span className={`inline-flex items-center gap-1 text-sm ${probeDisplay.textClass}`}>
              <span className={`h-2 w-2 rounded-full ${probeDisplay.dotClass}`} />
              {activeApp ? activeStatusLabel : "未创建"}
            </span>
          </div>

          <div className="mb-3 flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
            <ArrowUpRight size={15} className="text-primary" />
            <span className="min-w-0 flex-1 truncate font-mono text-sm text-primary">
              {serviceUrl || "等待开发会话发布预览地址"}
            </span>
            {serviceUrl ? (
              <a
                href={serviceUrl}
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-border bg-card px-3 py-1.5 text-sm text-foreground hover:bg-accent"
              >
                打开预览
              </a>
            ) : null}
          </div>

          <p className="text-sm leading-6 text-muted-foreground">
            随智能体改动自动更新，用于联调与确认；不对外，不占用正式地址。
          </p>

          <div className="mt-3 overflow-hidden rounded-lg border border-border">
            <div className="flex items-center gap-2 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground">
              <ChevronRight size={14} />
              运行详情（端口 / 进程 / 输出）
              <div className="flex-1" />
              <span className="font-mono text-xs text-emerald-600 dark:text-emerald-400">
                {activeApp ? `${activeApp.app_port} -> ${activeApp.host_port}` : "等待中"}
              </span>
            </div>
            <div className="flex flex-wrap gap-2 px-3 py-2 font-mono text-xs text-muted-foreground">
              {activeApp ? (
                <>
                  <span className="rounded-md bg-muted px-2 py-1">应用 :{activeApp.app_port}</span>
                  <span className="rounded-md bg-muted px-2 py-1">主机 :{activeApp.host_port}</span>
                  <span className="rounded-md bg-muted px-2 py-1">
                    {probeDisplay.label || activeStatusLabel}
                  </span>
                </>
              ) : (
                <span className="rounded-md bg-muted px-2 py-1">
                  暂无预览端口
                </span>
              )}
            </div>
          </div>
        </section>

        <div className="flex items-center gap-2 border-b border-border px-6 py-4 text-sm text-muted-foreground">
          <ChevronRight size={14} className="rotate-90" />
          确认无误后，正式发布给真实用户
        </div>

        <section className="border-b border-border bg-card px-6 py-5">
          <div className="mb-3 flex items-center gap-2">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-foreground text-sm font-bold text-background">
              2
            </span>
            <h3 className="text-base font-semibold text-foreground">正式发布</h3>
            <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              生产 · 对外
            </span>
            <div className="flex-1" />
            <span className="text-sm text-muted-foreground">
              {apps.length > 0 ? "可发布" : "未部署"}
            </span>
          </div>
          <p className="mb-4 text-sm leading-6 text-muted-foreground">
            稳定地址，面向真实用户访问；发布成功后该应用可进入正式服务列表。
          </p>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={!activeApp}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-foreground px-4 text-sm font-medium text-background disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Rocket size={15} />
              部署到生产
            </button>
            <span className="text-sm text-muted-foreground">
              将使用当前预览中的版本
            </span>
          </div>
        </section>

        <section className="px-6 py-5">
          <div className="mb-3 text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground">
            发布历史
          </div>
          <div className="space-y-3">
            {apps.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-card px-4 py-6 text-sm text-muted-foreground">
                暂无发布记录。开发会话创建预览后会出现在这里。
              </div>
            ) : (
              apps.map((app) => {
                const statusLabel = PUBLISH_STATUS_LABELS[app.status] ?? app.status
                const dotClass = PUBLISH_STATUS_DOT[app.status] ?? PUBLISH_STATUS_DOT.exited
                const isActive = activeApp?.session_id === app.session_id
                return (
                  <button
                    key={app.session_id}
                    type="button"
                    className={`flex w-full items-start gap-3 rounded-lg border bg-card px-4 py-3 text-left ${
                      isActive ? "border-primary/40 ring-1 ring-primary/40" : "border-border"
                    }`}
                    onClick={() => setSelectedSessionId(app.session_id)}
                  >
                    <span className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-foreground">{app.name}</div>
                      <div className="mt-1 font-mono text-xs text-muted-foreground">
                        :{app.app_port} -&gt; :{app.host_port} · {formatPublishTime(app.created_at)}
                      </div>
                    </div>
                    <span className="rounded-md border border-emerald-100 bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-400">
                      {statusLabel}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </section>
      </main>

      <aside className="flex w-[380px] shrink-0 flex-col border-l border-border bg-card">
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
          <span className="text-sm font-medium text-foreground">发布日志</span>
          <span className="font-mono text-xs text-muted-foreground">预览</span>
          <div className="flex-1" />
          <button
            type="button"
            className="grid h-6 w-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            title="刷新"
            onClick={() => void appsQuery.refetch()}
          >
            <RefreshCw size={13} className={appsQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 font-mono text-sm leading-7 text-foreground">
          {appsQuery.isLoading || sessionsQuery.isLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              加载发布状态...
            </div>
          ) : activeApp ? (
            <>
              <div><span className="text-emerald-400">$</span> blade publish preview</div>
              <div>应用: {activeApp.name}</div>
              <div>端口: {activeApp.app_port} -&gt; {activeApp.host_port}</div>
              <div>状态: {activeStatusLabel}</div>
              <div>探测: {probeDisplay.label || "检测中"}</div>
              <div className="text-emerald-400">预览就绪: {serviceUrl}</div>
            </>
          ) : (
            <>
              <div><span className="text-emerald-400">$</span> 等待预览</div>
              <div>当前项目暂无已发布的应用</div>
              <div>请通过智能体启动开发预览</div>
            </>
          )}
        </div>
      </aside>
    </div>
  )
}

// ── Service Panel ──────────────────────────────────────────────────────────

interface ServiceEntry {
  sessionId: string
  sessionTitle: string
  typeLabel: string
  containerPort: number
  hostPort: number
  taskId: string | null
}

function accessUrl(hostPort: number): string {
  const hostname = window.location.hostname || "localhost"
  return `http://${hostname}:${hostPort}`
}

const PROBE_INTERVAL = 12_000
const PROBE_TIMEOUT = 3_000

interface ProbeResult {
  portOpen: boolean
  statusCode: number | null
}

type PortProbeQuery = UseQueryResult<ProbeResult, Error>

function getProbeDisplay(probe: ProbeResult | undefined) {
  const portOpen = probe?.portOpen ?? false
  const statusCode = probe?.statusCode ?? null
  if (!portOpen) {
    return {
      reachable: false,
      dotClass: "bg-[hsl(var(--muted-foreground))]/40",
      textClass: "text-[hsl(var(--muted-foreground))]",
      label: "不可达",
      shortLabel: "",
    }
  }
  if (statusCode === 200) {
    return {
      reachable: true,
      dotClass: "bg-emerald-500",
      textClass: "text-emerald-600 dark:text-emerald-400",
      label: "正常（200）",
      shortLabel: "200",
    }
  }
  if (statusCode != null) {
    return {
      reachable: true,
      dotClass: "bg-amber-500",
      textClass: "text-amber-600 dark:text-amber-400",
      label: `异常（${statusCode}）`,
      shortLabel: String(statusCode),
    }
  }
  return {
    reachable: true,
    dotClass: "bg-sky-500",
    textClass: "text-sky-600 dark:text-sky-400",
    label: "端口开启",
    shortLabel: "开启",
  }
}

async function probePort(url: string): Promise<ProbeResult> {
  if (!url) {
    return { portOpen: false, statusCode: null }
  }
  const target = `${url.replace(/\/$/, "")}/`
  // Try cors GET first for status code
  try {
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), PROBE_TIMEOUT)
    const resp = await fetch(target, { method: "GET", mode: "cors", cache: "no-store", credentials: "omit", signal: ctrl.signal })
    window.clearTimeout(timer)
    if (resp.status !== 200) {
      const responseText = await resp.text().catch(() => "")
      if (!responseText.trim()) {
        return { portOpen: false, statusCode: resp.status }
      }
    }
    return { portOpen: true, statusCode: resp.status }
  } catch { /* fall through */ }
  // Fallback: no-cors (can detect open but no status)
  try {
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), PROBE_TIMEOUT)
    await fetch(target, { method: "GET", mode: "no-cors", cache: "no-store", credentials: "omit", signal: ctrl.signal })
    window.clearTimeout(timer)
    return { portOpen: true, statusCode: null }
  } catch {
    return { portOpen: false, statusCode: null }
  }
}

function usePortProbe(url: string) {
  return useQuery({
    queryKey: ["port-probe", url],
    queryFn: () => probePort(url),
    refetchInterval: PROBE_INTERVAL,
    retry: false,
  })
}

export function ServicePanel({ projectId }: { projectId: string }) {
  const allStoreSessions = useSessionStore((s) => s.sessions)
  const [selectedService, setSelectedService] = useState<ServiceEntry | null>(null)

  const agentConfigsQuery = useQuery({
    queryKey: ["agent-board", "agent-configs", projectId],
    queryFn: () => fetchAgentConfigs(projectId),
    enabled: !!projectId,
  })
  const serviceLabelMap = useMemo(
    () => Object.fromEntries((agentConfigsQuery.data ?? []).map((c) => [c.agent_key, c.alias])),
    [agentConfigsQuery.data],
  )

  const sessionsQuery = useQuery({
    queryKey: ["agent-board", "sessions", projectId],
    queryFn: () => fetchProjectSessions(projectId),
    enabled: !!projectId,
  })
  const factorySessions = sessionsQuery.data ?? []
  const sessionIds = factorySessions.map((s) => s.session_id)

  // Fetch session details (ports) + background tasks for all sessions
  const servicesQuery = useQuery({
    queryKey: ["agent-board", "all-services", projectId, sessionIds.join(",")],
    queryFn: async () => {
      const results = await Promise.all(
        factorySessions.map(async (fs) => {
          try {
            const [detail, tasks] = await Promise.all([
              sessionsApi.getSession(fs.session_id),
              sessionsApi.listBackgroundTasks(fs.session_id),
            ])
            return { factorySession: fs, detail, tasks }
          } catch {
            return null
          }
        }),
      )
      return results.filter(Boolean) as Array<{
        factorySession: AgentBoardSession
        detail: Awaited<ReturnType<typeof sessionsApi.getSession>>
        tasks: Awaited<ReturnType<typeof sessionsApi.listBackgroundTasks>>
      }>
    },
    enabled: sessionIds.length > 0,
    refetchInterval: 15_000,
  })

  // Build flat service list
  const services: ServiceEntry[] = (servicesQuery.data ?? []).flatMap(({ factorySession: fs, detail, tasks }) => {
    const ports = detail.ports ?? []
    if (ports.length === 0) return []
    const storeSession = allStoreSessions.find((s) => s.id === fs.session_id)
    const typeLabel = serviceLabelMap[fs.session_type] ?? displayBizRole(fs.session_type)
    const title = storeSession?.intent && storeSession.intent !== typeLabel
      ? storeSession.intent
      : fs.label || typeLabel || "对话"
    // Ports belong to tasks that got far enough to bind one; a task that was
    // cancelled or lost may still be holding it, so include those too.
    const runningTasks = tasks.filter((t) => t.status !== "failed")
    return ports.flatMap((port) => {
      const matchedTask = runningTasks.find((t) => t.command?.includes(String(port.container_port)))
      if (!matchedTask) return []
      return {
        sessionId: fs.session_id,
        sessionTitle: title,
        typeLabel,
        containerPort: port.container_port,
        hostPort: port.host_port,
        taskId: matchedTask.id,
      }
    })
  })

  // Auto-select first service
  const active = selectedService
    ? services.find((s) => s.sessionId === selectedService.sessionId && s.hostPort === selectedService.hostPort) ?? services[0] ?? null
    : services[0] ?? null

  // Group by session
  const sessionGroups = useMemo(() => {
    const map = new Map<string, { sessionId: string; title: string; typeLabel: string; solutionId: string; services: ServiceEntry[] }>()
    for (const svc of services) {
      let group = map.get(svc.sessionId)
      if (!group) {
        const fs = factorySessions.find((f) => f.session_id === svc.sessionId)
        group = { sessionId: svc.sessionId, title: svc.sessionTitle, typeLabel: svc.typeLabel, solutionId: fs?.solution_id ?? "", services: [] }
        map.set(svc.sessionId, group)
      }
      group.services.push(svc)
    }
    return [...map.values()]
  }, [services, factorySessions])

  return (
    <div className="grid h-full grid-cols-[280px_1fr] gap-3">
      {/* Left: service cards grouped by session */}
      <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3.5 py-2.5">
          <h3 className="text-[13px] font-extrabold">服务</h3>
          <button
            type="button"
            className="grid h-6 w-6 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
            title="刷新"
            onClick={() => void servicesQuery.refetch()}
          >
            <RefreshCw size={12} className={servicesQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>
        <div className="overflow-y-auto p-3">
          {servicesQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-[hsl(var(--muted-foreground))]">
              <Loader2 size={14} className="animate-spin" />
              加载中...
            </div>
          ) : services.length === 0 ? (
            <p className="py-4 text-center text-xs text-[hsl(var(--muted-foreground))]">
              暂无服务。在代码开发对话中启动应用后会出现在这里。
            </p>
          ) : (
            <div className="grid gap-4">
              {sessionGroups.map((group) => (
                <ServiceSessionGroup
                  key={group.sessionId}
                  group={group}
                  active={active}
                  onSelect={setSelectedService}
                  onGoToChat={() => {
                    const url = group.solutionId === "app-dev"
                      ? `/p/${projectId}/chat/${group.sessionId}`
                      : group.solutionId
                        ? `/sol/${solutionRouteSegment(group.solutionId)}/sess/${group.sessionId}`
                        : `/chat/${group.sessionId}`
                    window.open(url, "_blank", "noopener,noreferrer")
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right: preview / logs */}
      <ServiceDetailPanel key={active ? `${active.sessionId}:${active.hostPort}` : "__none"} active={active} />
    </div>
  )
}

// ── Service: session group (left sidebar) ──────────────────────────────────

function ServiceSessionGroup({
  group,
  active,
  onSelect,
  onGoToChat,
}: {
  group: { sessionId: string; title: string; typeLabel: string; solutionId: string; services: ServiceEntry[] }
  active: ServiceEntry | null
  onSelect: (svc: ServiceEntry) => void
  onGoToChat: () => void
}) {
  const [showClosed, setShowClosed] = useState(false)

  // Probe each port in this group
  const probes = new Map<number, ReturnType<typeof usePortProbe>>()
  for (const svc of group.services) {
    probes.set(svc.hostPort, usePortProbe(accessUrl(svc.hostPort)))
  }

  const openPorts: ServiceEntry[] = []
  const closedPorts: ServiceEntry[] = []
  for (const svc of group.services) {
    if (getProbeDisplay(probes.get(svc.hostPort)?.data).reachable) openPorts.push(svc)
    else closedPorts.push(svc)
  }

  return (
    <div>
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="truncate text-xs font-bold">{group.title}</span>
        <span className="shrink-0 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          {group.typeLabel}
        </span>
        <button
          type="button"
          className="ml-auto grid h-5 w-5 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          title="打开对话"
          onClick={onGoToChat}
        >
          <MessageSquare size={11} />
        </button>
      </div>
      <div className="grid gap-1.5">
        {openPorts.map((svc) => (
          <ServicePortRow
            key={svc.hostPort}
            svc={svc}
            probe={probes.get(svc.hostPort)!}
            isActive={active?.sessionId === svc.sessionId && active?.hostPort === svc.hostPort}
            onSelect={onSelect}
          />
        ))}
        {closedPorts.length > 0 ? (
          <>
            <button
              type="button"
              className="flex items-center gap-1 px-1 py-1 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              onClick={() => setShowClosed((v) => !v)}
            >
              <ChevronRight size={11} className={`transition-transform ${showClosed ? "rotate-90" : ""}`} />
              未开启 ({closedPorts.length})
            </button>
            {showClosed
              ? closedPorts.map((svc) => (
                  <ServicePortRow
                    key={svc.hostPort}
                    svc={svc}
                    probe={probes.get(svc.hostPort)!}
                    isActive={active?.sessionId === svc.sessionId && active?.hostPort === svc.hostPort}
                    onSelect={onSelect}
                  />
                ))
              : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

function ServicePortRow({
  svc,
  probe,
  isActive,
  onSelect,
}: {
  svc: ServiceEntry
  probe: PortProbeQuery
  isActive: boolean
  onSelect: (svc: ServiceEntry) => void
}) {
  const url = accessUrl(svc.hostPort)
  const probeDisplay = getProbeDisplay(probe.data)

  return (
    <div
      className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left ${
        isActive
          ? "border-[hsl(var(--primary))]/35 bg-[hsl(var(--primary))]/5"
          : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:border-[hsl(var(--primary))]/20"
      }`}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2"
        onClick={() => onSelect(svc)}
      >
        {/* Status dot */}
        {probe.isLoading ? (
          <Loader2 size={10} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
        ) : (
          <span className={`h-2 w-2 shrink-0 rounded-full ${probeDisplay.dotClass}`} />
        )}
        <span className="truncate font-mono text-xs">:{svc.containerPort} → :{svc.hostPort}</span>
        {/* Status badge */}
        {!probe.isLoading && probeDisplay.shortLabel ? (
          <span className={`shrink-0 text-[10px] ${probeDisplay.textClass}`}>
            {probeDisplay.shortLabel}
          </span>
        ) : null}
      </button>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="grid h-6 w-6 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        title="新窗口打开"
      >
        <ArrowUpRight size={13} />
      </a>
    </div>
  )
}

// ── Service: detail panel (right side) ─────────────────────────────────────

function ServiceDetailPanel({ active }: { active: ServiceEntry | null }) {
  const [tab, setTab] = useState<"preview" | "log">("preview")
  const hasLog = active?.taskId != null



  if (!active) {
    return (
      <div className="grid place-items-center overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-xs text-[hsl(var(--muted-foreground))]">
        选择左侧服务查看预览
      </div>
    )
  }

  const url = accessUrl(active.hostPort)

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      {/* Header: tab bar */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3">
        <div className="flex">
          <button
            type="button"
            onClick={() => setTab("preview")}
            className={`relative px-3 py-2 text-xs font-medium transition-colors ${
              tab === "preview" ? "text-[hsl(var(--foreground))]" : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            预览
            {tab === "preview" ? <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-[hsl(var(--primary))]" /> : null}
          </button>
          {hasLog ? (
            <button
              type="button"
              onClick={() => setTab("log")}
              className={`relative px-3 py-2 text-xs font-medium transition-colors ${
                tab === "log" ? "text-[hsl(var(--foreground))]" : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              日志
              {tab === "log" ? <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-[hsl(var(--primary))]" /> : null}
            </button>
          ) : null}
        </div>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          title="新窗口打开"
        >
          <ArrowUpRight size={14} />
        </a>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1">
        {tab === "preview" ? (
          <iframe
            key={url}
            src={url}
            title="服务预览"
            className="h-full w-full border-none"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          />
        ) : hasLog ? (
          <ServiceLog sessionId={active.sessionId} taskId={active.taskId!} />
        ) : null}
      </div>
    </div>
  )
}

function ServiceLog({ sessionId, taskId }: { sessionId: string; taskId: string }) {
  const logQuery = useQuery({
    queryKey: ["agent-board", "service-log", sessionId, taskId],
    queryFn: () => sessionsApi.getBackgroundTask(sessionId, taskId, 200),
    refetchInterval: 5_000,
  })

  const lines = logQuery.data?.output_preview ?? logQuery.data?.output?.split("\n") ?? []

  return (
    <pre className="h-full overflow-auto bg-[#101827] p-3.5 font-mono text-xs leading-[1.65] text-blue-100">
      <code>
        {logQuery.isLoading
          ? "加载日志中..."
          : lines.length > 0
            ? lines.join("\n")
            : "(暂无输出)"}
      </code>
    </pre>
  )
}
