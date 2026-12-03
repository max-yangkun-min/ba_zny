import {
  appDevTemplatesApi,
  deleteSessionEverywhere,
  findCachedSession,
  getSocket,
  useAuthStore,
  useSessionStore,
} from "@/agent"
import { IconButton } from "@/components/common/IconButton"
import { RecoverableImage } from "@/components/layout/RecoverableImage"
import { useConfiguredScene } from "@/components/layout/SceneAppearanceContext"
import { SidebarUserFooter } from "@/components/layout/SidebarUserFooter"
import { VersionBadge } from "@/components/layout/VersionBadge"
import { useMediaQuery } from "@/hooks/use-media-query"
import { SOFTWARE_FACTORY_SCENE } from "@/lib/app-scene"
import {
  fetchOnlineServicesSummary,
  ONLINE_SERVICES_QUERY_KEY,
  openBladeOsServiceManager,
  useBladeOsServiceManagerUrl,
} from "@/lib/blade-os-services"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import { fetchFactoryProjects } from "@/lib/factory-projects"
import { queryKeys } from "@/lib/query-keys"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  FileText,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  House,
  Search,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useReducer, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import {
  fetchFactoryDrafts,
  fetchProjectSessions,
} from "../api/projects"
import { SidebarAction } from "./SidebarAction"
import type { ProjectAction } from "@/components/studio/app-dev/ProjectActionsMenu"
import { DeleteDraftDialog } from "./SidebarDeleteDialogs"
import { SidebarDrafts } from "./SidebarDrafts"
import { SidebarHistoryPopover } from "./SidebarHistoryPopover"
import { SidebarProjectList } from "./SidebarProjectList"
import { SidebarResizeHandle } from "./SidebarResizeHandle"
import { SidebarSearchDialog } from "./SidebarSearchDialog"
import type { SessionRowContext } from "./SidebarSessionRow"
import {
  buildFactorySessionTree,
  type FactorySessionTree,
  factorySessionAncestors,
  type SidebarProject,
  type SidebarSession,
  sessionIsVisible,
  shouldShowFactoryDrafts,
} from "./session-tree"
import { FACTORY_SIDEBAR_COLLAPSED_WIDTH, useSidebarResize } from "./use-sidebar-resize"

export interface FactoryWorkspaceSidebarProps {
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
  isHoverPeekOverlay?: boolean
  peekOverlayVisible?: boolean
}

export interface FactoryWorkspaceSidebarBrowseState {
  pinnedExpanded: boolean
  projectsExpanded: boolean
  onTogglePinned: () => void
  onToggleProjects: () => void
  mainListExpandOverride: Map<number, boolean>
  setMainListExpandOverride: (
    updater: Map<number, boolean> | ((current: Map<number, boolean>) => Map<number, boolean>),
  ) => void
  expandedSessionIds: Set<string>
  setExpandedSessionIds: (updater: Set<string> | ((current: Set<string>) => Set<string>)) => void
  showAllSessionProjectIds: Set<number>
  setShowAllSessionProjectIds: (
    updater: Set<number> | ((current: Set<number>) => Set<number>),
  ) => void
  draftsExpanded: boolean
  setDraftsExpanded: (updater: boolean | ((current: boolean) => boolean)) => void
}

export type FactoryWorkspaceSidebarImplProps = FactoryWorkspaceSidebarProps &
  FactoryWorkspaceSidebarBrowseState & {
    onProjectAction: (action: ProjectAction, project: SidebarProject) => void
  }

