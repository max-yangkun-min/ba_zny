import { cn } from "@/lib/utils"
import {
  resolveEffectiveTheme,
  publishedAppsApi,
  type SessionInfo,
  sessionsApi,
  useAuthStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  CalendarClock,
  Code2,
  Loader2,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Search,
  Upload,
  X,
} from "lucide-react"
import { useDeferredValue, useEffect, useMemo, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import { VersionBadge } from "../layout/VersionBadge"
import { filterSessionsForList, groupSessionsByTime } from "../session/session-list-utils"
import { useSessionImport } from "../session/useSessionImport"
import { HomeSessionItem } from "../home/HomeSessionItem"
import { SidebarUserFooter } from "./SidebarUserFooter"
import type { SidebarMode } from "./UnifiedShell"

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
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [location, navigate] = useLocation()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
  const pinSessionAction = useSessionStore((state) => state.pinSession)
  const deleteSessionAction = useSessionStore((state) => state.deleteSession)
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [searchOpen, setSearchOpen] = useState(false)
  const deferredQuery = useDeferredValue(searchQuery)
  const trimmedQuery = deferredQuery.trim()
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const sessionImport = useSessionImport()
  const { ref: loadMoreRef, inView } = useInView({
    root: scrollRoot,
    rootMargin: "120px 0px",
  })

  const { data, isError, isFetchingNextPage, isPending, hasNextPage, fetchNextPage } =
    useInfiniteQuery({
      queryKey: [
        "sessions",
        "home-sidebar",
        user?.id ?? "anonymous",
        "default",
        trimmedQuery,
      ],
      queryFn: ({ pageParam }) =>
        sessionsApi.listSessionsPaginated({
          limit: SESSION_PAGE_SIZE,
          offset: pageParam,
          template_id_prefix: "default",
          q: trimmedQuery || undefined,
        }),
      initialPageParam: 0,
      getNextPageParam: (lastPage, allPages) => {
        const loadedCount = allPages.reduce((total, page) => total + page.items.length, 0)
        return loadedCount < lastPage.total ? loadedCount : undefined
      },
      enabled: Boolean(user),
    })

  const { data: publishedApps } = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
    enabled: Boolean(user),
  })

  useEffect(() => {
    if (!inView || !hasNextPage || isFetchingNextPage) {
      return
    }
    void fetchNextPage()
  }, [fetchNextPage, hasNextPage, inView, isFetchingNextPage])

  const allLoadedSessions = useMemo(
    () => data?.pages.flatMap((page) => page.items) ?? [],
    [data?.pages],
  )
  const contentMatchTruncated = useMemo(
    () => Boolean(trimmedQuery) && Boolean(data?.pages.some((page) => page.content_match_truncated)),
    [data?.pages, trimmedQuery],
  )
  const sessions = useMemo(
    () => filterSessionsForList(allLoadedSessions, null),
    [allLoadedSessions],
  )
  const groupedSessions = useMemo(
    () => groupSessionsByTime(sessions, { includePinned: true, monthGroupOlder: true }),
    [sessions],
  )
  const visibleSessionCount = groupedSessions.reduce((sum, group) => sum + group.sessions.length, 0)
  const onlineAppCount = publishedApps?.filter((app) => app.status !== "exited").length ?? 0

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

  async function handleConfirmDelete(session: SessionInfo) {
    const wasActive = location === `/chat/${session.id}`
    await deleteSessionAction(session.id)
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    if (wasActive) {
      navigate("/chat")
    }
  }

  const logoClassName = "h-7"

  if (mode === "rail") {
    const railButtonClass =
      "grid h-9 w-9 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"

    const expandAndFocusHistory = () => {
      setSearchOpen(true)
      onToggleMode?.()
      window.setTimeout(() => {
        document.querySelector<HTMLInputElement>('[aria-label="搜索历史记录"]')?.focus()
      }, 180)
    }

    return (
      <aside className="flex h-full w-full flex-col items-center border-r border-sidebar-border bg-sidebar-bg px-1.5 py-3">
        <Link href="/chat" className="mb-2 grid h-9 w-9 place-items-center" title="Blade AI">
          <span className="block h-7 w-7 overflow-hidden" aria-hidden="true">
            <img
              src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"}
              alt=""
              className="h-7 w-auto max-w-none"
            />
          </span>
        </Link>
        <button
          type="button"
          onClick={onToggleMode}
          className={railButtonClass}
          title="展开侧边栏"
          aria-label="展开侧边栏"
        >
          <PanelLeftOpen size={16} aria-hidden="true" />
        </button>
        <Link href="/chat" className={railButtonClass} title="新建对话" aria-label="新建对话">
          <MessageSquarePlus size={17} aria-hidden="true" />
        </Link>
        <button
          type="button"
          onClick={expandAndFocusHistory}
          className={railButtonClass}
          title="搜索历史"
          aria-label="搜索历史"
        >
          <Search size={16} aria-hidden="true" />
        </button>
        <Link href="/projects" className={railButtonClass} title="软件工厂" aria-label="软件工厂">
          <Code2 size={16} aria-hidden="true" />
        </Link>
        <Link href="/scheduled" className={railButtonClass} title="定时任务" aria-label="定时任务">
          <CalendarClock size={16} aria-hidden="true" />
        </Link>
        <div className="flex-1" />
        <SidebarUserFooter variant="rail" />
      </aside>
    )
  }

  return (
    <aside className="flex h-full w-full flex-col border-r border-sidebar-border bg-sidebar-bg px-2.5 py-3">
      <div className="flex items-center justify-between gap-2 px-1 pb-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Link href="/chat" className="flex items-center">
            <img
              src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"}
              alt="Blade AI"
              className={logoClassName}
            />
          </Link>
          <VersionBadge />
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => {
              setSearchOpen((open) => {
                const next = !open
                if (next) {
                  window.setTimeout(() => {
                    document.querySelector<HTMLInputElement>('[aria-label="搜索历史记录"]')?.focus()
                  }, 0)
                } else {
                  setSearchQuery("")
                }
                return next
              })
            }}
            className={cn(
              "grid h-8 w-8 place-items-center rounded-lg transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
              searchOpen
                ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))]",
            )}
            title="搜索历史"
            aria-label="搜索历史"
            aria-pressed={searchOpen}
          >
            <Search size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onToggleMode}
            className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title="收起侧边栏"
            aria-label="收起侧边栏"
          >
            <PanelLeftClose size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <nav className="mb-2.5 space-y-0.5 px-1">
        <div className="group/new-chat flex items-center rounded-[9px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]">
          <Link
            href="/chat"
            className="flex min-w-0 flex-1 items-center gap-[11px] px-[9px] py-[9px] text-[14px] font-semibold"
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
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Upload size={13} />
            )}
          </button>
        </div>
        <Link
          href="/projects"
          className={cn(
            SIDEBAR_NAV_ITEM_CLASS,
            "font-medium",
            location === "/projects" || location === "/projects/new" || location === "/studio/app-dev"
              ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
          )}
        >
          <Code2 size={18} aria-hidden="true" />
          <span>软件工厂</span>
          {onlineAppCount > 0 ? (
            <span className="ml-auto rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-medium text-emerald-600 ring-1 ring-emerald-500/20">
              {onlineAppCount} 个在线
            </span>
          ) : null}
        </Link>
        <Link
          href="/scheduled"
          className={cn(
            SIDEBAR_NAV_ITEM_CLASS,
            "font-medium",
            location === "/scheduled"
              ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
          )}
        >
          <CalendarClock size={18} aria-hidden="true" />
          <span>定时任务</span>
        </Link>
      </nav>

      <section className="group/history flex min-h-0 flex-1 flex-col">
        {searchOpen ? (
          <div className="px-1 pb-2">
            <label className={`flex items-center gap-2 rounded-lg border border-sidebar-border bg-sidebar-item-active px-2.5 py-1.5 text-[hsl(var(--muted-foreground))] transition-colors focus-within:border-[hsl(var(--ring))] focus-within:text-[hsl(var(--foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
              <span className="sr-only">搜索历史记录</span>
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                aria-label="搜索历史记录"
                autoComplete="off"
                spellCheck={false}
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault()
                    setSearchQuery("")
                    setSearchOpen(false)
                  }
                }}
                placeholder="搜索标题或聊过的内容…"
                className="w-full min-w-0 bg-transparent outline-none placeholder:text-[hsl(var(--muted-foreground))]"
              />
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("")
                  setSearchOpen(false)
                }}
                className="grid h-5 w-5 shrink-0 place-items-center rounded text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
                aria-label="关闭搜索"
                title="关闭搜索"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </label>
          </div>
        ) : null}

        <div ref={setScrollRoot} className="min-h-0 flex-1 overflow-y-auto pr-1">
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
                  没有匹配的对话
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
                      {group.key === "pinned" ? <Pin size={11} aria-hidden="true" /> : null}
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
                          highlightQuery={trimmedQuery}
                          onNavigate={() => void navigate(`/chat/${session.id}`)}
                          onBeginEdit={() => beginEditTitle(session)}
                          onCancelEdit={cancelEditTitle}
                          onDraftChange={setTitleDraft}
                          onSaveTitle={() => saveTitle(session)}
                          onTogglePin={() => handleTogglePin(session)}
                          onConfirmDelete={() => handleConfirmDelete(session)}
                        />
                      ))}
                    </div>
                  </div>
                ))
              )}
              {trimmedQuery && contentMatchTruncated ? (
                <div
                  className={`px-2 pt-1 text-[hsl(var(--muted-foreground))] ${SIDEBAR_SECONDARY_TEXT_CLASS}`}
                >
                  对话太多，已优先展示最近的匹配，可输入更具体的关键词缩小范围。
                </div>
              ) : null}
              {hasNextPage ? <div ref={loadMoreRef} className="h-1" aria-hidden="true" /> : null}
              {isFetchingNextPage ? (
                <div className="flex items-center justify-center py-3 text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={14} className="animate-spin" />
                </div>
              ) : null}
            </div>
          ) : trimmedQuery ? (
            <div className={`px-2 py-2 text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
              没有匹配的对话
            </div>
          ) : (
            <div className={`px-2 py-2 text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>暂无历史会话</div>
          )}
        </div>
      </section>

      <div className="mt-2 border-t border-sidebar-border pt-2">
        <SidebarUserFooter />
      </div>

      {sessionImport.input}
    </aside>
  )
}
