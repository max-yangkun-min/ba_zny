import { apiFetchResponse, appDevTemplatesApi, useAuthStore, useSessionStore } from "@/agent"
import { SidebarUserFooter } from "@/components/layout/SidebarUserFooter"
import { VersionBadge } from "@/components/layout/VersionBadge"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { useMediaQuery } from "@/hooks/use-media-query"
import { SOFTWARE_FACTORY_SCENE } from "@/lib/app-scene"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import * as AlertDialog from "@radix-ui/react-alert-dialog"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  ListTodo,
  MessageSquare,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Plus,
  Search,
  Pin,
  Trash2,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"

const API = "/api/agent-board"
const FACTORY_SIDEBAR_WIDTH_KEY = "factory-sidebar-width"
const FACTORY_SIDEBAR_DEFAULT_WIDTH = 300
const FACTORY_SIDEBAR_MIN_WIDTH = 240
const FACTORY_SIDEBAR_MAX_WIDTH = 480

function clampFactorySidebarWidth(width: number) {
  return Math.min(FACTORY_SIDEBAR_MAX_WIDTH, Math.max(FACTORY_SIDEBAR_MIN_WIDTH, width))
}

function readFactorySidebarWidth() {
  if (typeof window === "undefined") return FACTORY_SIDEBAR_DEFAULT_WIDTH
  const stored = Number(window.localStorage.getItem(FACTORY_SIDEBAR_WIDTH_KEY))
  return Number.isFinite(stored)
    ? clampFactorySidebarWidth(stored)
    : FACTORY_SIDEBAR_DEFAULT_WIDTH
}

function saveFactorySidebarWidth(width: number) {
  window.localStorage.setItem(
    FACTORY_SIDEBAR_WIDTH_KEY,
    String(Math.round(clampFactorySidebarWidth(width))),
  )
}

interface SidebarProject {
  id: number
  name: string
  description: string
  user_id?: string
  workspace_path?: string
  is_favorite?: boolean
  created_at: string
  updated_at: string
}

export interface SidebarSession {
  session_id: string
  session_type: string
  label: string
  biz_role_id: string
  created_at: string
  is_headless?: boolean
  board_task_id?: number | null
  owner_user_id?: string | null
  owner_username?: string | null
  owner_display_name?: string | null
}

interface FactoryWorkspaceSidebarProps {
  currentProject: SidebarProject | null
  currentSessions: SidebarSession[]
  currentSessionsLoading?: boolean
  drafts?: SidebarSession[]
  activeSessionId: string | null
  collapsed: boolean
  creatingConversation: boolean
  onToggle: () => void
  onCreateConversation: (projectId: number) => void | Promise<void>
  onSelectDraft?: (sessionId: string) => void
  onSelectSession: (projectId: number, sessionId: string) => void
  onRenameSession: (projectId: number, sessionId: string, title: string) => Promise<void>
  onRemoveSession: (projectId: number, sessionId: string) => void
}

async function fetchProjects(): Promise<SidebarProject[]> {
  const response = await apiFetchResponse(`${API}/projects`)
  if (!response.ok) return []
  return response.json()
}

async function fetchProjectSessions(projectId: number): Promise<SidebarSession[]> {
  const response = await apiFetchResponse(`${API}/projects/${projectId}/sessions`)
  if (!response.ok) return []
  return response.json()
}

async function fetchFactoryDrafts(): Promise<SidebarSession[]> {
  const response = await apiFetchResponse(`${API}/drafts`)
  if (!response.ok) return []
  return response.json()
}

class ProjectDeleteError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function deleteProject(projectId: number): Promise<void> {
  const response = await apiFetchResponse(`${API}/projects/${projectId}`, { method: "DELETE" })
  if (response.ok) return
  const body = await response.json().catch(() => null)
  const detail =
    body && typeof body === "object" && "detail" in body && typeof body.detail === "string"
      ? body.detail
      : ""
  throw new ProjectDeleteError(
    response.status,
    detail || (response.status === 404 ? "项目不存在或你无权删除" : "项目删除失败，请重试"),
  )
}

export function canDeleteFactoryProject(ownerUserId?: string, currentUserId?: string) {
  return Boolean(ownerUserId && currentUserId && ownerUserId === currentUserId)
}

export function isFactoryProjectQuery(queryKey: readonly unknown[], projectId: number) {
  return (
    queryKey[0] === "agent-board" &&
    queryKey[1] !== "projects" &&
    queryKey.slice(2).some((value) => String(value) === String(projectId))
  )
}

function projectInitial(name: string) {
  return Array.from(name.trim())[0] ?? "项"
}

function sessionIsVisible(_session: SidebarSession) {
  // 多用户协作：看板任务触发的会话也要显示在对话列表里（不再隐藏
  // agent_board_task），让所有成员看到全部协作动态。
  return true
}

export function shouldShowFactoryDrafts(collapsed: boolean, draftCount: number) {
  return !collapsed && draftCount > 0
}

