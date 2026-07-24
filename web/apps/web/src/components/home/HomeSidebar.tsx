import { cn } from "@/lib/utils"
import {
  resolveEffectiveTheme,
  publishedAppsApi,
  type SessionInfo,
  sessionsApi,
  useAuthStore,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import { CalendarClock, Code2, Loader2, MessageSquarePlus, Pin, Search, Upload } from "lucide-react"
import { useDeferredValue, useEffect, useMemo, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import { VersionBadge } from "../layout/VersionBadge"
import { filterSessionsForList, groupSessionsByTime } from "../session/session-list-utils"
import { useSessionImport } from "../session/useSessionImport"
import { SidebarUserFooter } from "../layout/SidebarUserFooter"
import { HomeSessionItem } from "./HomeSessionItem"

const SESSION_PAGE_SIZE = 20
const SIDEBAR_PRIMARY_TEXT_CLASS = "text-sm"
const SIDEBAR_SECONDARY_TEXT_CLASS = "text-xs"


export function HomeSidebar() {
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
  const groupedSessions = useMemo(() => groupSessionsByTime(sessions, { includePinned: true }), [sessions])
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

  return (
    <aside className="flex h-full w-full flex-col border-r border-sidebar-border bg-sidebar-bg px-4 py-5">
      <div className="flex items-center gap-2 pb-4">
        <Link href="/chat" className="flex items-center gap-2.5">
          <img
            src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"}
            alt="Blade AI"
            className="h-14"
          />
        </Link>
        <VersionBadge />
      </div>

      <section className="group/history flex min-h-0 flex-1 flex-col border-t border-sidebar-border pt-6">
        <nav className="mb-4 space-y-1 px-1">
          <Link
            href="/projects"
            className={cn(
              "flex items-center gap-2 rounded-md px-2 py-2 font-medium transition-colors",
              SIDEBAR_PRIMARY_TEXT_CLASS,
              location === "/projects" || location === "/projects/new" || location === "/studio/app-dev"
                ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
            )}
          >
            <Code2 size={14} aria-hidden="true" />
            <span>软件工厂</span>
            {onlineAppCount > 0 ? (
              <span className="ml-auto shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium leading-snug text-emerald-600 ring-1 ring-emerald-500/20">
                {onlineAppCount} 个在线
              </span>
            ) : null}
          </Link>
          <Link
            href="/scheduled"
            className={cn(
              "flex items-center gap-2 rounded-md px-2 py-2 font-medium transition-colors",
              SIDEBAR_PRIMARY_TEXT_CLASS,
              location === "/scheduled"
                ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
            )}
          >
            <CalendarClock size={14} aria-hidden="true" />
            <span>定时任务</span>
          </Link>
        </nav>
        <div className="flex items-center justify-between gap-2 px-1">
          <div className={`font-medium text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
            历史记录
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => sessionImport.openImportFile()}
              disabled={sessionImport.importing || sessionImport.previewing}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[hsl(var(--muted-foreground))] opacity-0 transition-all hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))] disabled:opacity-50 group-hover/history:opacity-100 group-focus-within/history:opacity-100"
              aria-label="导入对话"
              title="导入对话"
            >
              {sessionImport.importing || sessionImport.previewing ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Upload size={12} />
              )}
              <span>导入</span>
            </button>
            <Link
              href="/chat"
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[hsl(var(--muted-foreground))] transition-all hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
              aria-label="新建对话"
              title="新建对话"
            >
              <MessageSquarePlus size={12} aria-hidden="true" />
              <span>新建</span>
            </Link>
          </div>
        </div>
        <div className="mt-2 px-1">
          <label className={`flex items-center gap-2 rounded-lg border border-sidebar-border bg-sidebar-item-active px-2.5 py-2 text-[hsl(var(--muted-foreground))] transition-colors focus-within:border-[hsl(var(--ring))] focus-within:text-[hsl(var(--foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
            <span className="sr-only">搜索历史记录</span>
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索历史记录"
              autoComplete="off"
              spellCheck={false}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索标题或聊过的内容…"
              className="w-full bg-transparent outline-none placeholder:text-[hsl(var(--muted-foreground))]"
            />
          </label>
        </div>

        <div ref={setScrollRoot} className="mt-2 min-h-0 flex-1 overflow-y-auto pr-1">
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
            <div className="space-y-3">
              {visibleSessionCount === 0 ? (
                <div className={`px-2 py-2 text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
                  没有匹配的对话
                </div>
              ) : (
                groupedSessions.map((group) => (
                  <div key={group.key}>
                    <div
                      className={cn(
                        "flex items-center gap-1 px-2 pb-1 font-medium uppercase tracking-[0.12em] text-[hsl(var(--muted-foreground))]",
                        SIDEBAR_SECONDARY_TEXT_CLASS,
                      )}
                    >
                      {group.key === "pinned" ? <Pin size={11} aria-hidden="true" /> : null}
                      {group.label}
                    </div>
                    <div className="space-y-1">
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
                          onConfirmDelete={(deleteWorkspace) =>
                            handleConfirmDelete(session, deleteWorkspace)
                          }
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

      <SidebarUserFooter />

      {sessionImport.input}
    </aside>
  )
}
