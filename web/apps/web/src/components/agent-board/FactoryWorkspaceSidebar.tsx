import { apiFetchResponse, appDevTemplatesApi, useSessionStore } from "@/agent"
import { SidebarUserFooter } from "@/components/layout/SidebarUserFooter"
import { useQueries, useQuery } from "@tanstack/react-query"
import {
  ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  PanelLeft,
  Pencil,
  Plus,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"

const API = "/api/agent-board"

interface SidebarProject {
  id: number
  name: string
  description: string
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
}

interface FactoryWorkspaceSidebarProps {
  currentProject: SidebarProject | null
  currentSessions: SidebarSession[]
  drafts?: SidebarSession[]
  activeSessionId: string | null
  collapsed: boolean
  creatingConversation: boolean
  onToggle: () => void
  onCreateConversation: (
    projectId: number,
    workspaceMode?: "shared_workspace" | "git_worktree",
  ) => void | Promise<void>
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

function projectInitial(name: string) {
  return Array.from(name.trim())[0] ?? "项"
}

function sessionIsVisible(session: SidebarSession) {
  return session.session_type !== "agent_board_task"
}

export function FactoryWorkspaceSidebar({
  currentProject,
  currentSessions,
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
  const storeSessions = useSessionStore((state) => state.sessions)
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<number>>(
    () => new Set(currentProject ? [currentProject.id] : []),
  )
  const [draftsExpanded, setDraftsExpanded] = useState(true)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingProjectId, setEditingProjectId] = useState<number | null>(null)
  const [sessionTitleDraft, setSessionTitleDraft] = useState("")
  const [sessionTitleSaving, setSessionTitleSaving] = useState(false)
  const [creatingProjectId, setCreatingProjectId] = useState<number | null>(null)
  const [workspaceChoiceProject, setWorkspaceChoiceProject] = useState<SidebarProject | null>(null)
  const [workspaceCreatingMode, setWorkspaceCreatingMode] = useState<
    "shared_workspace" | "git_worktree" | null
  >(null)
  const [workspaceCreateError, setWorkspaceCreateError] = useState("")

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

  const getSessionTitle = (session: SidebarSession) => {
    const intent = storeSessions.find((item) => item.id === session.session_id)?.intent?.trim()
    return intent || session.label || "新对话"
  }

  const visibleProjects = favoritesOnly
    ? projects.filter((project) => project.is_favorite)
    : projects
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

  const createConversationWithMode = async (
    projectId: number,
    workspaceMode: "shared_workspace" | "git_worktree",
  ) => {
    if (creatingProjectId !== null || creatingConversation) return
    setCreatingProjectId(projectId)
    setWorkspaceCreatingMode(workspaceMode)
    setWorkspaceCreateError("")
    try {
      await onCreateConversation(projectId, workspaceMode)
      setWorkspaceChoiceProject(null)
    } catch (error) {
      setWorkspaceCreateError(error instanceof Error ? error.message : "创建对话失败，请重试")
    } finally {
      setCreatingProjectId(null)
      setWorkspaceCreatingMode(null)
    }
  }

  const createConversationForProject = async (projectId: number) => {
    if (creatingProjectId !== null || creatingConversation) return
    setCreatingProjectId(projectId)
    try {
      const response = await apiFetchResponse(`${API}/projects/${projectId}/git/status`)
      if (!response.ok) throw new Error("项目状态读取失败")
      const status = (await response.json()) as {
        is_git?: boolean
        supports_worktree?: boolean
      }
      if (!status.is_git || status.supports_worktree === false) {
        await onCreateConversation(projectId, "shared_workspace")
        return
      }
      const project = projects.find((item) => item.id === projectId) ?? currentProject
      if (project) {
        setWorkspaceCreateError("")
        setWorkspaceChoiceProject(project)
      }
    } catch (error) {
      // 读取项目状态或建对话失败时必须让用户看到，否则点击后没有任何反馈。
      toast.error(error instanceof Error ? error.message : "新建对话失败，请重试")
    } finally {
      setCreatingProjectId(null)
    }
  }

  const openLatestConversation = async (projectId: number) => {
    try {
      const cachedSessions = sessionsByProjectId.get(projectId) ?? []
      const sessions = cachedSessions.length > 0
        ? cachedSessions
        : (await fetchProjectSessions(projectId))
          .filter(sessionIsVisible)
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      const latestSession = sessions[0]
      if (latestSession) onSelectSession(projectId, latestSession.session_id)
      else navigate(`/p/${projectId}/chat`)
    } catch {
      navigate(`/p/${projectId}/chat`)
    }
  }

  return (
    <aside
      className={`relative flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar-bg text-sidebar-foreground transition-[width] duration-200 ${
        collapsed ? "w-[68px]" : "w-[300px]"
      }`}
    >
      <div
        className={`flex shrink-0 items-center ${
          collapsed ? "h-[102px] flex-col gap-3 pt-3" : "h-14 px-3"
        }`}
      >
        <button
          type="button"
          onClick={() => navigate("/projects")}
          className="flex min-w-0 items-center gap-2 rounded-lg"
          title="软件工厂首页"
        >
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-[#4385ff] to-[#1d5de0] text-white">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <polygon points="13,2 4,14 11,14 9,22 20,9 12,9" fill="currentColor" />
            </svg>
          </span>
          {!collapsed ? <span className="truncate text-[15px] font-bold">软件工厂</span> : null}
        </button>
        {!collapsed ? <div className="ml-auto" /> : null}
        {!collapsed ? (
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title="搜索"
          >
            <Search size={16} />
          </button>
        ) : null}
        <button
          type="button"
          onClick={onToggle}
          className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
          title={collapsed ? "展开侧边栏" : "折叠侧边栏"}
        >
          <PanelLeft size={16} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
        {collapsed && currentProject ? (
          <button
            type="button"
            onClick={() => void createConversationForProject(currentProject.id)}
            disabled={creatingConversation || creatingProjectId !== null}
            className="flex h-10 w-full items-center justify-center rounded-lg hover:bg-sidebar-item-hover disabled:opacity-60"
            title="新建对话"
          >
            {creatingProjectId === currentProject.id ? (
              <Loader2 size={17} className="animate-spin" />
            ) : (
              <MessageSquarePlus size={17} />
            )}
          </button>
        ) : null}

        <nav className="mt-1 space-y-0.5">
          <SidebarAction
            collapsed={collapsed}
            icon={<FolderOpen size={17} />}
            label="项目"
            onClick={() => {
              setFavoritesOnly(false)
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
            active={favoritesOnly}
            icon={<Star size={17} />}
            label="收藏"
            onClick={() => setFavoritesOnly((current) => !current)}
          />
        </nav>

        <div className="my-3 border-t border-sidebar-border" />

        {!collapsed ? (
          <div className="mb-1 flex h-8 items-center justify-between px-2 text-[11px] font-semibold text-[hsl(var(--muted-foreground))]">
            <span>{favoritesOnly ? "收藏项目" : "项目"}</span>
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

        {!collapsed && visibleDrafts.length > 0 ? (
          <div className="mb-3">
            <button
              type="button"
              onClick={() => setDraftsExpanded((expanded) => !expanded)}
              className="flex h-8 w-full items-center gap-1 px-2 text-left text-[11px] font-semibold text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              title={draftsExpanded ? "收起草稿" : "展开草稿"}
            >
              {draftsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>草稿</span>
              <span className="ml-auto tabular-nums">{visibleDrafts.length}</span>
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
          </div>
        ) : null}

        <div className="space-y-1">
          {visibleProjects.map((project, projectIndex) => {
            const expanded = expandedProjectIds.has(project.id)
            const sessions = sessionsByProjectId.get(project.id) ?? []
            return (
              <div key={project.id}>
                <div className="group/project flex items-center rounded-lg hover:bg-sidebar-item-hover">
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
                      {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      if (collapsed) {
                        onToggle()
                        return
                      }
                      void openLatestConversation(project.id)
                    }}
                    className={`flex h-9 min-w-0 flex-1 items-center text-left ${collapsed ? "justify-center" : "gap-2 pr-2"}`}
                    title={project.name}
                  >
                    <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-md text-[10px] font-bold text-white ${projectIndex % 2 === 0 ? "bg-[#2f6df6]" : "bg-emerald-500"}`}>
                      {projectInitial(project.name)}
                    </span>
                    {!collapsed ? <span className="min-w-0 flex-1 truncate text-[12px] font-semibold">{project.name}</span> : null}
                  </button>
                  {!collapsed ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        void createConversationForProject(project.id)
                      }}
                      disabled={creatingConversation || creatingProjectId !== null}
                      className={`mr-1 grid h-7 w-7 shrink-0 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-opacity hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))] focus-visible:opacity-100 disabled:pointer-events-none ${
                        creatingProjectId === project.id
                          ? "opacity-100"
                          : "opacity-0 group-hover/project:opacity-100"
                      }`}
                      title="新建对话"
                      aria-label="新建对话"
                    >
                      {creatingProjectId === project.id ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <MessageSquarePlus size={14} />
                      )}
                    </button>
                  ) : null}
                </div>

                {!collapsed && expanded ? (
                  <div className="ml-[22px] border-l border-sidebar-border pl-3">
                    {sessions.length > 0 ? sessions.map((session) => {
                      const active = project.id === currentProject?.id && session.session_id === activeSessionId
                      return (
                        <div
                          key={session.session_id}
                          className="group/session flex items-center rounded-md"
                        >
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
                            </button>
                          )}
                          <div className="mr-1 flex items-center opacity-0 transition-opacity group-hover/session:opacity-100 focus-within:opacity-100">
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
                              onClick={() => {
                                const confirmed = window.confirm(
                                  `删除对话「${getSessionTitle(session)}」后不能恢复，项目文件不受影响。确认删除吗？`,
                                )
                                if (!confirmed) return
                                onRemoveSession(project.id, session.session_id)
                              }}
                              className="grid h-6 w-6 place-items-center rounded hover:bg-red-50 hover:text-red-600"
                              title="删除对话"
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        </div>
                      )
                    }) : (
                      <p className="px-2 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">暂无对话</p>
                    )}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      </div>

      <div className={`shrink-0 border-t border-sidebar-border p-2 ${collapsed ? "flex justify-center" : ""}`}>
        <SidebarUserFooter variant={collapsed ? "rail" : "expanded"} />
      </div>

      {workspaceChoiceProject ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/45 p-4">
          <div className="w-full max-w-lg rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 shadow-2xl">
            <div className="mb-1 text-base font-bold">这次对话怎样修改项目文件？</div>
            <p className="mb-4 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
              如果你熟悉 Git，可以让这次对话在独立分支中工作；如果不熟悉 Git，建议直接修改当前项目文件夹。
            </p>
            <div className="space-y-3">
              <button
                type="button"
                disabled={workspaceCreatingMode !== null}
                className="w-full rounded-xl border border-blue-500/35 bg-blue-500/5 p-4 text-left hover:bg-blue-500/10 disabled:cursor-wait disabled:opacity-70"
                onClick={() => {
                  void createConversationWithMode(workspaceChoiceProject.id, "git_worktree")
                }}
              >
                <span className="flex items-center gap-2 font-bold">
                  {workspaceCreatingMode === "git_worktree" ? (
                    <Loader2 size={15} className="animate-spin" />
                  ) : null}
                  使用 Git 独立分支
                  <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
                    适合熟悉 Git 的用户
                  </span>
                </span>
                <span className="mt-2 block text-sm leading-6 text-[hsl(var(--muted-foreground))]">
                  为这次对话创建独立分支，不直接改动当前项目。工作完成后，在项目仓库中发起合并申请（PR），由你或有权限的团队成员检查并合并到主分支。
                </span>
                <span className="mt-2 block text-xs font-medium text-blue-700">
                  {workspaceCreatingMode === "git_worktree"
                    ? "正在创建独立分支和工作区，通常需要 10–15 秒，请不要关闭页面…"
                    : "创建通常需要 10–15 秒"}
                </span>
              </button>
              <button
                type="button"
                disabled={workspaceCreatingMode !== null}
                className="w-full rounded-xl border border-[hsl(var(--border))] p-4 text-left hover:bg-[hsl(var(--muted))] disabled:cursor-wait disabled:opacity-70"
                onClick={() => {
                  void createConversationWithMode(workspaceChoiceProject.id, "shared_workspace")
                }}
              >
                <span className="flex items-center gap-2 font-bold">
                  {workspaceCreatingMode === "shared_workspace" ? (
                    <Loader2 size={15} className="animate-spin" />
                  ) : null}
                  直接修改当前项目文件夹
                  <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                    不熟悉 Git 时推荐
                  </span>
                </span>
                <span className="mt-2 block text-sm leading-6 text-[hsl(var(--muted-foreground))]">
                  所有对话始终修改同一个文件夹，不需要创建分支或合并 PR。适合个人连续开发，但多个对话同时修改时可能互相影响。
                </span>
                {workspaceCreatingMode === "shared_workspace" ? (
                  <span className="mt-2 block text-xs font-medium text-emerald-700">
                    正在创建对话，请稍候…
                  </span>
                ) : null}
              </button>
            </div>
            {workspaceCreateError ? (
              <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
                {workspaceCreateError}
              </p>
            ) : null}
            <button
              type="button"
              disabled={workspaceCreatingMode !== null}
              className="mt-4 w-full rounded-lg px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] disabled:cursor-wait disabled:opacity-50"
              onClick={() => setWorkspaceChoiceProject(null)}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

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
              {searchProjectResults.length === 0 && searchSessionResults.length === 0 && searchTemplateResults.length === 0 ? (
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
                        void openLatestConversation(project.id)
                      }}
                      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-[hsl(var(--accent))]"
                    >
                      <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#eaf1ff] text-xs font-bold text-[#2f6df6]">
                        {projectInitial(project.name)}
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
                  <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#eaf1ff] text-xs font-bold text-[#2f6df6]">
                    {projectInitial(project.name)}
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
