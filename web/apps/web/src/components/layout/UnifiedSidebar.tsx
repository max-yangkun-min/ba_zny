import { cn, isMacPlatform } from "@/lib/utils"
import {
  type SessionInfo,
  sessionsApi,
  chatProjectsApi,
  chatProjectSidebarSessionsQueryKey,
  useAuthStore,
  useSessionStore,
} from "@/agent"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  Clock,
  Import,
  ListTodo,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  Pin,
  Search,
  ShieldCheck,
  Folder,
  Plus,
} from "lucide-react"
import { useNavTabs } from "@/lib/nav-tabs"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import { SidebarBrandMark } from "../layout/SidebarBrandMark"
import {
  filterSessionsBySelectedSolution,
  groupSessionsByTime,
} from "../session/session-list-utils"
import { SessionSearchDialog } from "../session/SessionSearchDialog"
import { useSessionImport } from "../session/useSessionImport"
import { HomeSessionItem } from "../home/HomeSessionItem"
import { SidebarUserFooter } from "./SidebarUserFooter"
import { BrandLogos } from "./BrandLogos"
import type { SidebarMode } from "./UnifiedShell"
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover"
import { promptCreateChatProject } from "../chat-projects/create-chat-project"
import {
  readExpandedProjectIds,
  SESSION_DRAG_TYPE,
  writeExpandedProjectIds,
  getBrowserLocalStorage,
} from "./sidebar-project-drag"

const SESSION_PAGE_SIZE = 20
const SIDEBAR_PRIMARY_TEXT_CLASS = "text-[14px]"
const SIDEBAR_SECONDARY_TEXT_CLASS = "text-[12px]"
/** 导航项：原型为 14px / 图标 18px / padding 9px / radius 9px。 */
const SIDEBAR_NAV_ITEM_CLASS =
  "flex items-center gap-[11px] rounded-[9px] px-[9px] py-[9px] text-[14px] transition-colors"
interface ProjectSidebarItemProps {
  project: { id: string; name: string; session_count: number }
  expanded: boolean
  onToggle: () => void
  onDropSession: (sessionId: string) => Promise<void>
  active: boolean
  renderSession: (session: SessionInfo) => ReactNode
}

