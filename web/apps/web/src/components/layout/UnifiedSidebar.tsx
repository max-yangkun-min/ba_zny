import { cn } from "@/lib/utils"
import {
  type SessionInfo,
  sessionsApi,
  useAuthStore,
  useSessionStore,
} from "@/agent"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import {
  CalendarClock,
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
import { useEffect, useMemo, useRef, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import { VersionBadge } from "../layout/VersionBadge"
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

  useEffect(() => {
    if (!inView || !hasNextPage || isFetchingNextPage) {
      return
    }
    void fetchNextPage()
  }, [fetchNextPage, hasNextPage, inView, isFetchingNextPage])

  useEffect(
    () => () => {
      if (historyCloseTimerRef.current) clearTimeout(historyCloseTimerRef.current)
    },
    [],
  )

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
        {/* 版本号跟在 Logo 右侧，别另起一行——单独一行会在 Logo 下方留一块空白 */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Link href="/chat" className="flex min-w-0 items-center">
            <BrandLogos variant="sidebar" />
          </Link>
          <VersionBadge className="shrink-0" />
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
        <div className="group/new-chat flex items-center rounded-[9px] text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]">
          <Link
            href="/chat"
            className="flex min-w-0 flex-1 items-center gap-[11px] px-[9px] py-[9px] text-[14px] font-medium"
          >
            <MessageSquarePlus size={18} aria-hidden="true" />
            <span>新建对话</span>
          </Link>
          <button
            type="button"
            onClick={() => sessionImport.openImportFile()}
            disabled={sessionImport.importing || sessionImport.previewing}
            className="mr-1 grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))] group-hover/new-chat:opacity-100 focus-visible:opacity-100 disabled:opacity-50"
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
                groupedSessions.map((group) => (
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
                ))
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
