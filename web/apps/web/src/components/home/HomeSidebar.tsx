import { cn } from "@/lib/utils"
import {
  resolveEffectiveTheme,
  type SessionInfo,
  sessionsApi,
  useAuthStore,
  useSessionStore,
  useUiStore,
} from "@agent/core"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, LogOut, Pin, Search } from "lucide-react"
import { useDeferredValue, useEffect, useMemo, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import {
  SESSION_GROUP_LABELS,
  SESSION_GROUPS,
  getSessionGroup,
  getSessionTimestamp,
  shouldShowSessionInHistory,
  type SessionGroupKey,
} from "../session/session-utils"
import { HomeSessionItem } from "./HomeSessionItem"

const SESSION_PAGE_SIZE = 20
const SIDEBAR_PRIMARY_TEXT_CLASS = "text-sm"
const SIDEBAR_SECONDARY_TEXT_CLASS = "text-xs"

interface SessionGroupView {
  key: "pinned" | SessionGroupKey
  label: string
  sessions: SessionInfo[]
}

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

  useEffect(() => {
    if (!inView || !hasNextPage || isFetchingNextPage) {
      return
    }
    void fetchNextPage()
  }, [fetchNextPage, hasNextPage, inView, isFetchingNextPage])

  const displayName = user?.display_name?.trim() || user?.username?.trim() || "未登录"
  const userInitial = displayName.charAt(0).toUpperCase() || "?"
  const allLoadedSessions = useMemo(
    () => data?.pages.flatMap((page) => page.items) ?? [],
    [data?.pages],
  )
  const contentMatchTruncated = useMemo(
    () => Boolean(trimmedQuery) && Boolean(data?.pages.some((page) => page.content_match_truncated)),
    [data?.pages, trimmedQuery],
  )
  const sessions = useMemo(
    () => allLoadedSessions.filter(shouldShowSessionInHistory),
    [allLoadedSessions],
  )
  const groupedSessions = useMemo<SessionGroupView[]>(() => {
    const pinnedSessions = [...sessions]
      .filter((session) => session.is_pinned)
      .sort((left, right) => {
        const leftPinned = left.pinned_at ? Date.parse(left.pinned_at) : 0
        const rightPinned = right.pinned_at ? Date.parse(right.pinned_at) : 0
        if (rightPinned !== leftPinned) {
          return rightPinned - leftPinned
        }
        return getSessionTimestamp(right) - getSessionTimestamp(left)
      })
    const unpinnedSessions = [...sessions]
      .filter((session) => !session.is_pinned)
      .sort((left, right) => getSessionTimestamp(right) - getSessionTimestamp(left))

    const now = new Date()
    const buckets: Record<SessionGroupKey, SessionInfo[]> = {
      today: [],
      yesterday: [],
      week: [],
      older: [],
    }

    for (const session of unpinnedSessions) {
      buckets[getSessionGroup(getSessionTimestamp(session), now)].push(session)
    }

    const result: SessionGroupView[] = []
    if (pinnedSessions.length > 0) {
      result.push({ key: "pinned", label: "置顶", sessions: pinnedSessions })
    }
    for (const key of SESSION_GROUPS) {
      if (buckets[key].length > 0) {
        result.push({ key, label: SESSION_GROUP_LABELS[key], sessions: buckets[key] })
      }
    }
    return result
  }, [sessions])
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

  async function handleConfirmDelete(session: SessionInfo) {
    const wasActive = location === `/chat/${session.id}`
    await deleteSessionAction(session.id)
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    if (wasActive) {
      navigate("/chat", { replace: true })
    }
  }

  return (
    <aside className="flex h-full w-[240px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar-bg px-4 py-5">
      <div className="flex items-center pb-4">
        <Link href="/chat" className="flex items-center gap-2.5">
          <img
            src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"}
            alt="Blade AI"
            className="h-14"
          />
        </Link>
      </div>

      <section className="flex min-h-0 flex-1 flex-col border-t border-sidebar-border pt-6">
        <div className={`px-1 font-medium text-[hsl(var(--muted-foreground))] ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
          历史记录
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

      <div className="rounded-lg bg-sidebar-item-active px-3 py-2">
        <div className="flex items-center gap-2.5">
          {user?.avatar_url ? (
            <img
              src={user.avatar_url}
              alt={displayName}
              className="h-8 w-8 shrink-0 rounded-full object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
              {userInitial}
            </div>
          )}
          <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-[hsl(var(--foreground))]">
            {displayName}
          </div>
          <button
            type="button"
            onClick={() => useAuthStore.getState().logout()}
            className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title="退出登录"
          >
            <LogOut size={14} />
          </button>
        </div>
      </div>

    </aside>
  )
}
