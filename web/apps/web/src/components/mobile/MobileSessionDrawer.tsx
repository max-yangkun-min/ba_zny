import { sessionsApi, useAuthStore, useSessionStore } from "@/agent"
import { useInfiniteQuery } from "@tanstack/react-query"
import { CalendarClock, Code2, MessageSquarePlus, Settings, ShieldCheck, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Dialog as DialogPrimitive } from "radix-ui"
import { useLocation } from "wouter"
import {
  filterSessionsBySelectedSolution,
  getSessionRoute,
  groupSessionsByTime,
} from "../session/session-list-utils"
import { SettingsDialog } from "../settings/SettingsDialog"
import { useRenderModeStore } from "@/stores/render-mode-store"

const DRAWER_SESSION_PAGE_SIZE = 30

interface MobileSessionDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function MobileSessionDrawer({ open, onOpenChange }: MobileSessionDrawerProps) {
  const user = useAuthStore((state) => state.user)
  const lite = useRenderModeStore((state) => state.renderMode === "lite")
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const sessionMemoryEnabled = useSessionStore((state) =>
    state.sessions.find((session) => session.id === state.activeSessionId)?.memory_enabled,
  )
  const [, navigate] = useLocation()
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const { ref: loadMoreRef, inView } = useInView({ root: scrollRoot, rootMargin: "120px 0px" })

  const { data, isPending, isError, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useInfiniteQuery({
    queryKey: ["sessions", "mobile-drawer", user?.id ?? "anonymous"],
    queryFn: ({ pageParam }) =>
      sessionsApi.listSessionsPaginated({
        limit: DRAWER_SESSION_PAGE_SIZE,
        offset: pageParam,
        template_id_prefix: "default",
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((total, page) => total + page.items.length, 0)
      return loaded < lastPage.total ? loaded : undefined
    },
    enabled: Boolean(user) && open,
  })

  useEffect(() => {
    if (inView && hasNextPage && !isFetchingNextPage) {
      void fetchNextPage()
    }
  }, [inView, hasNextPage, isFetchingNextPage, fetchNextPage])

  const groups = useMemo(() => {
    const items = data?.pages.flatMap((page) => page.items) ?? []
    return groupSessionsByTime(filterSessionsBySelectedSolution(items, null), {
      includePinned: true,
    })
  }, [data?.pages])

  const go = (path: string) => {
    onOpenChange(false)
    // 延后一帧再导航：先让抽屉关闭动画绘制出来。否则会话首次加载较重，
    // 会在同一任务里阻塞主线程，抽屉迟迟不关，用户以为卡住。
    requestAnimationFrame(() => navigate(path))
  }

  return (
    <>
      <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 transition-opacity duration-200 data-[state=closed]:opacity-0 data-[state=open]:opacity-100" />
          <DialogPrimitive.Content
          className="fixed inset-y-0 left-0 z-50 flex w-[84vw] max-w-[320px] flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)] transition-transform duration-200 data-[state=closed]:-translate-x-full data-[state=open]:translate-x-0"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <DialogPrimitive.Title className="sr-only">历史对话</DialogPrimitive.Title>
          <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
            <span className="text-[13px] font-medium text-[hsl(var(--foreground))]">历史对话</span>
            <div className="flex items-center">
              <button
                type="button"
                aria-label="设置"
                onClick={() => {
                  onOpenChange(false)
                  setSettingsOpen(true)
                }}
                className="grid h-11 w-11 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
              >
                <Settings size={16} />
              </button>
              <DialogPrimitive.Close
                aria-label="关闭"
                className="grid h-11 w-11 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
              >
                <X size={16} />
              </DialogPrimitive.Close>
            </div>
          </div>

          <button
            type="button"
            onClick={() => go("/")}
            className="mx-3 mt-3 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium text-[hsl(var(--foreground))]"
          >
            <MessageSquarePlus size={14} />
            新建对话
          </button>

          {!lite ? (
            <button
              type="button"
              onClick={() => go("/projects")}
              className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium text-[hsl(var(--foreground))]"
            >
              <Code2 size={14} />
              软件工厂
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => go("/scheduled")}
            className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium text-[hsl(var(--foreground))]"
          >
            <CalendarClock size={14} />
            定时任务
          </button>

          {user?.is_admin ? (
            <button
              type="button"
              onClick={() => go("/admin")}
              className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium text-[hsl(var(--foreground))]"
            >
              <ShieldCheck size={14} />
              <span>管理员配置</span>
              <span className="ml-auto rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
                仅管理员可见
              </span>
            </button>
          ) : null}

          <div ref={setScrollRoot} className="mt-3 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
            {isPending && (
              <p className="px-1 py-4 text-xs text-[hsl(var(--muted-foreground))]">加载中…</p>
            )}
            {/* 请求失败（重试用尽后）与"确实没有历史"要区分开：否则一次网络抖动会把
                整个历史导航显示成"还没有对话记录"，用户会以为记录丢了。 */}
            {isError && (
              <div className="px-1 py-4 text-xs text-[hsl(var(--muted-foreground))]">
                <p>加载失败，请检查网络</p>
                <button
                  type="button"
                  onClick={() => void refetch()}
                  className="mt-2 rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
                >
                  重试
                </button>
              </div>
            )}
            {!isPending && !isError && groups.length === 0 && (
              <p className="px-1 py-4 text-xs text-[hsl(var(--muted-foreground))]">
                还没有对话记录
              </p>
            )}
            {groups.map((group) => (
              <section key={group.key} className="mb-4">
                <h2 className="px-1 pb-1 text-xs text-[hsl(var(--muted-foreground))]">
                  {group.label}
                </h2>
                {group.sessions.map((session) => (
                  <button
                    key={session.id}
                    type="button"
                    onClick={() => go(getSessionRoute(session))}
                    className="flex min-h-11 w-full items-center rounded-lg px-2 text-left text-[13px] text-[hsl(var(--foreground))] active:bg-[hsl(var(--accent))]"
                  >
                    <span className="truncate">{session.intent?.trim() || "新会话"}</span>
                  </button>
                ))}
              </section>
            ))}
            {/* 触底哨兵：进入视口即拉下一页，让 30 条以上的历史也能翻到 */}
            {hasNextPage && (
              <div ref={loadMoreRef} className="py-3 text-center text-xs text-[hsl(var(--muted-foreground))]">
                {isFetchingNextPage ? "加载中…" : ""}
              </div>
            )}
          </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        sessionId={activeSessionId}
        sessionMemoryEnabled={sessionMemoryEnabled}
      />
    </>
  )
}
