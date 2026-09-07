import { chatProjectsApi, sessionsApi, useAuthStore, useSessionStore } from "@/agent"
import { useQueryClient } from "@tanstack/react-query"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { Folder, MessageSquarePlus, Plus, Settings, ShieldCheck, X } from "lucide-react"
import { useNavTabs } from "@/lib/nav-tabs"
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
import { CreateChatProjectDialog } from "../chat-projects/create-chat-project"

const DRAWER_SESSION_PAGE_SIZE = 30

interface MobileSessionDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function MobileSessionDrawer({ open, onOpenChange }: MobileSessionDrawerProps) {
  const user = useAuthStore((state) => state.user)
  const navTabs = useNavTabs()
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const [movingSessionIds, setMovingSessionIds] = useState<Set<string>>(new Set())
  const { data: chatProjects = [], isPending: projectsPending, isError: projectsError, refetch: refetchProjects } = useQuery({
    queryKey: ["chat-projects"],
    queryFn: chatProjectsApi.listChatProjects,
    enabled: Boolean(user) && open,
  })
  const { ref: loadMoreRef, inView } = useInView({ root: scrollRoot, rootMargin: "120px 0px" })

  const { data, isPending, isError, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useInfiniteQuery({
    queryKey: ["sessions", "mobile-drawer", user?.id ?? "anonymous"],
    queryFn: ({ pageParam }) =>
      sessionsApi.listSessionsPaginated({
        limit: DRAWER_SESSION_PAGE_SIZE,
        offset: pageParam,
        template_id_prefix: "default",
        chat_project_id: "none",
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

          {navTabs.map(({ id, name, Icon, href, openMode }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                if (openMode === "window") {
                  window.open(href, "_blank", "noopener,noreferrer")
                  onOpenChange(false)
                } else {
                  go(href)
                }
              }}
              className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 text-[13px] font-medium text-[hsl(var(--foreground))]"
            >
              <Icon size={14} />
              {name}
            </button>
          ))}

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

          <div className="mt-3 max-h-48 overflow-y-auto px-3">
            <div className="flex items-center justify-between px-1 pb-1 text-xs font-medium text-[hsl(var(--muted-foreground))]"><span>项目</span><button type="button" aria-label="新建项目" title="新建项目" className="rounded p-1" onClick={() => setCreateProjectOpen(true)}><Plus size={14} /></button></div>
            {projectsPending ? <p className="px-1 py-1 text-xs text-[hsl(var(--muted-foreground))]">加载项目中…</p> : projectsError ? (
              <div className="px-1 py-1 text-xs text-[hsl(var(--muted-foreground))]"><p>项目加载失败</p><button type="button" onClick={() => void refetchProjects()} className="mt-1 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-[hsl(var(--foreground))]">重试</button></div>
            ) : chatProjects.length ? chatProjects.map((project) => (
              <button key={project.id} type="button" onClick={() => go(`/chat/projects/${project.id}`)} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] text-[hsl(var(--foreground))] active:bg-[hsl(var(--accent))]">
                <Folder size={14} className="shrink-0" /><span className="min-w-0 flex-1 truncate">{project.name}</span><span className="text-[11px] text-[hsl(var(--muted-foreground))]">{project.session_count}</span>
              </button>
            )) : <p className="px-1 py-1 text-xs text-[hsl(var(--muted-foreground))]">暂无项目</p>}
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
                    <select aria-label="移动对话" defaultValue="" disabled={movingSessionIds.has(session.id)} onChange={async (event) => { const target = event.target.value; if (!target || movingSessionIds.has(session.id)) return; setMovingSessionIds((current) => new Set(current).add(session.id)); try { await sessionsApi.updateSession(session.id, { chat_project_id: target }); useSessionStore.getState().patchSession(session.id, { chat_project_id: target }); await queryClient.invalidateQueries({ queryKey: ["sessions"] }); await queryClient.invalidateQueries({ queryKey: ["chat-projects"] }) } catch (error) { window.alert(`移动失败：${error instanceof Error ? error.message : "请稍后再试"}`) } finally { event.target.value = ""; setMovingSessionIds((current) => { const next = new Set(current); next.delete(session.id); return next }) } }} className="max-w-20 bg-transparent text-[11px] text-[hsl(var(--muted-foreground))]"><option value="">移动</option>{chatProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select>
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
      <CreateChatProjectDialog
        open={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
        onCreated={async () => {
          await refetchProjects()
        }}
      />
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
      />
    </>
  )
}
