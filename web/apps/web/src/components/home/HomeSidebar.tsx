import { sessionsApi, useAuthStore } from "@agent/core"
import { useInfiniteQuery } from "@tanstack/react-query"
import {
  Loader2,
  LogOut,
  MessageCircle,
  MessageSquare,
  PanelLeftClose,
  WandSparkles,
  Zap,
} from "lucide-react"
import { useEffect, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"

const SESSION_PAGE_SIZE = 20

function getSessionLabel(intent: string | null | undefined, sessionId: string) {
  const normalized = intent?.trim()
  return normalized ? normalized : sessionId.slice(0, 8)
}

export function HomeSidebar() {
  const user = useAuthStore((state) => state.user)
  const [location, navigate] = useLocation()
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const { ref: loadMoreRef, inView } = useInView({
    root: scrollRoot,
    rootMargin: "120px 0px",
  })

  const { data, isError, isFetchingNextPage, isPending, hasNextPage, fetchNextPage } =
    useInfiniteQuery({
      queryKey: ["sessions", "home-sidebar", user?.id ?? "anonymous"],
      queryFn: ({ pageParam }) =>
        sessionsApi.listSessionsPaginated({
          limit: SESSION_PAGE_SIZE,
          offset: pageParam,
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
  const sessions = data?.pages.flatMap((page) => page.items) ?? []

  return (
    <aside className="flex h-full w-[240px] shrink-0 flex-col border-r border-[#1F1F1F] bg-[#1A1A1A] px-4 py-5">
      <div className="flex items-center justify-between pb-4">
        <Link href="/chat" className="flex items-center gap-2.5 text-white">
          <Zap size={22} className="text-[#A855F7]" aria-hidden="true" />
          <span className="text-lg font-semibold tracking-tight">Blade</span>
        </Link>
        <span className="text-[#71717A]" aria-hidden="true">
          <PanelLeftClose size={18} />
        </span>
      </div>

      <nav className="border-t border-[#1F1F1F] pt-3">
        <div className="space-y-0.5">
          <Link
            href="/chat"
            className={`flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors ${
              location === "/chat"
                ? "bg-[#252525] text-white"
                : "text-[#A1A1AA] hover:bg-[#202020] hover:text-white"
            }`}
            aria-current={location === "/chat" ? "page" : undefined}
          >
            <MessageSquare size={18} aria-hidden="true" />
            <span className="font-medium">对话</span>
          </Link>

          <Link
            href="/studio/skill-editor"
            className={`flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors ${
              location === "/studio/skill-editor"
                ? "bg-[#252525] text-white"
                : "text-[#A1A1AA] hover:bg-[#202020] hover:text-white"
            }`}
            aria-current={location === "/studio/skill-editor" ? "page" : undefined}
          >
            <WandSparkles size={18} aria-hidden="true" />
            <span>创建技能</span>
          </Link>
        </div>
      </nav>

      <section className="flex min-h-0 flex-1 flex-col pt-6">
        <div className="px-1 text-[12px] font-semibold tracking-[0.04em] text-[#71717A]">历史记录</div>

        <div ref={setScrollRoot} className="mt-2 min-h-0 flex-1 overflow-y-auto pr-1">
          {isPending ? (
            <div className="space-y-1">
              {Array.from({ length: 5 }).map((_, index) => (
                <div
                  key={`history-skeleton-${index}`}
                  className="flex items-center gap-2 rounded-md px-2 py-2 animate-pulse"
                  aria-hidden="true"
                >
                  <div className="h-4 w-4 shrink-0 rounded-full bg-[#252525]" />
                  <div className="h-3 flex-1 rounded bg-[#252525]" />
                </div>
              ))}
            </div>
          ) : isError ? (
            <div className="px-2 py-2 text-[13px] text-[#71717A]">历史记录加载失败</div>
          ) : sessions.length > 0 ? (
            <div className="space-y-1">
              {sessions.map((session) => {
              const label = getSessionLabel(session.intent, session.id)
              return (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => void navigate(`/chat/${session.id}`)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-[#A1A1AA] transition-colors hover:bg-[#202020] hover:text-white"
                  title={label}
                >
                  <MessageCircle size={14} className="shrink-0 text-[#71717A]" aria-hidden="true" />
                  <span className="min-w-0 truncate text-[13px]">{label}</span>
                </button>
              )
              })}
              {hasNextPage ? <div ref={loadMoreRef} className="h-1" aria-hidden="true" /> : null}
              {isFetchingNextPage ? (
                <div className="flex items-center justify-center py-3 text-[#71717A]">
                  <Loader2 size={14} className="animate-spin" />
                </div>
              ) : null}
            </div>
          ) : (
            <div className="px-2 py-2 text-[13px] text-[#71717A]">暂无历史会话</div>
          )}
        </div>
      </section>

      <div className="rounded-lg bg-[#252525] px-3 py-2">
        <div className="flex items-center gap-2.5">
          {user?.avatar_url ? (
            <img
              src={user.avatar_url}
              alt={username}
              className="h-8 w-8 shrink-0 rounded-full object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#A855F7] text-xs font-semibold text-white">
              {userInitial}
            </div>
          )}
          <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-white">{username}</div>
          <button
            type="button"
            onClick={() => useAuthStore.getState().logout()}
            className="shrink-0 rounded-md p-1.5 text-[#71717A] transition-colors hover:bg-[#303030] hover:text-white"
            title="退出登录"
          >
            <LogOut size={14} />
          </button>
        </div>
      </div>
    </aside>
  )
}
