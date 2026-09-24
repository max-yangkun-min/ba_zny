import {
  chatGroupsApi,
  patchSessionCaches,
  reconcileSidebarSessionPage,
  sessionsApi,
  useAuthStore,
  useSessionDetail,
  useSessionStore,
} from "@/agent"
import { useQueryClient } from "@tanstack/react-query"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { Folder, Loader2, MessageSquarePlus, Plus, Settings, ShieldCheck, X } from "lucide-react"
import { useNavEntries, type ResolvedNavTab } from "@/lib/nav-tabs"
import { useEffect, useMemo, useState } from "react"
import { useInView } from "react-intersection-observer"
import { Dialog as DialogPrimitive } from "radix-ui"
import { toast } from "sonner"
import { useLocation } from "wouter"
import {
  filterSessionsBySelectedSolution,
  getSessionRoute,
  groupSessionsByTime,
  withCurrentSession,
} from "../session/session-list-utils"
import { useSettingsDialog } from "../settings/settings-dialog-store"
import { CreateChatGroupDialog } from "../chat-groups/create-chat-group"
import { createSessionInGroupAndEnter } from "../home/use-create-session"

import { getSidebarView, useSidebarViewStore } from "@/stores/sidebar-view-store"

const DRAWER_SESSION_PAGE_SIZE = 30

