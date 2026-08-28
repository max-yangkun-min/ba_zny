import { cn, isMacPlatform } from "@/lib/utils"
import {
  type SessionInfo,
  sessionsApi,
  useAuthStore,
  useSessionStore,
} from "@/agent"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import {
  CalendarClock,
  ChevronRight,
  Clock,
  Code2,
  ListTodo,
  Import,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  Pin,
  Search,
  ShieldCheck,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import { SidebarBrandMark } from "../layout/SidebarBrandMark"
import {
  filterSessionsBySelectedSolution,
  groupSessionsByTime,
  type SessionGroupView,
} from "../session/session-list-utils"
import { SessionSearchDialog } from "../session/SessionSearchDialog"
import { useSessionImport } from "../session/useSessionImport"
import { HomeSessionItem } from "../home/HomeSessionItem"
import { SidebarUserFooter } from "./SidebarUserFooter"
import { BrandLogos } from "./BrandLogos"
import type { SidebarMode } from "./UnifiedShell"
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover"
import { useRenderModeStore } from "@/stores/render-mode-store"

const SESSION_PAGE_SIZE = 20
const SIDEBAR_PRIMARY_TEXT_CLASS = "text-[14px]"
const SIDEBAR_SECONDARY_TEXT_CLASS = "text-[12px]"
/** 导航项：原型为 14px / 图标 18px / padding 9px / radius 9px。 */
const SIDEBAR_NAV_ITEM_CLASS =
  "flex items-center gap-[11px] rounded-[9px] px-[9px] py-[9px] text-[14px] transition-colors"

interface UnifiedSidebarProps {
  variant: "home" | "inner"
  mode?: SidebarMode
  onToggleMode?: () => void
}

export function UnifiedSidebar({
  mode = "expanded",
  onToggleMode,
}: UnifiedSidebarProps) {
  const user = useAuthStore((state) => state.user)
  const isAdmin = Boolean(user?.is_admin)
  const lite = useRenderModeStore((state) => state.renderMode === "lite")
  const [location, navigate] = useLocation()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
  const pinSessionAction = useSessionStore((state) => state.pinSession)
  const deleteSessionAction = useSessionStore((state) => state.deleteSession)
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [searchDialogOpen, setSearchDialogOpen] = useState(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const [historyPreviewOpen, setHistoryPreviewOpen] = useState(false)
  const [historyPinnedOpen, setHistoryPinnedOpen] = useState(false)
  const historyCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const historyOpen = historyPreviewOpen || historyPinnedOpen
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
        }),
      initialPageParam: 0,
      getNextPageParam: (lastPage, allPages) => {
        const loadedCount = allPages.reduce((total, page) => total + page.items.length, 0)
        return loadedCount < lastPage.total ? loadedCount : undefined
      },
      enabled: Boolean(user),
    })

  useEffect(
    () => () => {
      if (historyCloseTimerRef.current) clearTimeout(historyCloseTimerRef.current)
    },
    [],
  )

  // Cmd/Ctrl+K 新建对话，跟"新建对话"这一行本身绑定的动作一致（导航到 /chat，
  // 由 /chat 路由自己的 effect 清空当前会话），不单独重复一份"新建"逻辑。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return
      event.preventDefault()
      void navigate("/chat")
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [navigate])

  const keepHistoryOpen = () => {
    if (historyCloseTimerRef.current) clearTimeout(historyCloseTimerRef.current)
    setHistoryPreviewOpen(true)
  }

  const scheduleHistoryClose = () => {
    if (historyCloseTimerRef.current) clearTimeout(historyCloseTimerRef.current)
    historyCloseTimerRef.current = setTimeout(() => setHistoryPreviewOpen(false), 120)
  }

  const closeHistory = () => {
    setHistoryPinnedOpen(false)
    setHistoryPreviewOpen(false)
  }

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
  const [olderExpanded, setOlderExpanded] = useState(false)
  // "当前"：正在看的这个会话摘到最上面单独一组，不管它本来落在置顶/今天/昨天
  // 哪个桶里——跟时间分组、置顶是两个维度，"我现在在哪"应该始终最先看到。
  const activeSession = useMemo(
    () => allLoadedSessions.find((item) => location === `/chat/${item.id}`) ?? null,
    [allLoadedSessions, location],
  )
  // 直接从 URL 进来的会话如果还没被分页加载到（比如老到超出首页大小、又不巧落
  // 在某个已归档月份里），在 activeSession 靠 allLoadedSessions 找到它之前，
  // 下面的懒加载挡板不能拦——否则它会一直缺席"当前"分组，直到用户手动展开
  // "更早"并滚动到底。一旦找到就交还给正常的懒加载节奏，不是无条件拉全部历史。
  const routedSessionId = location.startsWith("/chat/") ? location.slice("/chat/".length) : null
  const routedSessionMissing =
    routedSessionId !== null && !allLoadedSessions.some((item) => item.id === routedSessionId)
  const excludeActiveSession = useCallback(
    (groups: SessionGroupView[]) => {
      if (!activeSession) return groups
      return groups
        .map((group) => ({
          ...group,
          sessions: group.sessions.filter((item) => item.id !== activeSession.id),
        }))
        .filter((group) => group.sessions.length > 0)
    },
    [activeSession],
  )
  const regularGroups = useMemo(
    () => excludeActiveSession(groupedSessions.filter((group) => !group.isArchive)),
    [groupedSessions, excludeActiveSession],
  )
  const archiveGroups = useMemo(
    () => excludeActiveSession(groupedSessions.filter((group) => group.isArchive)),
    [groupedSessions, excludeActiveSession],
  )
  const archiveSessionCount = archiveGroups.reduce((sum, group) => sum + group.sessions.length, 0)
  // "更早"折叠时其内容靠 motion-reveal 压成 0 高度，不是真的从流式布局里移走——
  // sentinel 因此会一直贴着可见内容底部，在 rootMargin 内保持 inView。不加这个
  // 挡板的话，折叠状态下也会把还没打开的归档历史一次性拉到底,失去懒加载的意义。
  const archiveCollapsedGuardOpen = archiveGroups.length === 0 || olderExpanded
  useEffect(() => {
    // 拉页失败后 isFetchingNextPage 会回落到 false，hasNextPage/routedSessionMissing
    // 通常还是 true——不挡住的话，失败一次就立刻重试，一直失败就一直重试，
    // 尤其 routedSessionMissing 这条不看 inView，用户不用停在底部也会被打成请求风暴。
    if (!hasNextPage || isFetchingNextPage || isError) return
    // 直接从 URL 进来的会话还没加载到时不受 inView/归档折叠挡板限制——
    // 用户不是在滚动翻历史，是被链接直接带到这个会话，sentinel 有没有进入
    // 视口跟这次要不要继续拉页无关，找到之前都得继续拉。
    if (routedSessionMissing) {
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
      cancelEditTitle()
    } finally {
      setTitleSaving(false)
    }
  }

  async function handleTogglePin(session: SessionInfo) {
    await pinSessionAction(session.id, !session.is_pinned)
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
  }

  async function handleConfirmDelete(
    session: SessionInfo,
    deleteWorkspace: boolean,
  ) {
    const wasActive = location === `/chat/${session.id}`
    await deleteSessionAction(session.id, { deleteWorkspace })
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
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
          {!lite ? (
            <>
              <Link href="/projects" className={railButtonClass} title="软件工厂" aria-label="软件工厂">
                <Code2 size={16} aria-hidden="true" />
              </Link>
              <Link href="/scheduled" className={railButtonClass} title="定时任务" aria-label="定时任务">
                <CalendarClock size={16} aria-hidden="true" />
              </Link>
            </>
          ) : null}
          {isAdmin ? (
            <a href="/admin" target="_blank" rel="noreferrer" className={railButtonClass} title="管理员配置（仅管理员可见）" aria-label="管理员配置（仅管理员可见）">
              <ShieldCheck size={16} aria-hidden="true" />
            </a>
          ) : null}
        </div>
        <div className="my-3 w-full border-t border-sidebar-border" aria-hidden="true" />
        <Popover
          open={historyOpen}
          onOpenChange={(open) => {
            if (!open) closeHistory()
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
            onMouseEnter={keepHistoryOpen}
            onMouseLeave={scheduleHistoryClose}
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
                              closeHistory()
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
    <aside className="flex h-full w-full flex-col border-r border-sidebar-border bg-sidebar-bg px-2.5 py-3">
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
            title="收起侧边栏"
            aria-label="收起侧边栏"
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
            <span className="min-w-0 flex-1">新建对话</span>
            <kbd className="shrink-0 rounded-[5px] bg-sidebar-item-active px-1.5 py-0.5 font-mono text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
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
        {!lite ? (
          <>
            <Link
              href="/projects"
              className={cn(
                SIDEBAR_NAV_ITEM_CLASS,
                "font-medium",
                location === "/projects" ||
                  location === "/projects/new" ||
                  location === "/studio/app-dev"
                  ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
              )}
            >
              <Code2 size={18} aria-hidden="true" />
              <span>软件工厂</span>
            </Link>
            <Link
              href="/scheduled"
              className={cn(
                SIDEBAR_NAV_ITEM_CLASS,
                "font-medium",
                location === "/scheduled"
                  ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
              )}
            >
              <CalendarClock size={18} aria-hidden="true" />
              <span>定时任务</span>
            </Link>
          </>
        ) : null}
        {isAdmin ? (
          <a
            href="/admin"
            target="_blank"
            rel="noreferrer"
            className={cn(SIDEBAR_NAV_ITEM_CLASS, "font-medium text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]")}
          >
            <ShieldCheck size={18} aria-hidden="true" />
            <span>管理员配置</span>
            <span className="ml-auto rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
              仅管理员可见
            </span>
          </a>
        ) : null}
      </nav>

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
                  {activeSession ? (
                    <div>
                      <div
                        className={cn(
                          "flex items-center gap-1 px-2 pb-1 font-semibold text-[hsl(var(--muted-foreground))]",
                          SIDEBAR_SECONDARY_TEXT_CLASS,
                        )}
                      >
                        当前
                      </div>
                      <div className="space-y-0.5">
                        <HomeSessionItem
                          session={activeSession}
                          isActive
                          isEditing={editingSessionId === activeSession.id}
                          titleDraft={titleDraft}
                          titleSaving={titleSaving}
                          onNavigate={() => void navigate(`/chat/${activeSession.id}`)}
                          onBeginEdit={() => beginEditTitle(activeSession)}
                          onCancelEdit={cancelEditTitle}
                          onDraftChange={setTitleDraft}
                          onSaveTitle={() => saveTitle(activeSession)}
                          onTogglePin={() => handleTogglePin(activeSession)}
                          onConfirmDelete={(deleteWorkspace) =>
                            handleConfirmDelete(activeSession, deleteWorkspace)
                          }
                        />
                      </div>
                    </div>
                  ) : null}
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