function toggleInSet<T>(current: Set<T>, value: T) {
  const next = new Set(current)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

export function FactoryWorkspaceSidebarImpl({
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
  isHoverPeekOverlay = false,
  peekOverlayVisible = false,
  pinnedExpanded,
  projectsExpanded,
  onTogglePinned,
  onToggleProjects,
  onProjectAction,
  mainListExpandOverride,
  setMainListExpandOverride,
  expandedSessionIds,
  setExpandedSessionIds,
  showAllSessionProjectIds,
  setShowAllSessionProjectIds,
  draftsExpanded,
  setDraftsExpanded,
}: FactoryWorkspaceSidebarImplProps) {
  const [location, navigate] = useLocation()
  const showHomeLink =
    location === "/projects/list" ||
    location === "/projects/templates" ||
    location.startsWith("/projects/templates/") ||
    location.startsWith("/p/")
  const softwareFactoryScene = useConfiguredScene(SOFTWARE_FACTORY_SCENE)
  const queryClient = useQueryClient()
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const [, bumpTitleRevision] = useReducer((revision: number) => revision + 1, 0)
  useEffect(
    () =>
      getSocket().onSessionUpdated((data) => {
        if (typeof data.intent === "string") bumpTitleRevision()
      }),
    [],
  )
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const currentUserId = useAuthStore((state) => state.user?.id)
  const openSessionRow = useCallback(
    (projectId: number, session: SidebarSession) => {
      if (isEliteDesignSession(session)) {
        navigate(eliteDesignStudioPath(session.session_id, projectId))
        return
      }
      onSelectSession(projectId, session.session_id)
    },
    [navigate, onSelectSession],
  )
  const [historyOpen, setHistoryOpen] = useState(false)
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Set<number>>(() => new Set())
  // 记「用户手动切换过的项目」，默认展开态不查这份 Set，直接算
  // project.id === currentProject?.id——不依赖任何异步到达的集合，天然绕开了
  // 「项目列表异步到达、初始集合里没有新项目」这类同步坑，同时又能做到
  // "默认只展开当前项目"（design.html 侧边栏双态设计要的效果）。
  const isMainListProjectExpanded = (projectId: number) =>
    mainListExpandOverride.get(projectId) ?? projectId === currentProject?.id
  const resize = useSidebarResize(collapsed, onToggle)
  const [searchOpen, setSearchOpen] = useState(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingProjectId, setEditingProjectId] = useState<number | null>(null)
  const [sessionTitleDraft, setSessionTitleDraft] = useState("")
  const [sessionTitleSaving, setSessionTitleSaving] = useState(false)
  const [creatingProjectId, setCreatingProjectId] = useState<number | null>(null)
  const [deletingDraft, setDeletingDraft] = useState<SidebarSession | null>(null)

  const projectsQuery = useQuery({
    queryKey: queryKeys.agentBoard.projects,
    queryFn: fetchFactoryProjects,
  })
  // 跟项目列表页头部那份统计同一个 queryKey，react-query 去重，不会多发请求；
  // 放在这里是为了不管当前停在哪个页面（对话中、看板里……）都能在侧边栏看到，
  // 不用先跳回项目列表页才看得到几个服务在线。
  const onlineSummaryQuery = useQuery({
    queryKey: ONLINE_SERVICES_QUERY_KEY,
    queryFn: fetchOnlineServicesSummary,
    refetchInterval: 30_000,
  })
  const onlineSummary = onlineSummaryQuery.data
  const serviceManagerUrl = useBladeOsServiceManagerUrl()
  const draftsQuery = useQuery({
    queryKey: queryKeys.agentBoard.drafts,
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
    queryKey: queryKeys.appDev.templates,
    queryFn: () => appDevTemplatesApi.list({ limit: 100 }),
    enabled: searchOpen,
    staleTime: 5 * 60 * 1000,
  })
  const projects = useMemo(() => {
    const items: SidebarProject[] = projectsQuery.data ?? []
    const withCurrent = currentProject && !items.some((project) => project.id === currentProject.id)
      ? [currentProject, ...items]
      : items
    return [...withCurrent].sort(
      (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
    )
  }, [currentProject, projectsQuery.data])

  const sessionQueries = useQueries({
    queries: projects.map((project) => ({
      queryKey: queryKeys.agentBoard.projectSessions(project.id),
      queryFn: () => fetchProjectSessions(project.id),
      staleTime: 30_000,
      enabled:
        searchOpen ||
        historyOpen ||
        (!collapsed &&
          project.id !== currentProject?.id &&
          isMainListProjectExpanded(project.id)),
    })),
  })
  const sessionsByProjectId = useMemo(() => {
    const result = new Map<number, SidebarSession[]>()
    projects.forEach((project, index) => {
      const sessions: SidebarSession[] = project.id === currentProject?.id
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
  const sessionQueryOf = (projectId: number) =>
    sessionQueries[projects.findIndex((item) => item.id === projectId)]

  const sessionTreeByProjectId = useMemo(() => {
    const result = new Map<number, FactorySessionTree>()
    for (const [projectId, sessions] of sessionsByProjectId) {
      result.set(projectId, buildFactorySessionTree(sessions))
    }
    return result
  }, [sessionsByProjectId])

  useEffect(() => {
    if (!activeSessionId) return
    let ancestors: string[] = []
    for (const tree of sessionTreeByProjectId.values()) {
      ancestors = factorySessionAncestors(tree, activeSessionId)
      if (ancestors.length > 0) break
    }
    if (ancestors.length === 0) return
    setExpandedSessionIds((current) => {
      if (ancestors.every((id) => current.has(id))) return current
      const next = new Set(current)
      for (const id of ancestors) next.add(id)
      return next
    })
  }, [activeSessionId, sessionTreeByProjectId, setExpandedSessionIds])

  const getSessionTitle = (session: SidebarSession) => {
    const intent = findCachedSession(session.session_id)?.intent?.trim()
    return intent || session.label || "未命名"
  }

  const visibleProjects = [...projects].sort((a, b) => (a.is_favorite === b.is_favorite ? 0 : a.is_favorite ? -1 : 1))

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
      toast.error(error instanceof Error ? error.message : "新建对话失败，请重试")
    } finally {
      setCreatingProjectId(null)
    }
  }

  const deleteDraftMutation = useMutation({
    mutationFn: (draft: SidebarSession) =>
      deleteSessionEverywhere(draft.session_id, { deleteWorkspace: true }),
    onSuccess: (_result, draft) => {
      setDeletingDraft(null)
      void queryClient.invalidateQueries({ queryKey: queryKeys.agentBoard.drafts })
      if (draft.session_id === activeSessionId) {
        clearActiveSession()
        navigate("/projects")
      }
      toast.success("草稿已删除")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "删除草稿失败，请重试")
    },
  })

  const rowCtx: SessionRowContext = {
    currentProjectId: currentProject?.id,
    activeSessionId,
    currentUserId,
    sessionTreeByProjectId,
    expandedSessionIds,
    toggleSessionExpanded: (sessionId) =>
      setExpandedSessionIds((current) => toggleInSet(current, sessionId)),
    editingSessionId,
    sessionTitleDraft,
    sessionTitleSaving,
    setSessionTitleDraft,
    cancelRename: () => setEditingSessionId(null),
    saveSessionTitle,
    beginRenameSession,
    openSessionRow,
    onRemoveSession,
    getSessionTitle,
  }

  return (
    <aside
      className={`group/rail relative flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar-bg text-sidebar-foreground ${
        resize.sidebarResizing ? "select-none transition-none" : "motion-panel"
      }`}
      style={{
        width: isMobile ? "100%" : collapsed ? FACTORY_SIDEBAR_COLLAPSED_WIDTH : resize.sidebarWidth,
      }}
    >
      {!isMobile && !isHoverPeekOverlay ? (
        <SidebarResizeHandle
          collapsed={collapsed}
          onToggle={onToggle}
          peekOverlayVisible={peekOverlayVisible}
          resize={resize}
        />
      ) : null}
      <div
        className={`flex shrink-0 items-center ${
          collapsed ? "h-12 justify-center" : "h-14 px-3"
        }`}
      >
        <button
          type="button"
          onClick={() => (collapsed ? onToggle() : navigate("/projects"))}
          className={`group/brand flex min-w-0 items-center gap-2 rounded-[8px] ${
            collapsed ? "relative grid h-8 w-8 shrink-0 place-items-center transition-colors hover:bg-sidebar-item-hover" : ""
          }`}
          title={collapsed ? "展开侧边栏" : `${softwareFactoryScene.title}首页`}
          aria-label={collapsed ? "展开侧边栏" : `${softwareFactoryScene.title}首页`}
        >
          <RecoverableImage
            src={softwareFactoryScene.icon}
            fallbackSrc={SOFTWARE_FACTORY_SCENE.icon}
            alt=""
            className={`block h-8 w-8 shrink-0 object-contain grayscale ${
              collapsed
                ? "transition-opacity group-hover/rail:opacity-0 group-focus-visible/brand:opacity-0"
                : ""
            }`}
          />
          {collapsed ? (
            <PanelLeft
              size={16}
              aria-hidden="true"
              className="absolute text-foreground opacity-0 transition-opacity group-hover/rail:opacity-100 group-focus-visible/brand:opacity-100"
            />
          ) : (
            <span className="flex min-w-0 flex-col items-start">
              <span className="max-w-full truncate text-[15px] font-semibold leading-tight">
                {softwareFactoryScene.title}
              </span>
              <VersionBadge className="mt-0.5" />
            </span>
          )}
        </button>
        {!collapsed ? <div className="ml-auto" /> : null}
        {!collapsed ? (
          <IconButton icon={Search} label="搜索" onClick={() => setSearchOpen(true)} />
        ) : null}
        {!collapsed ? (
          <button
            type="button"
            onClick={onToggle}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-foreground/92 transition-colors hover:bg-sidebar-item-hover hover:text-foreground"
            title={isHoverPeekOverlay ? "固定展开侧边栏" : "折叠侧边栏"}
          >
            <PanelLeft size={16} />
          </button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
        <nav className="mt-1 space-y-0.5">
          {collapsed ? (
            <>
              <SidebarAction collapsed icon={<Search size={16} />} label="搜索" onClick={() => setSearchOpen(true)} />
              {currentProject ? (
                <button
                  type="button"
                  onClick={() => void createConversationForProject(currentProject.id)}
                  disabled={creatingConversation || creatingProjectId !== null}
                  className="flex h-9 w-full items-center justify-center rounded-[8px] hover:bg-sidebar-item-hover disabled:opacity-60"
                  title="新建对话"
                >
                  {creatingProjectId === currentProject.id ? (
                    <Loader2 size={18} className="animate-spin" />
                  ) : (
                    <MessageSquarePlus size={18} />
                  )}
                </button>
              ) : null}
            </>
          ) : null}
          {showHomeLink && (
            <SidebarAction
              collapsed={collapsed}
              icon={<House size={18} />}
              label="首页"
              onClick={() => navigate("/projects")}
            />
          )}
          <SidebarAction
            collapsed={collapsed}
            icon={<FolderOpen size={18} />}
            label="项目"
            onClick={() => navigate("/projects/list")}
            trailing={
              !collapsed &&
              serviceManagerUrl &&
              onlineSummary?.configured &&
              onlineSummary.online > 0 ? (
                <button
                  type="button"
                  onClick={() => openBladeOsServiceManager(serviceManagerUrl)}
                  title="在新标签页打开「服务与应用管理」"
                  className="ml-auto shrink-0 rounded-full bg-[hsl(var(--swf-success-soft))] px-2 py-0.5 text-[10px] font-medium leading-snug text-[hsl(var(--swf-success))] ring-1 ring-[hsl(var(--swf-success)/0.3)] transition-colors hover:ring-[hsl(var(--swf-success)/0.6)]"
                >
                  {onlineSummary.online} 个在线
                </button>
              ) : null
            }
          />
          <SidebarAction
            collapsed={collapsed}
            icon={<FileText size={18} />}
            label="模板"
            onClick={() => navigate("/projects/templates")}
          />
        </nav>

        <div className="my-3 border-t border-sidebar-border" />

        {collapsed ? (
          <SidebarHistoryPopover
            open={historyOpen}
            onOpenChange={setHistoryOpen}
            projectsPending={projectsQuery.isPending}
            projectsError={projectsQuery.isError}
            visibleProjects={visibleProjects}
            sessionTreeByProjectId={sessionTreeByProjectId}
            sessionsByProjectId={sessionsByProjectId}
            isSessionsLoading={(projectId) => Boolean(sessionQueryOf(projectId)?.isLoading)}
            collapsedProjectIds={collapsedProjectIds}
            onCollapsedProjectIdsChange={setCollapsedProjectIds}
            currentUserId={currentUserId}
            getSessionTitle={getSessionTitle}
            openSessionRow={openSessionRow}
          />
        ) : (
          <SidebarProjectList
            pinnedExpanded={pinnedExpanded}
            projectsExpanded={projectsExpanded}
            onTogglePinned={onTogglePinned}
            onToggleProjects={onToggleProjects}
            onCreateProject={() => navigate("/projects")}
            projectsPending={projectsQuery.isPending}
            projectsError={projectsQuery.isError}
            visibleProjects={visibleProjects}
            isExpanded={isMainListProjectExpanded}
            sessionsByProjectId={sessionsByProjectId}
            isSessionsLoading={(projectId) =>
              projectId === currentProject?.id
                ? currentSessionsLoading
                : Boolean(sessionQueryOf(projectId)?.isPending)
            }
            showAllSessionProjectIds={showAllSessionProjectIds}
            creatingProjectId={creatingProjectId}
            creatingConversation={creatingConversation}
            rowCtx={rowCtx}
            onToggleExpanded={(projectId) =>
              setMainListExpandOverride((current) => {
                const next = new Map(current)
                next.set(projectId, !isMainListProjectExpanded(projectId))
                return next
              })
            }
            onToggleShowAllSessions={(projectId) =>
              setShowAllSessionProjectIds((current) => toggleInSet(current, projectId))
            }
            onCreateConversation={(projectId) => void createConversationForProject(projectId)}
            onProjectAction={onProjectAction}
          />
        )}

        {shouldShowFactoryDrafts(collapsed, visibleDrafts.length) ? (
          <SidebarDrafts
            drafts={visibleDrafts}
            expanded={draftsExpanded}
            activeSessionId={activeSessionId}
            getSessionTitle={getSessionTitle}
            onToggleExpanded={() => setDraftsExpanded((expanded) => !expanded)}
            onSelectDraft={onSelectDraft}
            onDeleteDraft={setDeletingDraft}
          />
        ) : null}

      </div>

      <div className={`shrink-0 p-2 ${collapsed ? "flex justify-center" : ""}`}>
        <SidebarUserFooter variant={collapsed ? "rail" : "expanded"} />
      </div>

      <DeleteDraftDialog
        open={deletingDraft !== null}
        draftTitle={deletingDraft ? getSessionTitle(deletingDraft) : ""}
        pending={deleteDraftMutation.isPending}
        onClose={() => setDeletingDraft(null)}
        onConfirm={() => {
          if (deletingDraft) deleteDraftMutation.mutate(deletingDraft)
        }}
      />

      <SidebarSearchDialog
        open={searchOpen}
        onOpenChange={setSearchOpen}
        projects={projects}
        sessionsByProjectId={sessionsByProjectId}
        templates={templatesQuery.data?.items ?? []}
        sourcesLoading={
          projectsQuery.isPending ||
          templatesQuery.isPending ||
          sessionQueries.some((query) => query.isPending && query.fetchStatus === "fetching")
        }
        currentUserId={currentUserId}
        getSessionTitle={getSessionTitle}
        onOpenProject={(projectId) => navigate(factoryProjectPath(projectId))}
        onOpenSession={openSessionRow}
        onOpenTemplate={(templateId) =>
          navigate(`/projects/templates/${appDevTemplatesApi.encodePathSegments(templateId)}`)
        }
      />
    </aside>
  )
}