function ProjectSidebarItem({ project, expanded, onToggle, onDropSession, active, renderSession }: ProjectSidebarItemProps) {
  const [draggingOver, setDraggingOver] = useState(false)
  const [loading, setLoading] = useState(false)
  const sessionsQuery = useInfiniteQuery({
    queryKey: chatProjectSidebarSessionsQueryKey(project.id),
    queryFn: ({ pageParam }) => sessionsApi.listSessionsPaginated({ limit: 20, offset: pageParam, chat_project_id: project.id }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((total, page) => total + page.items.length, 0)
      return loaded < lastPage.total ? loaded : undefined
    },
    enabled: expanded,
  })
  const sessions = sessionsQuery.data?.pages.flatMap((page) => page.items) ?? []
  return (
    <div>
      <div
        className={cn(
          "hover-row flex min-w-0 items-center rounded-[9px] text-[13px] transition-colors",
          active ? "bg-sidebar-item-active" : "hover:bg-sidebar-item-hover",
          draggingOver && "bg-sidebar-item-active ring-1 ring-[hsl(var(--ring))]",
          "[--hover-row-surface:hsl(var(--sidebar-item-hover))]",
        )}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) {
            event.preventDefault()
            event.dataTransfer.dropEffect = "move"
            setDraggingOver(true)
          }
        }}
        onDragLeave={() => setDraggingOver(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDraggingOver(false)
          const sessionId = event.dataTransfer.getData(SESSION_DRAG_TYPE) || event.dataTransfer.getData("text/plain")
          if (!sessionId || loading) return
          setLoading(true)
          void onDropSession(sessionId)
            .catch((error) => window.alert(`移动失败：${error instanceof Error ? error.message : "请稍后再试"}`))
            .finally(() => setLoading(false))
        }}
      >
        <button type="button" onClick={onToggle} aria-label={expanded ? `收起项目 ${project.name}` : `展开项目 ${project.name}`} aria-expanded={expanded} className="grid h-8 w-7 shrink-0 place-items-center rounded-md hover:bg-sidebar-item-active">
          <ChevronRight size={13} className={cn("transition-transform", expanded && "rotate-90")} />
        </button>
        <Link href={`/chat/projects/${project.id}`} className="flex min-w-0 flex-1 items-center gap-2 px-1 py-2">
          <Folder size={15} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{project.name}</span>
          <span className="shrink-0 text-[11px] text-[hsl(var(--muted-foreground))]">{project.session_count}</span>
        </Link>
      </div>
      {expanded ? <div className="ml-5 mt-0.5 space-y-0.5 border-l border-sidebar-border pl-1">
        {sessionsQuery.isPending ? <div className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">加载中…</div> : null}
        {sessionsQuery.isError ? <div className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">加载失败</div> : null}
        {sessions.map(renderSession)}
        {sessionsQuery.hasNextPage ? <button type="button" className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]" onClick={() => void sessionsQuery.fetchNextPage()}>加载更多</button> : null}
        {!sessionsQuery.isPending && !sessionsQuery.isError && sessions.length === 0 ? <div className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">暂无会话</div> : null}
      </div> : null}
    </div>
  )
}

interface UnifiedSidebarProps {
  variant: "home" | "inner"
  mode?: SidebarMode
  onToggleMode?: () => void
  /** rail 悬浮展开的覆盖层会额外挂一份 mode="expanded" 的实例——它跟真正的
   * 收窄 rail 同时挂载,两份都装一遍全局快捷键会让按一次 Cmd/Ctrl+K 触发两次
   * 导航。真正交互的那份（rail 本身、非悬浮场景下唯一的展开态实例）留 true,
   * 悬浮覆盖层这份纯展示的传 false。 */
  installGlobalShortcuts?: boolean
  /** 这份实例是悬浮展开覆盖层（而不是真正受控的展开态）：真实的折叠/展开
   * 状态其实还是 rail，点顶部那个"收起侧边栏"按钮实际触发的是
   * `onToggleMode`——对悬浮层来说这个 toggle 会把 rail 真的翻成展开态（等
   * 于把悬浮"钉"住），跟按钮上写的"收起"正好相反，所以这份实例要把文案换成
   * 如实描述这个动作的"固定展开"。 */
  isHoverPeekOverlay?: boolean
  /** "更早"历史分组的展开状态。不传就组件自己管理（独立使用时的默认行为）；
   * rail 悬浮展开场景下由 UnifiedShell 从外面传入，跨 rail、悬浮覆盖层两份
   * 实例共享同一份——不然用户展开过"更早"，悬浮一下又被另一份实例的默认值
   * 盖掉，点"固定展开"后又用不相关的那份状态覆盖回来。 */
  olderExpanded?: boolean
  onOlderExpandedChange?: (value: boolean | ((current: boolean) => boolean)) => void
  expandedProjectIds?: Set<string>
  onExpandedProjectIdsChange?: (value: Set<string> | ((current: Set<string>) => Set<string>)) => void
}

export function UnifiedSidebar({
  mode = "expanded",
  onToggleMode,
  installGlobalShortcuts = true,
  isHoverPeekOverlay = false,
  olderExpanded: controlledOlderExpanded,
  onOlderExpandedChange,
  expandedProjectIds: controlledExpandedProjectIds,
  onExpandedProjectIdsChange,
}: UnifiedSidebarProps) {
  const user = useAuthStore((state) => state.user)
  const isAdmin = Boolean(user?.is_admin)
  const navTabs = useNavTabs()
  const [location, navigate] = useLocation()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
  const sessionStoreSessions = useSessionStore((state) => state.sessions)
  const pinSessionAction = useSessionStore((state) => state.pinSession)
  const deleteSessionAction = useSessionStore((state) => state.deleteSession)
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [searchDialogOpen, setSearchDialogOpen] = useState(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  // 只用点击开合（不挂 hover），跟 rail 悬浮展开整条侧栏是两套不冲突的交互——
  // 之前挂过 onMouseEnter 自动展开，会跟悬浮展开同时触发，两层悬浮内容叠在一起。
  const [historyOpen, setHistoryOpen] = useState(false)
  const { data: chatProjectsData, isPending: chatProjectsPending, isError: chatProjectsError, refetch: refetchChatProjects } = useQuery({
    queryKey: ["chat-projects"],
    queryFn: chatProjectsApi.listChatProjects,
    enabled: Boolean(user),
  })
  const chatProjects = chatProjectsData ?? []
  const [internalExpandedProjectIds, setInternalExpandedProjectIds] = useState<Set<string>>(() =>
    readExpandedProjectIds(getBrowserLocalStorage()),
  )
  const expandedProjectIds = controlledExpandedProjectIds ?? internalExpandedProjectIds
  const setExpandedProjectIds = onExpandedProjectIdsChange ?? setInternalExpandedProjectIds
  useEffect(() => {
    if (controlledExpandedProjectIds) return
    writeExpandedProjectIds(getBrowserLocalStorage(), expandedProjectIds)
  }, [controlledExpandedProjectIds, expandedProjectIds])
  const sessionImport = useSessionImport()
  const { ref: loadMoreRef, inView } = useInView({
    root: scrollRoot,
    rootMargin: "120px 0px",
  })

  const { data, isError, isFetchingNextPage, isPending, hasNextPage, fetchNextPage } =
    useInfiniteQuery({
      queryKey: ["sessions", "home-sidebar", user?.id ?? "anonymous", "default"],
      queryFn: ({ pageParam }) =>
        sessionsApi.listSessionsPaginated({
          limit: SESSION_PAGE_SIZE,
          offset: pageParam,
          template_id_prefix: "default",
          chat_project_id: "none",
        }),
      initialPageParam: 0,
      getNextPageParam: (lastPage, allPages) => {
        const loadedCount = allPages.reduce((total, page) => total + page.items.length, 0)
        return loadedCount < lastPage.total ? loadedCount : undefined
      },
      enabled: Boolean(user),
    })

  // Cmd/Ctrl+K 新建对话，跟"新建对话"这一行本身绑定的动作一致（导航到 /chat，
  // 由 /chat 路由自己的 effect 清空当前会话），不单独重复一份"新建"逻辑。
  useEffect(() => {
    if (!installGlobalShortcuts) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return
      event.preventDefault()
      void navigate("/chat")
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [navigate, installGlobalShortcuts])

  const allLoadedSessions = useMemo(
    () => data?.pages.flatMap((page) => page.items) ?? [],
    [data?.pages],
  )
  const sessions = useMemo(
    () => filterSessionsBySelectedSolution(allLoadedSessions, null),
    [allLoadedSessions],
  )
  const groupedSessions = useMemo(
    () => groupSessionsByTime(sessions, { includePinned: true, monthGroupOlder: true }),
    [sessions],
  )
  const visibleSessionCount = groupedSessions.reduce((sum, group) => sum + group.sessions.length, 0)
  // "更早"默认收起成一行（数量 + 展开按钮），不是把每个月份都摊平常驻在列表里——
  // 摊平的话历史久的账号一进来光是"更早"那部分就能占满整个侧栏。
  const [internalOlderExpanded, setInternalOlderExpanded] = useState(false)
  const olderExpanded = controlledOlderExpanded ?? internalOlderExpanded
  const setOlderExpanded = onOlderExpandedChange ?? setInternalOlderExpanded
  // 直接从 URL 进来的会话如果老到超出首页大小、又落在某个已归档月份里，在它
  // 出现在 allLoadedSessions 之前，下面的懒加载挡板不能拦——否则它会一直不在
  // 侧栏里任何一个分组下，直到用户手动展开"更早"并滚动到底。一旦加载到就交还
  // 给正常的懒加载节奏，不是无条件拉全部历史；这个会话只会正常出现在它自己
  // 所属的时间分组里，不做任何摘取/置顶。
  const routedSessionId =
    location.startsWith("/chat/") && !location.startsWith("/chat/projects/")
      ? location.slice("/chat/".length)
      : null
  const routedSessionMissing =
    routedSessionId !== null && !allLoadedSessions.some((item) => item.id === routedSessionId)
  const regularGroups = useMemo(
    () => groupedSessions.filter((group) => !group.isArchive),
    [groupedSessions],
  )
  const archiveGroups = useMemo(
    () => groupedSessions.filter((group) => group.isArchive),
    [groupedSessions],
  )
  const archiveSessionCount = archiveGroups.reduce((sum, group) => sum + group.sessions.length, 0)
  // "更早"折叠时其内容靠 motion-reveal 压成 0 高度，不是真的从流式布局里移走——
  // sentinel 因此会一直贴着可见内容底部，在 rootMargin 内保持 inView。不加这个
  // 挡板的话，折叠状态下也会把还没打开的归档历史一次性拉到底,失去懒加载的意义。
  const archiveCollapsedGuardOpen = archiveGroups.length === 0 || olderExpanded
  useEffect(() => {
    // 拉页失败后 isFetchingNextPage 会回落到 false，hasNextPage 通常还是 true——
    // 不挡住的话，失败一次就立刻重试，一直失败就一直重试。
    if (!hasNextPage || isFetchingNextPage || isError) return
    // 直接从 URL 进来的会话还没加载到时不受 inView/归档折叠挡板限制——用户不是
    // 在滚动翻历史，是被链接直接带到这个会话，sentinel 有没有进视口跟这次要不要
    // 继续拉页无关，找到之前都得继续拉。
    const routedSessionHasProject = routedSessionId !== null && sessionStoreSessions.some((item) => item.id === routedSessionId && (item as SessionInfo & { chat_project_id?: string | null }).chat_project_id != null)
    if (routedSessionMissing && !routedSessionHasProject) {
      void fetchNextPage()
      return
    }
    if (!inView || !archiveCollapsedGuardOpen) return
    void fetchNextPage()
  }, [
    fetchNextPage,
    hasNextPage,
    inView,
    isError,
    isFetchingNextPage,
    archiveCollapsedGuardOpen,
    routedSessionMissing,
    routedSessionId,
    sessionStoreSessions,
  ])

  function beginEditTitle(session: SessionInfo) {
    setEditingSessionId(session.id)
    setTitleDraft(session.intent?.trim() ?? "")
  }

  function cancelEditTitle() {
    setEditingSessionId(null)
    setTitleDraft("")
  }

  async function saveTitle(session: SessionInfo) {
    const next = titleDraft.trim()
    if (titleSaving) return
    if (next === (session.intent ?? "").trim()) {
      cancelEditTitle()
      return
    }
    setTitleSaving(true)
    try {
      const updated = await sessionsApi.updateSession(session.id, { intent: next })
      patchSession(session.id, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions"] })
      cancelEditTitle()
    } finally {
      setTitleSaving(false)
    }
  }

  async function handleTogglePin(session: SessionInfo) {
    await pinSessionAction(session.id, !session.is_pinned)
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-projects"] })
  }

  async function moveSessionToProject(sessionId: string, projectId: string | null) {
    const updated = await sessionsApi.updateSession(sessionId, { chat_project_id: projectId })
    patchSession(sessionId, { chat_project_id: updated.chat_project_id })
    await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-projects"] })
  }

  async function handleMoveSession(session: SessionInfo, projectId: string | null) {
    await moveSessionToProject(session.id, projectId)
  }

  async function handleDropSession(sessionId: string, projectId: string) {
    const session = sessionStoreSessions.find((item) => item.id === sessionId)
    if (session?.chat_project_id === projectId) return
    await moveSessionToProject(sessionId, projectId)
  }

  function renderProjectSession(session: SessionInfo) {
    const liveSession = sessionStoreSessions.find((item) => item.id === session.id)
    const displaySession = liveSession ? { ...session, ...liveSession } : session
    return <HomeSessionItem
      key={session.id}
      session={displaySession}
      isActive={location === `/chat/${session.id}`}
      isEditing={editingSessionId === session.id}
      titleDraft={titleDraft}
      titleSaving={titleSaving}
      onNavigate={() => void navigate(`/chat/${session.id}`)}
      onBeginEdit={() => beginEditTitle(displaySession)}
      onCancelEdit={cancelEditTitle}
      onDraftChange={setTitleDraft}
      onSaveTitle={() => saveTitle(displaySession)}
      onTogglePin={() => handleTogglePin(displaySession)}
      onConfirmDelete={(deleteWorkspace) => handleConfirmDelete(displaySession, deleteWorkspace)}
      moveOptions={chatProjects}
      currentProjectId={displaySession.chat_project_id}
      onMove={(projectId) => handleMoveSession(displaySession, projectId)}
    />
  }

  async function handleConfirmDelete(
    session: SessionInfo,
    deleteWorkspace: boolean,
  ) {
    const wasActive = location === `/chat/${session.id}`
    await deleteSessionAction(session.id, { deleteWorkspace })
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-projects", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-projects"] })
    if (wasActive) {
      navigate("/chat")
    }
  }

  if (mode === "rail") {
    const railButtonClass =
      "flex h-9 w-full items-center justify-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"

    const openSearchDialog = () => setSearchDialogOpen(true)

    return (
      <aside className="group/rail flex h-full w-full flex-col items-center border-r border-sidebar-border bg-sidebar-bg px-2 py-3">
        {/* 静止显示 Logo，鼠标进入整条细长条（或键盘聚焦到它）时换成展开图标。
            触发范围取整条侧栏而不是 Logo 本身，省得为了展开还要瞄准那 32 像素。 */}
        <button
          type="button"
          onClick={onToggleMode}
          className="group/brand relative mb-2 grid h-9 w-9 place-items-center rounded-lg transition-colors hover:bg-sidebar-item-hover"
          title="展开侧边栏"
          aria-label="展开侧边栏"
        >
          <span
            className="block h-6 w-6 overflow-hidden transition-opacity group-hover/rail:opacity-0 group-focus-visible/brand:opacity-0"
            aria-hidden="true"
          >
            <BrandLogos className="h-6 max-w-none" compact />
          </span>
          <PanelLeft
            size={16}
            aria-hidden="true"
            className="absolute text-[hsl(var(--foreground))] opacity-0 transition-opacity group-hover/rail:opacity-100 group-focus-visible/brand:opacity-100"
          />
        </button>
        <div className="flex w-full flex-col items-center gap-0.5">
          <Link href="/chat" className={railButtonClass} title="新建对话" aria-label="新建对话">
            <MessageSquarePlus size={18} aria-hidden="true" />
          </Link>
          <button
            type="button"
            onClick={openSearchDialog}
            className={railButtonClass}
            title="搜索历史"
            aria-label="搜索历史"
          >
            <Search size={16} aria-hidden="true" />
          </button>
          {navTabs.map(({ id, name, Icon, href, openMode }) =>
            openMode === "window" ? (
              <a key={id} href={href} target="_blank" rel="noreferrer" className={railButtonClass} title={name} aria-label={name}>
                <Icon size={16} aria-hidden="true" />
              </a>
            ) : (
              <Link key={id} href={href} className={railButtonClass} title={name} aria-label={name}>
                <Icon size={16} aria-hidden="true" />
              </Link>
            ),
          )}
          {isAdmin ? (
            <a href="/admin" target="_blank" rel="noreferrer" className={railButtonClass} title="管理员配置（仅管理员可见）" aria-label="管理员配置（仅管理员可见）">
              <ShieldCheck size={16} aria-hidden="true" />
            </a>
          ) : null}
        </div>
        <div className="my-3 w-full border-t border-sidebar-border" aria-hidden="true" />
        <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
          <PopoverAnchor asChild>
            <button
              type="button"
              onClick={() => setHistoryOpen((open) => !open)}
              className={cn(railButtonClass, historyOpen && "bg-sidebar-item-active")}
              title="历史会话"
              aria-label="历史会话"
              aria-expanded={historyOpen}
            >
              <ListTodo size={18} aria-hidden="true" />
            </button>
          </PopoverAnchor>
          <PopoverContent
            side="right"
            align="start"
            sideOffset={2}
            onOpenAutoFocus={(event) => event.preventDefault()}
            className="max-h-[min(72vh,640px)] w-[336px] gap-0 overflow-hidden p-0"
          >
            <div className="min-h-0 overflow-y-auto p-2">
              {isPending ? (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={16} className="animate-spin" />
                  正在加载会话…
                </div>
              ) : isError ? (
                <p className="px-3 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
                  历史会话暂时无法读取
                </p>
              ) : visibleSessionCount === 0 ? (
                <p className="px-3 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
                  暂无历史会话
                </p>
              ) : (
                <div className="space-y-3">
                  {groupedSessions.map((group) => (
                    <div key={group.key}>
                      <div className="flex items-center gap-1 px-2 pb-1 text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
                        {group.key === "pinned" ? <Pin size={12} aria-hidden="true" /> : null}
                        {group.label}
                      </div>
                      <div className="space-y-0.5">
                        {group.sessions.map((session) => (
                          <HomeSessionItem
                            key={session.id}
                            session={session}
                            isActive={location === `/chat/${session.id}`}
                            isEditing={editingSessionId === session.id}
                            titleDraft={titleDraft}
                            titleSaving={titleSaving}
                            onNavigate={() => {
                              setHistoryOpen(false)
                              void navigate(`/chat/${session.id}`)
                            }}
                            onBeginEdit={() => beginEditTitle(session)}
                            onCancelEdit={cancelEditTitle}
                            onDraftChange={setTitleDraft}
                            onSaveTitle={() => saveTitle(session)}
                            onTogglePin={() => handleTogglePin(session)}
                            onConfirmDelete={(deleteWorkspace) =>
                              handleConfirmDelete(session, deleteWorkspace)
                            }
                            moveOptions={chatProjects}
                            currentProjectId={session.chat_project_id}
                            onMove={(projectId) => handleMoveSession(session, projectId)}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </PopoverContent>
        </Popover>
        <div className="flex-1" />
        <SidebarUserFooter variant="rail" />
        <SessionSearchDialog open={searchDialogOpen} onClose={() => setSearchDialogOpen(false)} />
      </aside>
    )
  }

  return (
    // @container：面板拖到极窄时，文字截断到只剩一两像素会裂成看不出字形的残片
    // （比整行换行更难看）。低于阈值直接不渲染文字/徽标，只留图标，跟折叠态的
    // 纯图标 rail 视觉呼应，而不是硬挤出截断到快消失的文字。挂在整个侧栏根节点，
    // 下面 nav 的导航项、项目区块的错误态文案都吃同一个容器宽度。
    <aside className="@container flex h-full w-full flex-col border-r border-sidebar-border bg-sidebar-bg px-2.5 py-3">
      <div className="flex items-center justify-between gap-2 px-1 pb-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Link href="/chat" className="flex min-w-0 items-center">
            <SidebarBrandMark />
          </Link>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => setSearchDialogOpen(true)}
            className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title="搜索对话"
            aria-label="搜索对话"
          >
            <Search size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onToggleMode}
            className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title={isHoverPeekOverlay ? "固定展开侧边栏" : "收起侧边栏"}
            aria-label={isHoverPeekOverlay ? "固定展开侧边栏" : "收起侧边栏"}
          >
            <PanelLeft size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <nav className="mb-2.5 space-y-0.5 px-1">
        <div className="hover-row flex items-center rounded-[9px] text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))] [--hover-row-surface:hsl(var(--sidebar-item-hover))]">
          <Link
            href="/chat"
            className="flex min-w-0 flex-1 items-center gap-[11px] px-[9px] py-[9px] text-[14px] font-medium"
          >
            <MessageSquarePlus size={18} aria-hidden="true" />
            <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">新建对话</span>
            <kbd className="@max-[176px]:hidden shrink-0 rounded-[5px] bg-sidebar-item-active px-1.5 py-0.5 font-mono text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
              {isMacPlatform() ? "⌘K" : "Ctrl K"}
            </kbd>
          </Link>
          <div
            className="hover-row-actions pr-1"
            data-visible={sessionImport.importing || sessionImport.previewing ? "true" : undefined}
          >
            <button
              type="button"
              onClick={() => sessionImport.openImportFile()}
              disabled={sessionImport.importing || sessionImport.previewing}
              className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))] disabled:opacity-50"
              title="导入对话"
              aria-label="导入对话"
            >
              {sessionImport.importing || sessionImport.previewing ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <Import size={14} />
              )}
            </button>
          </div>
        </div>
        {navTabs.map(({ id, name, Icon, href, matchPaths, openMode }) =>
          openMode === "window" ? (
            <a
              key={id}
              href={href}
              target="_blank"
              rel="noreferrer"
              className={cn(
                SIDEBAR_NAV_ITEM_CLASS,
                "font-medium text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
              )}
            >
              <Icon size={18} aria-hidden="true" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{name}</span>
            </a>
          ) : (
            <Link
              key={id}
              href={href}
              className={cn(
                SIDEBAR_NAV_ITEM_CLASS,
                "font-medium",
                matchPaths.includes(location)
                  ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
              )}
            >
              <Icon size={18} aria-hidden="true" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{name}</span>
            </Link>
          ),
        )}
        {isAdmin ? (
          <a
            href="/admin"
            target="_blank"
            rel="noreferrer"
            className={cn(SIDEBAR_NAV_ITEM_CLASS, "font-medium text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]")}
          >
            <ShieldCheck size={18} aria-hidden="true" />
            <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">管理员配置</span>
            <span className="@max-[176px]:hidden ml-auto shrink-0 whitespace-nowrap rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
              仅管理员可见
            </span>
          </a>
        ) : null}
      </nav>

      {/* 窄于阈值时整块隐藏，不让"项目加载失败"/"重试"这类错误态文案在极窄宽度下
          硬挤裂开——跟上面导航项、下面 nav 是同一个 @container 阈值。 */}
      <section className="@max-[176px]:hidden mb-2 px-1">
        <div className="flex h-8 items-center justify-between px-2 text-[12px] font-semibold text-[hsl(var(--muted-foreground))]">
          <span>项目</span>
          <button
            type="button"
            className="rounded p-1 hover:bg-sidebar-item-hover"
            title="新建项目"
            onClick={() => void promptCreateChatProject(() => queryClient.invalidateQueries({ queryKey: ["chat-projects"] }))}
          ><Plus size={14} /></button>
        </div>
        {chatProjectsPending ? <p className="px-2 text-[12px] text-[hsl(var(--muted-foreground))]">加载项目中…</p> : chatProjectsError ? <div className="px-2 text-[12px] text-[hsl(var(--muted-foreground))]"><p>项目加载失败</p><button type="button" onClick={() => void refetchChatProjects()} className="mt-1 rounded border border-[hsl(var(--border))] px-2 py-1">重试</button></div> : chatProjects.length ? <div className="max-h-64 space-y-0.5 overflow-y-auto">
          {chatProjects.map((project) => <ProjectSidebarItem
            key={project.id}
            project={project}
            expanded={expandedProjectIds.has(project.id)}
            onToggle={() => setExpandedProjectIds((current) => {
              const next = new Set(current)
              if (next.has(project.id)) next.delete(project.id)
              else next.add(project.id)
              return next
            })}
            onDropSession={(sessionId) => handleDropSession(sessionId, project.id)}
            active={location === `/chat/projects/${project.id}`}
            renderSession={renderProjectSession}
          />)}
        </div> : <p className="px-2 text-[12px] text-[hsl(var(--muted-foreground))]">暂无项目</p>}
      </section>

      <section className="group/history flex min-h-0 flex-1 flex-col">
        {allLoadedSessions.length > 0 ? (
          <div
            className={cn(
              "flex h-8 shrink-0 items-center px-2 font-semibold text-[hsl(var(--muted-foreground))]",
              SIDEBAR_SECONDARY_TEXT_CLASS,
            )}
          >
            对话
          </div>
        ) : null}
        <div ref={setScrollRoot} className="hover-scrollbar min-h-0 flex-1 overflow-y-auto pr-1">
          {isPending ? (
            <div className="space-y-1">
              {Array.from({ length: 5 }).map((_, index) => (
                <div
                  key={`history-skeleton-${index}`}
                  className="flex items-center gap-2 rounded-md px-2 py-2 animate-pulse"
                  aria-hidden="true"
                >
                  <div className="h-4 w-4 shrink-0 rounded-full bg-sidebar-item-active" />
                  <div className="h-3 flex-1 rounded bg-sidebar-item-active" />
                </div>
              ))}
            </div>
          ) : isError ? (
            <div className={`px-2 py-2 text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>历史记录加载失败</div>
          ) : allLoadedSessions.length > 0 ? (
            <div className="space-y-2.5">
              {visibleSessionCount === 0 ? (
                <div className={`px-2 py-2 text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
                  暂无历史会话
                </div>
              ) : (
                <>
                  {regularGroups.map((group) => (
                    <div key={group.key}>
                      <div
                        className={cn(
                          "flex items-center gap-1 px-2 pb-1 font-semibold text-[hsl(var(--muted-foreground))]",
                          SIDEBAR_SECONDARY_TEXT_CLASS,
                        )}
                      >
                        {group.key === "pinned" ? <Pin size={12} aria-hidden="true" /> : null}
                        {group.label}
                      </div>
                      <div className="space-y-0.5">
                        {group.sessions.map((session) => (
                          <HomeSessionItem
                            key={session.id}
                            session={session}
                            isActive={location === `/chat/${session.id}`}
                            isEditing={editingSessionId === session.id}
                            titleDraft={titleDraft}
                            titleSaving={titleSaving}
                            onNavigate={() => void navigate(`/chat/${session.id}`)}
                            onBeginEdit={() => beginEditTitle(session)}
                            onCancelEdit={cancelEditTitle}
                            onDraftChange={setTitleDraft}
                            onSaveTitle={() => saveTitle(session)}
                            onTogglePin={() => handleTogglePin(session)}
                            onConfirmDelete={(deleteWorkspace) =>
                              handleConfirmDelete(session, deleteWorkspace)
                            }
                            moveOptions={chatProjects}
                            currentProjectId={session.chat_project_id}
                            onMove={(projectId) => handleMoveSession(session, projectId)}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                  {archiveGroups.length > 0 ? (
                    <div>
                      <button
                        type="button"
                        onClick={() => setOlderExpanded((current) => !current)}
                        className="flex h-9 w-full items-center gap-2 rounded-[8px] px-2 text-[hsl(var(--foreground)/0.85)] transition-colors hover:bg-sidebar-item-hover"
                        aria-expanded={olderExpanded}
                      >
                        <Clock size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate text-left text-[13px]">更早</span>
                        <span className="shrink-0 text-[11px] text-[hsl(var(--muted-foreground))]">
                          {archiveSessionCount}
                          {hasNextPage ? "+" : ""}
                        </span>
                        <ChevronRight
                          size={13}
                          style={{
                            transitionDuration: "var(--motion-duration-fast)",
                            transitionTimingFunction: "var(--motion-ease-enter)",
                          }}
                          className={cn(
                            "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
                            olderExpanded && "rotate-90",
                          )}
                          aria-hidden="true"
                        />
                      </button>
                      <div className={cn("motion-reveal", olderExpanded && "open")}>
                        <div className="motion-reveal-inner" inert={!olderExpanded || undefined}>
                          <div className="space-y-3 pt-1">
                            {archiveGroups.map((group) => (
                              <div key={group.key}>
                                <div
                                  className={cn(
                                    "px-2 pb-1 font-semibold text-[hsl(var(--muted-foreground))]",
                                    SIDEBAR_SECONDARY_TEXT_CLASS,
                                  )}
                                >
                                  {group.label}
                                </div>
                                <div className="space-y-0.5">
                                  {group.sessions.map((session) => (
                                    <HomeSessionItem
                                      key={session.id}
                                      session={session}
                                      isActive={location === `/chat/${session.id}`}
                                      isEditing={editingSessionId === session.id}
                                      titleDraft={titleDraft}
                                      titleSaving={titleSaving}
                                      onNavigate={() => void navigate(`/chat/${session.id}`)}
                                      onBeginEdit={() => beginEditTitle(session)}
                                      onCancelEdit={cancelEditTitle}
                                      onDraftChange={setTitleDraft}
                                      onSaveTitle={() => saveTitle(session)}
                                      onTogglePin={() => handleTogglePin(session)}
                                    onConfirmDelete={(deleteWorkspace) =>
                                      handleConfirmDelete(session, deleteWorkspace)
                                    }
                                    moveOptions={chatProjects}
                                    currentProjectId={session.chat_project_id}
                                    onMove={(projectId) => handleMoveSession(session, projectId)}
                                    />
                                  ))}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </>
              )}
              {hasNextPage ? <div ref={loadMoreRef} className="h-1" aria-hidden="true" /> : null}
              {isFetchingNextPage ? (
                <div className="flex items-center justify-center py-3 text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={14} className="animate-spin" />
                </div>
              ) : null}
            </div>
          ) : (
            <div className={`px-2 py-2 text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>暂无历史会话</div>
          )}
        </div>
      </section>

      <div className="mt-2 pt-2">
        <SidebarUserFooter />
      </div>

      {sessionImport.input}
      <SessionSearchDialog open={searchDialogOpen} onClose={() => setSearchDialogOpen(false)} />
    </aside>
  )
}
