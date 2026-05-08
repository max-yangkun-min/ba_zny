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
import {
  Factory,
  Loader2,
  LogOut,
  MessageCircle,
  MessageSquare,
  Pencil,
  Search,
  WandSparkles,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import {
  SESSION_GROUP_LABELS,
  SESSION_GROUPS,
  formatRelativeTime,
  getSessionLabel,
  getSessionGroup,
  getSessionTimestamp,
  getStatusMeta,
  shouldShowSessionInHistory,
  type SessionGroupKey,
} from "../session/session-utils"

const SESSION_PAGE_SIZE = 20
const SIDEBAR_PRIMARY_TEXT_CLASS = "text-sm"
const SIDEBAR_HISTORY_ITEM_TEXT_CLASS = "text-[13px]"
const SIDEBAR_SECONDARY_TEXT_CLASS = "text-xs"

function focusInputOnMount(element: HTMLInputElement | null) {
  element?.focus()
}

export function HomeSidebar() {
  const user = useAuthStore((state) => state.user)
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [location, navigate] = useLocation()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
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

  const username = user?.username?.trim() || "未登录"
  const userInitial = username.charAt(0).toUpperCase() || "?"
  const allLoadedSessions = useMemo(() => data?.pages.flatMap((page) => page.items) ?? [], [data?.pages])
  const sessions = useMemo(
    () => allLoadedSessions.filter(shouldShowSessionInHistory),
    [allLoadedSessions],
  )
  const groupedSessions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    const sortedSessions = [...sessions].sort((left, right) => {
      return getSessionTimestamp(right) - getSessionTimestamp(left)
    })
    const filteredSessions = query
      ? sortedSessions.filter((session) => (session.intent ?? "").toLowerCase().includes(query))
      : sortedSessions

    const now = new Date()
    const buckets: Record<SessionGroupKey, SessionInfo[]> = {
      today: [],
      yesterday: [],
      week: [],
      older: [],
    }

    for (const session of filteredSessions) {
      buckets[getSessionGroup(getSessionTimestamp(session), now)].push(session)
    }

    return SESSION_GROUPS.map((key) => ({
      key,
      label: SESSION_GROUP_LABELS[key],
      sessions: buckets[key],
    })).filter((group) => group.sessions.length > 0)
  }, [searchQuery, sessions])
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

  return (
    <aside className="flex h-full w-[240px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar-bg px-4 py-5">
      <div className="flex items-center pb-4">
        <Link href="/chat" className="flex items-center gap-2.5">
          <img
            src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"}
            alt="Blade AI"
            className="h-7"
          />
        </Link>
      </div>

      <nav className="border-t border-sidebar-border pt-3">
        <div className="space-y-0.5">
          <Link
            href="/chat"
            className={`flex items-center gap-2.5 rounded-lg px-3 py-2.5 ${SIDEBAR_PRIMARY_TEXT_CLASS} transition-colors ${
              location === "/chat"
                ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            }`}
            aria-current={location === "/chat" ? "page" : undefined}
          >
            <MessageSquare size={18} aria-hidden="true" />
            <span className="font-medium">对话</span>
          </Link>

          <Link
            href="/studio/skill-editor"
            className={`flex items-center gap-2.5 rounded-lg px-3 py-2.5 ${SIDEBAR_PRIMARY_TEXT_CLASS} transition-colors ${
              location === "/studio/skill-editor"
                ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            }`}
            aria-current={location === "/studio/skill-editor" ? "page" : undefined}
          >
            <WandSparkles size={18} aria-hidden="true" />
            <span>创建技能</span>
          </Link>

          <Link
            href="/studio/vibe-coding"
            className={`flex items-center gap-2.5 rounded-lg px-3 py-2.5 ${SIDEBAR_PRIMARY_TEXT_CLASS} transition-colors ${
              location === "/studio/vibe-coding"
                ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            }`}
            aria-current={location === "/studio/vibe-coding" ? "page" : undefined}
          >
            <Factory size={18} aria-hidden="true" />
            <span>软件工厂</span>
          </Link>
        </div>
      </nav>

      <section className="flex min-h-0 flex-1 flex-col pt-6">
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
              placeholder="搜索对话主题…"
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
                    <div className={`px-2 pb-1 font-medium uppercase tracking-[0.12em] text-[hsl(var(--muted-foreground))] ${SIDEBAR_SECONDARY_TEXT_CLASS}`}>
                      {group.label}
                    </div>
                    <div className="space-y-1">
                      {group.sessions.map((session) => {
                        const label = getSessionLabel(session)
                        const statusMeta = getStatusMeta(session.status)
                        const relativeTime = formatRelativeTime(getSessionTimestamp(session))

                        const isEditing = editingSessionId === session.id

                        return (
                          <div
                            key={session.id}
                            className={cn(
                              "flex w-full flex-col rounded-lg px-2 py-2 text-left transition-colors",
                              !isEditing &&
                                "text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
                              location === `/chat/${session.id}` &&
                                "bg-sidebar-item-active text-[hsl(var(--foreground))]",
                            )}
                            title={isEditing ? undefined : `${label} · ${statusMeta.label} · ${relativeTime}`}
                          >
                            {isEditing ? (
                              <div className="flex min-w-0 flex-col gap-2 pl-5">
                                <input
                                  ref={focusInputOnMount}
                                  type="text"
                                  aria-label="编辑对话名称"
                                  value={titleDraft}
                                  disabled={titleSaving}
                                  onChange={(event) => setTitleDraft(event.target.value)}
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter") {
                                      event.preventDefault()
                                      void saveTitle(session)
                                    }
                                    if (event.key === "Escape") {
                                      event.preventDefault()
                                      cancelEditTitle()
                                    }
                                  }}
                                  className="min-w-0 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] disabled:opacity-60"
                                  placeholder="对话名称"
                                />
                              </div>
                            ) : (
                              <div className="flex min-w-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => void navigate(`/chat/${session.id}`)}
                                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))]"
                                >
                                  <MessageCircle
                                    size={14}
                                    className="shrink-0 text-[hsl(var(--muted-foreground))]"
                                    aria-hidden="true"
                                  />
                                  <span
                                    className={`min-w-0 flex-1 truncate leading-snug text-[hsl(var(--foreground))] ${SIDEBAR_HISTORY_ITEM_TEXT_CLASS}`}
                                  >
                                    {label}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    beginEditTitle(session)
                                  }}
                                  className="shrink-0 rounded-md p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                                  aria-label="修改对话名称"
                                  title="修改名称"
                                >
                                  <Pencil size={13} aria-hidden="true" />
                                </button>
                              </div>
                            )}
                            <div
                              className={`mt-1 flex items-center gap-1.5 pl-5 text-[hsl(var(--muted-foreground))] ${SIDEBAR_SECONDARY_TEXT_CLASS}`}
                            >
                              <span
                                className={cn("inline-block h-1.5 w-1.5 rounded-full", statusMeta.dotClass)}
                                aria-hidden="true"
                              />
                              <span>{relativeTime}</span>
                            </div>
                          </div>
                        )
                      })}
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

      <div className="rounded-lg bg-sidebar-item-active px-3 py-2">
        <div className="flex items-center gap-2.5">
          {user?.avatar_url ? (
            <img
              src={user.avatar_url}
              alt={username}
              className="h-8 w-8 shrink-0 rounded-full object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
              {userInitial}
            </div>
          )}
          <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-[hsl(var(--foreground))]">
            {username}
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