interface MobileSessionDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function MobileSessionDrawer({ open, onOpenChange }: MobileSessionDrawerProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const currentSession = useSessionDetail(activeSessionId)
  const user = useAuthStore((state) => state.user)
  const savedView = useSidebarViewStore((state) => state.views[user?.id ?? "anonymous"])
  const showSdk = (savedView ?? getSidebarView(user?.id ?? "anonymous")).showSdk
  const navEntries = useNavEntries()
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const { openSettings } = useSettingsDialog()
  const [creatingGroupId, setCreatingGroupId] = useState<string | null>(null)
  const [createGroupOpen, setCreateGroupOpen] = useState(false)
  const [movingSessionIds, setMovingSessionIds] = useState<Set<string>>(new Set())
  const { data: chatGroupsData = [], isPending: groupsPending, isError: groupsError, refetch: refetchGroups } = useQuery({
    queryKey: ["chat-groups"],
    queryFn: chatGroupsApi.listChatGroups,
    enabled: Boolean(user) && open,
  })
  const chatGroups = chatGroupsData.filter((group) => showSdk || group.initiator !== "sdk")
  const { ref: loadMoreRef, inView } = useInView({ root: scrollRoot, rootMargin: "120px 0px" })

  const { data, isPending, isError, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useInfiniteQuery({
    queryKey: ["sessions", "mobile-drawer", user?.id ?? "anonymous"],
    queryFn: async ({ pageParam }) =>
      reconcileSidebarSessionPage(sessionsApi.listSessionsPaginated({
        limit: DRAWER_SESSION_PAGE_SIZE,
        offset: pageParam,
        template_id_prefix: "default",
        chat_group_id: "none",
      })),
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
    const items = withCurrentSession(
      data?.pages.flatMap((page) => page.items) ?? [],
      currentSession?.chat_group_id ? undefined : currentSession,
    )
    return groupSessionsByTime(filterSessionsBySelectedSolution(items, null).filter((session) => showSdk || session.initiator !== "sdk"), {
      includePinned: true,
    })
  }, [data?.pages, showSdk, currentSession])

  const go = (path: string) => {
    onOpenChange(false)
    // 延后一帧再导航：先让抽屉关闭动画绘制出来。否则会话首次加载较重，
    // 会在同一任务里阻塞主线程，抽屉迟迟不关，用户以为卡住。
    requestAnimationFrame(() => navigate(path))
  }

  // 窄屏没有悬停，二级菜单在这里落成缩进的一组行，动作和桌面一致。
  const openNavTab = (tab: ResolvedNavTab) => {
    if (tab.openMode === "window") {
      window.open(tab.href, "_blank", "noopener,noreferrer")
      onOpenChange(false)
      return
    }
    go(tab.href)
  }

  return (
    <>
      <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm transition-opacity duration-(--motion-duration-slow) data-[state=closed]:opacity-0 data-[state=open]:opacity-100" />
          <DialogPrimitive.Content
          className="fixed inset-y-0 left-0 z-50 flex w-[84vw] max-w-[320px] flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-slow) data-[state=closed]:-translate-x-full data-[state=open]:translate-x-0"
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
                  openSettings()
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

          {navEntries.map((entry) =>
            entry.kind === "store" ? (
              <div
                key={entry.id}
                className="mx-3 mt-2 rounded-lg border border-[hsl(var(--border))] p-1"
              >
                <div className="flex items-center gap-2 px-2 py-1.5 text-[13px] font-medium text-[hsl(var(--foreground))]">
                  <entry.Icon size={14} />
                  {entry.name}
                </div>
                {entry.tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => openNavTab(tab)}
                    className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-[hsl(var(--foreground))] active:bg-[hsl(var(--accent))]"
                  >
                    <tab.Icon size={14} />
                    {tab.name}
                  </button>
                ))}
              </div>
            ) : (
              <button
                key={entry.id}
                type="button"
                onClick={() => openNavTab(entry)}
                className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium text-[hsl(var(--foreground))]"
              >
                <entry.Icon size={14} />
                {entry.name}
              </button>
            ),
          )}

          {user?.is_admin ? (
            <button
              type="button"
              onClick={() => go("/admin")}
              className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium text-[hsl(var(--foreground))]"
            >
              <ShieldCheck size={14} />
              <span>运营中心</span>
              <span className="ml-auto rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
                仅管理员可见
              </span>
            </button>
          ) : null}

          <div className="mt-3 max-h-48 overflow-y-auto px-3">
            <div className="flex items-center justify-between px-1 pb-1 text-xs font-medium text-[hsl(var(--muted-foreground))]"><span>分组</span><button type="button" aria-label="新建分组" title="新建分组" className="rounded p-1" onClick={() => setCreateGroupOpen(true)}><Plus size={14} /></button></div>
            {groupsPending ? <p className="px-1 py-1 text-xs text-[hsl(var(--muted-foreground))]">加载分组中…</p> : groupsError ? (
              <div className="px-1 py-1 text-xs text-[hsl(var(--muted-foreground))]"><p>分组加载失败</p><button type="button" onClick={() => void refetchGroups()} className="mt-1 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-[hsl(var(--foreground))]">重试</button></div>
            ) : chatGroups.length ? chatGroups.map((group) => (
              <div key={group.id} className="flex min-h-11 items-center gap-1 rounded-lg px-2 active:bg-[hsl(var(--accent))]">
                <button type="button" onClick={() => go(`/chat/groups/${group.id}`)} className="flex min-w-0 flex-1 items-center gap-2 py-3 text-left text-[13px] text-[hsl(var(--foreground))]">
                  <Folder size={14} className="shrink-0" /><span className="min-w-0 flex-1 truncate">{group.name}</span><span className="text-[11px] text-[hsl(var(--muted-foreground))]">{group.session_count}</span>
                </button>
                {/* 跟桌面侧栏分组行同一个动作：在这个分组下开一个空会话并进去。 */}
                <button
                  type="button"
                  aria-label={`在分组 ${group.name} 中新建会话`}
                  title="在此分组新建会话"
                  disabled={creatingGroupId !== null}
                  onClick={() => {
                    if (creatingGroupId) return
                    setCreatingGroupId(group.id)
                    // 这里不用 go()：它的导航延到下一帧，而请求可能正好在这一帧
                    // 里结束——用户刚点的目的地会排在我们后面，被我们抢走。直接
                    // 关抽屉 + 导航，用户后来的选择永远排在后面、最终说了算。
                    void createSessionInGroupAndEnter(group.id, (sessionId) => {
                      onOpenChange(false)
                      navigate(`/chat/${sessionId}`)
                    })
                      .catch((error) => toast.error(`新建会话失败：${error instanceof Error ? error.message : "请稍后再试"}`))
                      .finally(() => setCreatingGroupId(null))
                  }}
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] disabled:opacity-60"
                >
                  {creatingGroupId === group.id ? <Loader2 size={16} className="animate-spin" /> : <MessageSquarePlus size={16} />}
                </button>
              </div>
            )) : <p className="px-1 py-1 text-xs text-[hsl(var(--muted-foreground))]">暂无分组</p>}
          </div>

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
                  <div key={session.id} className="flex min-h-11 items-center gap-1 rounded-lg px-2 active:bg-[hsl(var(--accent))]">
                    <button type="button" onClick={() => go(getSessionRoute(session))} className="min-w-0 flex-1 truncate text-left text-[13px] text-[hsl(var(--foreground))]">{session.intent?.trim() || "新会话"}</button>
                    <select aria-label="移动对话" defaultValue="" disabled={movingSessionIds.has(session.id)} onChange={async (event) => { const target = event.target.value; if (!target || movingSessionIds.has(session.id)) return; setMovingSessionIds((current) => new Set(current).add(session.id)); try { const updated = await sessionsApi.updateSession(session.id, { chat_group_id: target }); patchSessionCaches(session.id, updated); await queryClient.invalidateQueries({ queryKey: ["sessions"] }); await queryClient.invalidateQueries({ queryKey: ["chat-groups"] }) } catch (error) { window.alert(`移动失败：${error instanceof Error ? error.message : "请稍后再试"}`) } finally { event.target.value = ""; setMovingSessionIds((current) => { const next = new Set(current); next.delete(session.id); return next }) } }} className="max-w-20 bg-transparent text-[11px] text-[hsl(var(--muted-foreground))]"><option value="">移动</option>{chatGroups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</select>
                  </div>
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
      <CreateChatGroupDialog
        open={createGroupOpen}
        onOpenChange={setCreateGroupOpen}
        onCreated={async () => {
          await refetchGroups()
        }}
      />
    </>
  )
}