export function FactoryWorkspaceSidebar({
  currentProject,
  currentSessions,
  currentSessionsLoading = false,
  drafts = [],
  activeSessionId,
  collapsed,
  creatingConversation,
  onToggle,
  onCreateConversation,
  onSelectDraft,
  onSelectSession,
  onRenameSession,
  onRemoveSession,
}: FactoryWorkspaceSidebarProps) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const storeSessions = useSessionStore((state) => state.sessions)
  const fetchAllSessions = useSessionStore((state) => state.fetchAllSessions)
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const currentUserId = useAuthStore((state) => state.user?.id)
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<number>>(
    () => new Set(currentProject ? [currentProject.id] : []),
  )
  const [draftsExpanded, setDraftsExpanded] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState(readFactorySidebarWidth)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const resizeStartRef = useRef({ pointerX: 0, width: FACTORY_SIDEBAR_DEFAULT_WIDTH })

  function resizeSidebar(width: number, persist = false) {
    const nextWidth = clampFactorySidebarWidth(width)
    setSidebarWidth(nextWidth)
    if (persist) saveFactorySidebarWidth(nextWidth)
  }

  function handleResizePointerDown(event: import("react").PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    resizeStartRef.current = { pointerX: event.clientX, width: sidebarWidth }
    event.currentTarget.setPointerCapture(event.pointerId)
    setSidebarResizing(true)
  }

  function handleResizePointerMove(event: import("react").PointerEvent<HTMLDivElement>) {
    if (!sidebarResizing) return
    resizeSidebar(resizeStartRef.current.width + event.clientX - resizeStartRef.current.pointerX)
  }

  function finishSidebarResize(event: import("react").PointerEvent<HTMLDivElement>) {
    if (!sidebarResizing) return
    const finalWidth = clampFactorySidebarWidth(
      resizeStartRef.current.width + event.clientX - resizeStartRef.current.pointerX,
    )
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setSidebarWidth(finalWidth)
    setSidebarResizing(false)
    saveFactorySidebarWidth(finalWidth)
  }
  const [pinnedOnly, setPinnedOnly] = useState(false)
  // 每个项目下默认只显示本人会话，其他成员会话折叠；集合内的项目展开全部
  const [showAllSessionProjectIds, setShowAllSessionProjectIds] = useState<Set<number>>(
    () => new Set(),
  )
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingProjectId, setEditingProjectId] = useState<number | null>(null)
  const [sessionTitleDraft, setSessionTitleDraft] = useState("")
  const [sessionTitleSaving, setSessionTitleSaving] = useState(false)
  const [creatingProjectId, setCreatingProjectId] = useState<number | null>(null)
  const [deletingProject, setDeletingProject] = useState<SidebarProject | null>(null)
  const [historyPreviewOpen, setHistoryPreviewOpen] = useState(false)
  const [historyPinnedOpen, setHistoryPinnedOpen] = useState(false)
  const historyCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const historyOpen = historyPreviewOpen || historyPinnedOpen

  const keepHistoryOpen = () => {
    if (historyCloseTimerRef.current) clearTimeout(historyCloseTimerRef.current)
    setHistoryPreviewOpen(true)
  }

  const scheduleHistoryClose = () => {
    if (historyCloseTimerRef.current) clearTimeout(historyCloseTimerRef.current)
    historyCloseTimerRef.current = setTimeout(() => setHistoryPreviewOpen(false), 120)
  }

  const projectsQuery = useQuery({
    queryKey: ["agent-board", "projects"],
    queryFn: fetchProjects,
  })
  const draftsQuery = useQuery({
    queryKey: ["agent-board", "drafts"],
    queryFn: fetchFactoryDrafts,
    enabled: drafts.length === 0,
  })
  const visibleDrafts = useMemo(
    () =>
      (drafts.length > 0 ? drafts : (draftsQuery.data ?? []))
        .slice()
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [drafts, draftsQuery.data],
  )
  const templatesQuery = useQuery({
    queryKey: ["app-dev", "templates"],
    queryFn: () => appDevTemplatesApi.list({ limit: 100 }),
    enabled: searchOpen,
    staleTime: 5 * 60 * 1000,
  })
  const projects = useMemo(() => {
    const items = projectsQuery.data ?? []
    const withCurrent = currentProject && !items.some((project) => project.id === currentProject.id)
      ? [currentProject, ...items]
      : items
    return [...withCurrent].sort(
      (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
    )
  }, [currentProject, projectsQuery.data])

  const sessionQueries = useQueries({
    queries: projects.map((project) => ({
      queryKey: ["agent-board", "sessions", String(project.id)],
      queryFn: () => fetchProjectSessions(project.id),
      staleTime: 30_000,
      enabled:
        searchOpen ||
        historyOpen ||
        (!collapsed &&
          project.id !== currentProject?.id &&
          expandedProjectIds.has(project.id)),
    })),
  })
  const sessionsByProjectId = useMemo(() => {
    const result = new Map<number, SidebarSession[]>()
    projects.forEach((project, index) => {
      const sessions = project.id === currentProject?.id
        ? currentSessions
        : (sessionQueries[index]?.data ?? [])
      result.set(
        project.id,
        sessions
          .filter(sessionIsVisible)
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
      )
    })
    return result
  }, [currentProject?.id, currentSessions, projects, sessionQueries])

  useEffect(() => {
    if (!currentProject) return
    setExpandedProjectIds((current) => {
      if (current.has(currentProject.id)) return current
      return new Set([...current, currentProject.id])
    })
  }, [currentProject])

  useEffect(() => {
    if (!searchOpen) return
    setSearchQuery("")
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSearchOpen(false)
    }
    window.addEventListener("keydown", closeOnEscape)
    return () => window.removeEventListener("keydown", closeOnEscape)
  }, [searchOpen])

  useEffect(
    () => () => {
      if (historyCloseTimerRef.current) clearTimeout(historyCloseTimerRef.current)
    },
    [],
  )

  const getSessionTitle = (session: SidebarSession) => {
    const intent = storeSessions.find((item) => item.id === session.session_id)?.intent?.trim()
    return intent || session.label || "未命名"
  }

  // 本人会话：无拥有者信息（老会话）或拥有者就是当前用户
  const isOwnSession = (session: SidebarSession) =>
    !session.owner_user_id || session.owner_user_id === currentUserId

  // 置顶的项目排在最前；开着「置顶」筛选时只留置顶项目。
  const visibleProjects = (pinnedOnly ? projects.filter((project) => project.is_favorite) : projects)
    .slice()
    .sort((a, b) => (a.is_favorite === b.is_favorite ? 0 : a.is_favorite ? -1 : 1))
  const normalizedSearch = searchQuery.trim().toLowerCase()
  const searchProjectResults = projects.filter((project) =>
    !normalizedSearch || `${project.name} ${project.description}`.toLowerCase().includes(normalizedSearch),
  )
  const searchTemplateResults = (templatesQuery.data?.items ?? []).filter((template) =>
    !normalizedSearch ||
    `${template.title} ${template.summary} ${template.category.label}`.toLowerCase().includes(normalizedSearch),
  )
  const searchSessionResults = projects
    .flatMap((project) =>
      (sessionsByProjectId.get(project.id) ?? [])
        .filter((session) => !normalizedSearch || getSessionTitle(session).toLowerCase().includes(normalizedSearch))
        .map((session) => ({ project, session })),
    )
    .sort((a, b) => Date.parse(b.session.created_at) - Date.parse(a.session.created_at))
  const searchResultsLoading =
    searchProjectResults.length === 0 &&
    searchTemplateResults.length === 0 &&
    searchSessionResults.length === 0 &&
    (projectsQuery.isPending ||
      templatesQuery.isPending ||
      sessionQueries.some((query) => query.isPending && query.fetchStatus === "fetching"))

  const beginRenameSession = (projectId: number, session: SidebarSession) => {
    setEditingProjectId(projectId)
    setEditingSessionId(session.session_id)
    setSessionTitleDraft(getSessionTitle(session))
  }

  const saveSessionTitle = async () => {
    const projectId = editingProjectId
    const sessionId = editingSessionId
    const nextTitle = sessionTitleDraft.trim()
    if (projectId === null || !sessionId || !nextTitle || sessionTitleSaving) return
    setSessionTitleSaving(true)
    try {
      await onRenameSession(projectId, sessionId, nextTitle)
      setEditingSessionId(null)
      setEditingProjectId(null)
    } finally {
      setSessionTitleSaving(false)
    }
  }

  const createConversationForProject = async (projectId: number) => {
    if (creatingProjectId !== null || creatingConversation) return
    setCreatingProjectId(projectId)
    try {
      await onCreateConversation(projectId)
    } catch (error) {
      // 建对话失败时必须让用户看到，否则点击后没有任何反馈。
      toast.error(error instanceof Error ? error.message : "新建对话失败，请重试")
    } finally {
      setCreatingProjectId(null)
    }
  }

  const deleteProjectMutation = useMutation({
    mutationFn: (project: SidebarProject) => deleteProject(project.id),
    onSuccess: (_result, project) => {
      setDeletingProject(null)
      setExpandedProjectIds((current) => {
        const next = new Set(current)
        next.delete(project.id)
        return next
      })
      setShowAllSessionProjectIds((current) => {
        const next = new Set(current)
        next.delete(project.id)
        return next
      })
      queryClient.setQueryData<SidebarProject[]>(["agent-board", "projects"], (current) =>
        current?.filter((item) => item.id !== project.id),
      )
      queryClient.removeQueries({
        predicate: (query) => isFactoryProjectQuery(query.queryKey, project.id),
      })
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      void fetchAllSessions().catch(() => {})
      if (currentProject?.id === project.id) {
        clearActiveSession()
        navigate("/projects")
      }
      toast.success("项目已删除")
    },
    onError: (error) => {
      if (error instanceof ProjectDeleteError && error.status === 404) {
        void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      }
      toast.error(error instanceof Error ? error.message : "项目删除失败，请重试")
    },
  })

  const renderSessionRow = (project: SidebarProject, session: SidebarSession) => {
    const active = project.id === currentProject?.id && session.session_id === activeSessionId
    return (
      <div key={session.session_id} className="hover-row group/session flex items-center rounded-md">
        {editingSessionId === session.session_id ? (
          <input
            // biome-ignore lint/a11y/noAutofocus: inline rename should be immediately editable
            autoFocus
            value={sessionTitleDraft}
            disabled={sessionTitleSaving}
            onChange={(event) => setSessionTitleDraft(event.target.value)}
            onBlur={() => setEditingSessionId(null)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                void saveSessionTitle()
              }
              if (event.key === "Escape") {
                event.preventDefault()
                setEditingSessionId(null)
              }
            }}
            className="mx-1 h-7 min-w-0 flex-1 rounded-md border border-sidebar-border bg-[hsl(var(--background))] px-2 text-[11px] outline-none focus:border-[hsl(var(--ring))]"
          />
        ) : (
          <button
            type="button"
            onClick={() => onSelectSession(project.id, session.session_id)}
            className="flex h-8 min-w-0 flex-1 items-center gap-1.5 px-2 text-left"
          >
            <MessageSquare size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
            <span
              className={`min-w-0 flex-1 truncate rounded-md px-2 py-0.5 text-[12px] leading-5 ${
                active
                  ? "bg-sidebar-item-active font-medium text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] group-hover/session:bg-sidebar-item-hover group-hover/session:text-[hsl(var(--foreground))]"
              }`}
            >
              {getSessionTitle(session)}
            </span>
            {session.board_task_id != null ? (
              <span
                className="shrink-0 rounded-full border border-[#2f6df6]/30 bg-[#eaf1ff] px-1 py-0.5 text-[8px] font-medium text-[#2f6df6] dark:bg-[#16233d] dark:text-[#7da2ff]"
                title={`看板任务 #${session.board_task_id}`}
              >
                #{session.board_task_id}
              </span>
            ) : null}
            {session.owner_user_id && session.owner_user_id !== currentUserId
              ? (() => {
                  const ownerName =
                    session.owner_display_name?.trim() || session.owner_username || "他人"
                  return (
                    <span
                      className="shrink-0 rounded-full bg-[hsl(var(--muted))] px-1 py-0.5 text-[8px] text-[hsl(var(--muted-foreground))]"
                      title={`会话拥有者：${ownerName}`}
                    >
                      {Array.from(ownerName).length > 3
                        ? `${Array.from(ownerName).slice(0, 3).join("")}…`
                        : ownerName}
                    </span>
                  )
                })()
              : null}
          </button>
        )}
        <div className="hover-row-actions pr-1">
          <button
            type="button"
            onClick={() => beginRenameSession(project.id, session)}
            className="grid h-6 w-6 place-items-center rounded hover:bg-sidebar-item-active"
            title="修改对话名称"
          >
            <Pencil size={11} />
          </button>
          <button
            type="button"
            onClick={() => onRemoveSession(project.id, session.session_id)}
            className="grid h-6 w-6 place-items-center rounded hover:bg-red-50 hover:text-red-600"
            title="从项目中移除"
          >
            <Trash2 size={11} />
          </button>
        </div>
      </div>
    )
  }

  return (
    <aside
      className={`relative flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar-bg text-sidebar-foreground ${
        sidebarResizing ? "select-none transition-none" : "transition-[width] duration-200"
      }`}
      style={{ width: isMobile ? "100%" : collapsed ? 68 : sidebarWidth }}
    >
      {!collapsed && !isMobile ? (
        <hr
          aria-label="调整软件工厂侧栏宽度"
          aria-orientation="vertical"
          aria-valuemin={FACTORY_SIDEBAR_MIN_WIDTH}
          aria-valuemax={FACTORY_SIDEBAR_MAX_WIDTH}
          aria-valuenow={Math.round(sidebarWidth)}
          tabIndex={0}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishSidebarResize}
          onPointerCancel={finishSidebarResize}
          onDoubleClick={() => resizeSidebar(FACTORY_SIDEBAR_DEFAULT_WIDTH, true)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
            event.preventDefault()
            resizeSidebar(sidebarWidth + (event.key === "ArrowRight" ? 16 : -16), true)
          }}
          className={`absolute -right-1 top-0 z-40 h-full w-2 cursor-[ew-resize] touch-none border-0 bg-transparent outline-none after:absolute after:left-1/2 after:top-0 after:h-full after:w-[3px] after:-translate-x-1/2 after:content-[''] ${
            sidebarResizing
              ? "after:bg-[hsl(var(--ring)/0.7)]"
              : "after:bg-transparent hover:after:bg-[hsl(var(--ring)/0.6)] focus-visible:after:bg-[hsl(var(--ring)/0.6)]"
          }`}
          style={{ cursor: "ew-resize" }}
          title="拖动调整侧栏宽度，双击恢复默认"
        />
      ) : null}
      <div
        className={`flex shrink-0 items-center ${
          collapsed ? "h-12 justify-center" : "h-14 px-3"
        }`}
      >
        <button
          type="button"
          onClick={() => navigate("/projects")}
          className="flex min-w-0 items-center gap-2 rounded-lg"
          title="软件工厂首页"
        >
          <img
            src={SOFTWARE_FACTORY_SCENE.icon}
            alt=""
            className="block h-8 w-8 shrink-0 object-contain"
          />
          {!collapsed ? (
            <span className="flex min-w-0 flex-col items-start">
              <span className="max-w-full truncate text-[15px] font-semibold leading-tight">
                {SOFTWARE_FACTORY_SCENE.title}
              </span>
              <VersionBadge className="mt-0.5" />
            </span>
          ) : null}
        </button>
        {!collapsed ? <div className="ml-auto" /> : null}
        {!collapsed ? (
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title="搜索"
            aria-label="搜索"
          >
            <Search size={16} />
          </button>
        ) : null}
        {!collapsed ? (
          <button
            type="button"
            onClick={onToggle}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title="折叠侧边栏"
          >
            <PanelLeft size={16} />
          </button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
        <nav className="mt-1 space-y-0.5">
          {collapsed ? (
            <>
              <SidebarAction collapsed icon={<PanelLeft size={16} />} label="展开侧边栏" onClick={onToggle} />
              <SidebarAction collapsed icon={<Search size={16} />} label="搜索" onClick={() => setSearchOpen(true)} />
              {currentProject ? (
                <button
                  type="button"
                  onClick={() => void createConversationForProject(currentProject.id)}
                  disabled={creatingConversation || creatingProjectId !== null}
                  className="flex h-9 w-full items-center justify-center rounded-lg hover:bg-sidebar-item-hover disabled:opacity-60"
                  title="新建对话"
                >
                  {creatingProjectId === currentProject.id ? (
                    <Loader2 size={17} className="animate-spin" />
                  ) : (
                    <MessageSquarePlus size={17} />
                  )}
                </button>
              ) : null}
            </>
          ) : null}
          <SidebarAction
            collapsed={collapsed}
            icon={<FolderOpen size={17} />}
            label="项目"
            onClick={() => {
              setPinnedOnly(false)
              navigate("/projects/list")
            }}
          />
          <SidebarAction
            collapsed={collapsed}
            icon={<FileText size={17} />}
            label="模板"
            onClick={() => navigate("/projects/templates")}
          />
          <SidebarAction
            collapsed={collapsed}
            active={pinnedOnly}
            icon={<Pin size={17} />}
            label="置顶"
            onClick={() => setPinnedOnly((current) => !current)}
          />
        </nav>

        <div className="my-3 border-t border-sidebar-border" />

        {!collapsed ? (
          <div className="mb-1 flex h-8 items-center justify-between px-2 text-[11px] font-semibold text-[hsl(var(--muted-foreground))]">
            <span id="factory-sidebar-projects-heading">
              {pinnedOnly ? "置顶项目" : "项目"}
            </span>
            <button
              type="button"
              onClick={() => navigate("/projects")}
              className="grid h-6 w-6 place-items-center rounded-md hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
              title="新建项目"
            >
              <Plus size={14} />
            </button>
          </div>
        ) : null}

        {collapsed ? (
          <Popover
            open={historyOpen}
            onOpenChange={(open) => {
              if (!open) {
                setHistoryPinnedOpen(false)
                setHistoryPreviewOpen(false)
              }
            }}
          >
            <PopoverAnchor asChild>
              <button
                type="button"
                onMouseEnter={keepHistoryOpen}
                onMouseLeave={scheduleHistoryClose}
                onFocus={keepHistoryOpen}
                onBlur={scheduleHistoryClose}
                onClick={() => {
                  if (historyPinnedOpen) {
                    setHistoryPinnedOpen(false)
                    setHistoryPreviewOpen(false)
                  } else {
                    setHistoryPinnedOpen(true)
                  }
                }}
                className={`grid h-10 w-full place-items-center rounded-lg transition-colors hover:bg-sidebar-item-hover ${
                  historyOpen ? "bg-sidebar-item-active text-[hsl(var(--foreground))]" : ""
                }`}
                title="历史项目"
                aria-label="历史项目"
                aria-expanded={historyOpen}
              >
                <ListTodo size={18} />
              </button>
            </PopoverAnchor>
            <PopoverContent
              side="right"
              align="start"
              sideOffset={2}
              onMouseEnter={keepHistoryOpen}
              onMouseLeave={scheduleHistoryClose}
              className="max-h-[min(72vh,640px)] w-[328px] gap-0 overflow-hidden p-0"
            >
              <div className="min-h-0 overflow-y-auto p-2">
                {projectsQuery.isPending ? (
                  <FactorySidebarProjectsLoading count={4} />
                ) : projectsQuery.isError ? (
                  <p className="px-3 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
                    历史项目暂时无法读取
                  </p>
                ) : visibleProjects.length === 0 ? (
                  <p className="px-3 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
                    还没有历史项目
                  </p>
                ) : (
                  visibleProjects.map((project) => {
                    const expanded = expandedProjectIds.has(project.id)
                    const sessions = sessionsByProjectId.get(project.id) ?? []
                    return (
                      <div key={project.id} className="mb-1">
                        <div className="flex items-center rounded-lg hover:bg-sidebar-item-hover">
                          <button
                            type="button"
                            onClick={() => {
                              setExpandedProjectIds((current) => {
                                const next = new Set(current)
                                if (next.has(project.id)) next.delete(project.id)
                                else next.add(project.id)
                                return next
                              })
                            }}
                            className="grid h-9 w-8 shrink-0 place-items-center text-[hsl(var(--muted-foreground))]"
                            title={expanded ? "收起历史对话" : "展开历史对话"}
                            aria-label={expanded ? "收起历史对话" : "展开历史对话"}
                          >
                            <ChevronRight
                              size={13}
                              className={expanded ? "rotate-90 transition-transform" : "transition-transform"}
                            />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setHistoryPinnedOpen(false)
                              setHistoryPreviewOpen(false)
                              navigate(factoryProjectPath(project.id))
                            }}
                            className="flex h-9 min-w-0 flex-1 items-center gap-2 pr-2 text-left"
                            title={project.name}
                          >
                            <span className="grid h-6 w-6 shrink-0 place-items-center text-[hsl(var(--muted-foreground))]">
                              {expanded ? <FolderOpen size={16} /> : <Folder size={16} />}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                              {project.name}
                            </span>
                          </button>
                        </div>
                        {expanded ? (
                          <div className="ml-4 border-l border-sidebar-border pl-3">
                            {sessions.length > 0 ? (
                              sessions.map((session) => (
                                <button
                                  key={session.session_id}
                                  type="button"
                                  onClick={() => {
                                    setHistoryPinnedOpen(false)
                                    setHistoryPreviewOpen(false)
                                    onSelectSession(project.id, session.session_id)
                                  }}
                                  className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-[12px] text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
                                  title={getSessionTitle(session)}
                                >
                                  <MessageSquare size={12} className="shrink-0" />
                                  <span className="min-w-0 flex-1 truncate">{getSessionTitle(session)}</span>
                                </button>
                              ))
                            ) : sessionQueries[projects.findIndex((item) => item.id === project.id)]?.isLoading ? (
                              <p className="px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">正在加载对话…</p>
                            ) : (
                              <p className="px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">暂无历史对话</p>
                            )}
                          </div>
                        ) : null}
                      </div>
                    )
                  })
                )}
              </div>
            </PopoverContent>
          </Popover>
        ) : (
        <section
          aria-labelledby="factory-sidebar-projects-heading"
          className="space-y-1"
        >
          {projectsQuery.isPending && visibleProjects.length === 0 ? (
            <FactorySidebarProjectsLoading />
          ) : projectsQuery.isError && visibleProjects.length === 0 ? (
            <p className="px-2 py-3 text-[11px] text-[hsl(var(--muted-foreground))]">
              项目列表暂时无法读取
            </p>
          ) : visibleProjects.map((project) => {
            const expanded = expandedProjectIds.has(project.id)
            const sessions = sessionsByProjectId.get(project.id) ?? []
            const projectIndex = projects.findIndex((item) => item.id === project.id)
            const sessionsLoading = project.id === currentProject?.id
              ? currentSessionsLoading
              : Boolean(sessionQueries[projectIndex]?.isPending)
            const showAllSessions = showAllSessionProjectIds.has(project.id)
            const ownSessions = sessions.filter(isOwnSession)
            const otherSessions = sessions.filter((item) => !isOwnSession(item))
            // 折叠时仍保留当前选中的他人会话（可能是正在只读查看的会话）
            const shownOtherSessions = showAllSessions
              ? otherSessions
              : otherSessions.filter((item) => item.session_id === activeSessionId)
            return (
              <div key={project.id}>
                <div className="hover-row group/project flex items-center rounded-lg hover:bg-sidebar-item-hover hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]">
                  {!collapsed ? (
                    <button
                      type="button"
                      onClick={() => {
                        setExpandedProjectIds((current) => {
                          const next = new Set(current)
                          if (next.has(project.id)) next.delete(project.id)
                          else next.add(project.id)
                          return next
                        })
                      }}
                      className="grid h-8 w-7 shrink-0 place-items-center text-[hsl(var(--muted-foreground))]"
                      title={expanded ? "收起对话" : "展开对话"}
                    >
                      <ChevronRight
                        size={13}
                        className={expanded ? "rotate-90 transition-transform" : "transition-transform"}
                      />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      if (collapsed) {
                        onToggle()
                        return
                      }
                      navigate(factoryProjectPath(project.id))
                    }}
                    className={`flex h-9 min-w-0 flex-1 items-center text-left ${collapsed ? "justify-center" : "gap-2 pr-2"}`}
                    title={project.name}
                  >
                    <span className="grid h-5 w-5 shrink-0 place-items-center text-[hsl(var(--muted-foreground))]">
                      {expanded ? <FolderOpen size={15} /> : <Folder size={15} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{project.name}</span>
                  </button>
                  {!collapsed ? (
                    <div
                      className="hover-row-actions pr-1"
                      data-visible={creatingProjectId === project.id ? "true" : undefined}
                    >
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation()
                          void createConversationForProject(project.id)
                        }}
                        disabled={creatingConversation || creatingProjectId !== null}
                        className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))] disabled:pointer-events-none"
                        title="新建对话"
                        aria-label="新建对话"
                      >
                        {creatingProjectId === project.id ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <MessageSquarePlus size={14} />
                        )}
                      </button>
                      {canDeleteFactoryProject(project.user_id, currentUserId) ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))]"
                              title="项目操作"
                              aria-label={`${project.name} 项目操作`}
                            >
                              <MoreHorizontal size={14} />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="min-w-32">
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => setDeletingProject(project)}
                            >
                              <Trash2 size={14} />
                              删除项目
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {!collapsed && expanded ? (
                  <div className="ml-[22px] border-l border-sidebar-border pl-3">
                    {ownSessions.map((session) => renderSessionRow(project, session))}
                    {otherSessions.length > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          setShowAllSessionProjectIds((current) => {
                            const next = new Set(current)
                            if (next.has(project.id)) next.delete(project.id)
                            else next.add(project.id)
                            return next
                          })
                        }
                        className="flex h-7 w-full items-center gap-1 rounded-md px-2 text-[11px] text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
                      >
                        {showAllSessions ? (
                          <ChevronDown size={12} className="shrink-0" />
                        ) : (
                          <ChevronRight size={12} className="shrink-0" />
                        )}
                        <span className="truncate">
                          {showAllSessions
                            ? "折叠其他人会话"
                            : `展开其他人会话（${otherSessions.length}）`}
                        </span>
                      </button>
                    ) : null}
                    {shownOtherSessions.map((session) => renderSessionRow(project, session))}
                    {sessions.length === 0 && sessionsLoading ? (
                      <FactorySidebarSessionsLoading />
                    ) : null}
                    {sessions.length === 0 && !sessionsLoading ? (
                      <p className="px-2 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">暂无对话</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })}
        </section>
        )}

        {shouldShowFactoryDrafts(collapsed, visibleDrafts.length) ? (
          <section aria-labelledby="factory-sidebar-drafts-heading" className="mb-3">
            <button
              type="button"
              onClick={() => setDraftsExpanded((expanded) => !expanded)}
              className="flex h-8 w-full items-center px-2 text-left text-[11px] font-semibold text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              title={draftsExpanded ? "收起草稿" : "展开草稿"}
              aria-expanded={draftsExpanded}
            >
              <span id="factory-sidebar-drafts-heading">草稿</span>
              <span className="ml-auto tabular-nums">{visibleDrafts.length}</span>
              {draftsExpanded ? (
                <ChevronDown size={13} className="ml-1" />
              ) : (
                <ChevronRight size={13} className="ml-1" />
              )}
            </button>
            {draftsExpanded ? (
              <div className="ml-[14px] max-h-48 overflow-y-auto border-l border-sidebar-border pl-3">
                {visibleDrafts.map((draft) => {
                  const active = draft.session_id === activeSessionId
                  return (
                    <button
                      key={draft.session_id}
                      type="button"
                      onClick={() => onSelectDraft?.(draft.session_id)}
                      className={`flex h-8 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-[12px] ${
                        active
                          ? "bg-sidebar-item-active font-medium text-[hsl(var(--foreground))]"
                          : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
                      }`}
                      title={getSessionTitle(draft)}
                    >
                      <MessageSquare size={12} className="shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{getSessionTitle(draft)}</span>
                    </button>
                  )
                })}
              </div>
            ) : null}
          </section>
        ) : null}

      </div>

      <div className={`shrink-0 p-2 ${collapsed ? "flex justify-center" : ""}`}>
        <SidebarUserFooter variant={collapsed ? "rail" : "expanded"} />
      </div>

      <AlertDialog.Root
        open={deletingProject !== null}
        onOpenChange={(open) => {
          if (!open && !deleteProjectMutation.isPending) setDeletingProject(null)
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="fixed inset-0 z-[70] bg-black/35 backdrop-blur-[1px]" />
          <AlertDialog.Content
            onEscapeKeyDown={(event) => {
              if (deleteProjectMutation.isPending) event.preventDefault()
            }}
            className="fixed left-1/2 top-1/2 z-[71] w-[calc(100%_-_2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-2xl focus:outline-none"
          >
            <AlertDialog.Title className="text-lg font-bold text-[hsl(var(--foreground))]">
              删除项目“{deletingProject?.name}”？
            </AlertDialog.Title>
            <AlertDialog.Description className="mt-3 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
              删除后会移除项目记录、关联对话和看板任务。工作目录中的文件会原样保留。
            </AlertDialog.Description>
            {deletingProject?.workspace_path ? (
              <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 text-xs leading-5 text-emerald-950 dark:border-emerald-900/70 dark:bg-emerald-950/25 dark:text-emerald-100">
                保留工作目录：
                <span className="ml-1 break-all font-mono">{deletingProject.workspace_path}</span>
              </div>
            ) : null}
            <div className="mt-6 flex justify-end gap-2">
              <AlertDialog.Cancel asChild>
                <button
                  type="button"
                  disabled={deleteProjectMutation.isPending}
                  className="inline-flex h-9 items-center rounded-md border border-[hsl(var(--border))] px-4 text-sm font-semibold hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                >
                  取消
                </button>
              </AlertDialog.Cancel>
              <button
                type="button"
                disabled={!deletingProject || deleteProjectMutation.isPending}
                onClick={() => {
                  if (deletingProject) deleteProjectMutation.mutate(deletingProject)
                }}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[hsl(var(--destructive))] px-4 text-sm font-semibold text-[hsl(var(--destructive-foreground))] disabled:opacity-50"
              >
                {deleteProjectMutation.isPending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Trash2 size={14} />
                )}
                {deleteProjectMutation.isPending ? "删除中" : "删除项目"}
              </button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>

      {searchOpen ? (
        // biome-ignore lint/a11y/useKeyWithClickEvents: 遮罩点击关闭，关闭按钮提供键盘操作
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/10 px-4 pt-[12vh]"
          onClick={(event) => {
            if (event.target === event.currentTarget) setSearchOpen(false)
          }}
        >
          <div
            className="flex max-h-[68vh] w-full max-w-[620px] flex-col overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-2xl"
          >
            <div className="flex items-center gap-3 border-b border-[hsl(var(--border))] px-5 py-4">
              <Search size={18} className="text-[hsl(var(--muted-foreground))]" />
              <input
                // biome-ignore lint/a11y/noAutofocus: search dialog should be ready for typing
                autoFocus
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索项目、对话和模板…"
                className="min-w-0 flex-1 bg-transparent text-[15px] outline-none"
              />
              <button type="button" onClick={() => setSearchOpen(false)} className="grid h-7 w-7 place-items-center rounded-lg hover:bg-[hsl(var(--accent))]">
                <X size={16} />
              </button>
            </div>
            <div className="min-h-0 overflow-y-auto p-3">
              {searchResultsLoading ? (
                <FactorySearchResultsLoading />
              ) : null}
              {!searchResultsLoading && searchProjectResults.length === 0 && searchSessionResults.length === 0 && searchTemplateResults.length === 0 ? (
                <p className="py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">没有匹配的项目、对话或模板</p>
              ) : null}
              {searchProjectResults.length > 0 ? (
                <div className="mb-3">
                  <div className="px-3 pb-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">项目</div>
                  {searchProjectResults.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      onClick={() => {
                        setSearchOpen(false)
                        navigate(factoryProjectPath(project.id))
                      }}
                      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-[hsl(var(--accent))]"
                    >
                      <span className="grid h-7 w-7 place-items-center text-[hsl(var(--muted-foreground))]">
                        <Folder size={17} />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{project.name}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {searchSessionResults.length > 0 ? (
                <div>
                  <div className="px-3 pb-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">对话</div>
              {searchSessionResults.map(({ project, session }) => (
                <button
                  key={`${project.id}:${session.session_id}`}
                  type="button"
                  onClick={() => {
                    setSearchOpen(false)
                    onSelectSession(project.id, session.session_id)
                  }}
                  className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-[hsl(var(--accent))]"
                >
                  <span className="grid h-7 w-7 place-items-center text-[hsl(var(--muted-foreground))]">
                    <Folder size={17} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{getSessionTitle(session)}</span>
                    <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">{project.name}</span>
                  </span>
                </button>
              ))}
                </div>
              ) : null}
              {searchTemplateResults.length > 0 ? (
                <div>
                  <div className="px-3 pb-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">模板</div>
                  {searchTemplateResults.map((template) => (
                    <button
                      key={template.slug}
                      type="button"
                      onClick={() => {
                        setSearchOpen(false)
                        navigate(`/projects/templates/${encodeURIComponent(template.slug)}`)
                      }}
                      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-[hsl(var(--accent))]"
                    >
                      <span className="grid h-7 w-7 place-items-center rounded-lg bg-violet-50 text-xs font-bold text-violet-600">
                        {projectInitial(template.title)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{template.title}</span>
                        <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">
                          {template.summary || template.category.label}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </aside>
  )
}

export function FactorySidebarProjectsLoading({ count = 5 }: { count?: number }) {
  return (
    <div
      aria-label="正在加载项目"
      aria-busy="true"
      className="space-y-1 animate-pulse"
    >
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-9 items-center gap-2 px-2">
          <div className="h-3 w-3 shrink-0 rounded bg-sidebar-item-active" />
          <div className="h-5 w-5 shrink-0 rounded bg-sidebar-item-active" />
          <div
            className={`h-3 rounded bg-sidebar-item-active ${
              index % 3 === 0 ? "w-28" : index % 3 === 1 ? "w-36" : "w-24"
            }`}
          />
        </div>
      ))}
    </div>
  )
}

function FactorySidebarSessionsLoading() {
  return (
    <div aria-label="正在加载项目对话" aria-busy="true" className="space-y-1 py-1 animate-pulse">
      {Array.from({ length: 2 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-7 items-center gap-2 px-2">
          <div className="h-3 w-3 shrink-0 rounded bg-sidebar-item-active" />
          <div className={`h-2.5 rounded bg-sidebar-item-active ${index === 0 ? "w-28" : "w-20"}`} />
        </div>
      ))}
    </div>
  )
}

function FactorySearchResultsLoading() {
  return (
    <div aria-label="正在搜索软件工厂内容" aria-busy="true" className="space-y-2 px-3 py-3 animate-pulse">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-10 items-center gap-3">
          <div className="h-7 w-7 shrink-0 rounded-lg bg-[hsl(var(--accent))]" />
          <div className={`h-3 rounded bg-[hsl(var(--accent))] ${index % 2 === 0 ? "w-40" : "w-28"}`} />
        </div>
      ))}
    </div>
  )
}

function SidebarAction({
  collapsed,
  active = false,
  icon,
  label,
  onClick,
}: {
  collapsed: boolean
  active?: boolean
  icon: import("react").ReactNode
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-9 w-full items-center rounded-lg text-[13px] hover:bg-sidebar-item-hover ${
        collapsed ? "justify-center" : "gap-2 px-2.5"
      } ${active ? "bg-sidebar-item-active" : ""}`}
      title={label}
    >
      {icon}
      {!collapsed ? label : null}
    </button>
  )
}
