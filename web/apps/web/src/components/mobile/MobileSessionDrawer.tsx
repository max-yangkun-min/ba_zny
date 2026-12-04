import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { openRechargeDialog, useRechargeAvailable } from "@/components/recharge/recharge-dialog-store"
import type { SessionInfo } from "@/agent"
import { useCopy } from "@/agent/lib/pack-copy"
import { sessionListQueryOptions } from "@/lib/session-list-query"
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
import { ChevronDown, Folder, FolderOpen, Loader2, LogIn, LogOut, MessageSquarePlus, MessageSquareWarning, Plus, Settings, ShieldCheck, UserRound, X, Wallet } from "lucide-react"
import { queryKeys } from "@/lib/query-keys"
import { usePackAction } from "@/agent/hooks/use-pack-action"
import { useNavEntries } from "@/hooks/use-nav-entries"
import type { ResolvedNavTab } from "@/lib/nav-tabs"
import { useEffect, useMemo, useState } from "react"
import { useInView } from "react-intersection-observer"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@blade-hq/ui/composites/sheet"
import { MOBILE_SHEET_OVERLAY_CLASS } from "./mobile-sheet"
import { toast } from "sonner"
import { useLocation } from "wouter"
import {
  filterSessionsBySelectedSolution,
  getSessionRoute,
  getSessionTitleWithoutInternalId,
  groupSessionsByTime,
  groupFlatSessions,
  mergeActivitySessionPages,
  sortPersonalAgentSessions,
  withCurrentSession,
} from "../session/session-list-utils"
import { MiniappSessionSection, splitMiniappSessions } from "../session/miniapp-session-groups"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { NewConversationMenu } from "../layout/NewConversationMenu"
import { useAccountMenuActions } from "../layout/use-account-menu-actions"
import { useSettingsDialog } from "../settings/settings-dialog-store"
import { CreateChatGroupDialog } from "../chat-groups/create-chat-group"
import { createSessionInGroupAndEnter } from "../home/use-create-session"

import { getSidebarView, useSidebarViewStore } from "@/stores/sidebar-view-store"

const DRAWER_SESSION_PAGE_SIZE = 30

interface MobileSessionDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * 抽屉标题栏里的当前用户标识。
 *
 * 抽屉最宽 320px，标题和两个图标已占去大半，所以名字限制最大宽度并省略，
 * 没有头像时退化为首字母圆形色块。
 */
function UserBadge({ user }: { user: { display_name?: string | null; username?: string; avatar_url?: string | null } | null }) {
  const name = user ? user.display_name || user.username || "未知用户" : "未登录"
  const initial = user ? name.trim().slice(0, 1).toUpperCase() : "?" 

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {user?.avatar_url ? (
        <img
          src={user.avatar_url}
          alt={name}
          className="h-6 w-6 shrink-0 rounded-full object-cover"
        />
      ) : (
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-primary/10 text-[11px] font-medium text-primary">
          {initial}
        </span>
      )}
      <span className="max-w-[64px] truncate text-[11px] text-muted-foreground">{name}</span>
    </div>
  )
}

export function MobileSessionDrawer({ open, onOpenChange }: MobileSessionDrawerProps) {
  const newChatLabel = useCopy("sidebar.new_chat")
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const currentSession = useSessionDetail(activeSessionId)
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const savedView = useSidebarViewStore((state) => state.views[user?.id ?? "anonymous"])
  const groupsEnabled = useChatGroupsEnabled()
  const view = savedView ?? getSidebarView(user?.id ?? "anonymous")
  const showSdk = view.showSdk
  const activity = !groupsEnabled && view.display === "flat"
  const toggleDisplay = () => useSidebarViewStore.getState().update(user?.id ?? "anonymous", {
    display: activity ? "time" : "flat",
  })
  const navEntries = useNavEntries()
  const runPackAction = usePackAction()
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const { openSettings } = useSettingsDialog()
  const { openProfile, openFeedback, profileDialog } = useAccountMenuActions(() => onOpenChange(false))
  const rechargeAvailable = useRechargeAvailable()
  const [creatingGroupId, setCreatingGroupId] = useState<string | null>(null)
  const [createGroupOpen, setCreateGroupOpen] = useState(false)
  const [expandedTopics, setExpandedTopics] = useState<Set<string>>(new Set())
  const [movingSessionIds, setMovingSessionIds] = useState<Set<string>>(new Set())
  const { data: chatGroupsData = [], isPending: groupsPending, isError: groupsError, refetch: refetchGroups } = useQuery({
    queryKey: ["chat-groups"],
    refetchOnWindowFocus: true,
    queryFn: chatGroupsApi.listChatGroups,
    enabled: groupsEnabled && Boolean(user) && open,
  })
  const chatGroups = (groupsEnabled ? chatGroupsData : []).filter((group) => showSdk || group.initiator !== "sdk")
  const { ref: loadMoreRef, inView } = useInView({ root: scrollRoot, rootMargin: "120px 0px" })

  const { data, isPending, isError, refetch, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useInfiniteQuery({
    ...sessionListQueryOptions,
    queryKey: ["sessions", "mobile-drawer", user?.id ?? "anonymous", "all-topics", ...(activity ? ["activity"] : [])],
    queryFn: async ({ pageParam }) =>
      reconcileSidebarSessionPage(sessionsApi.listSessionsPaginated({
        limit: DRAWER_SESSION_PAGE_SIZE,
        offset: pageParam,
        solution_registry_id: "general_chat",
        ...(activity ? { sort: "activity" } as const : {}),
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

  const miniapps = usePackProfileStore((state) => state.profile?.miniapps)
  const { groups, miniappGroups } = useMemo(() => {
    const items = activity
      ? mergeActivitySessionPages(data?.pages ?? [])
      : withCurrentSession(data?.pages.flatMap((page) => page.items) ?? [], currentSession)
    const visible = filterSessionsBySelectedSolution(items, null).filter((session) => showSdk || session.initiator !== "sdk")
    const { regular, miniappGroups } = splitMiniappSessions(visible, miniapps)
    return { groups: activity ? groupFlatSessions(regular) : groupSessionsByTime(regular, { includePinned: true }), miniappGroups }
  }, [data?.pages, showSdk, currentSession, miniapps, activity])

  const go = (path: string) => {
    onOpenChange(false)
    requestAnimationFrame(() => navigate(path))
  }

  const moveSessionToGroup = async (sessionId: string, target: string) => {
    if (movingSessionIds.has(sessionId)) return
    setMovingSessionIds((current) => new Set(current).add(sessionId))
    try {
      const updated = await sessionsApi.updateSession(sessionId, { chat_group_id: target })
      patchSessionCaches(sessionId, updated)
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
    } catch (error) {
      toast.error(`移动失败：${error instanceof Error ? error.message : "请稍后再试"}`)
    } finally {
      setMovingSessionIds((current) => {
        const next = new Set(current)
        next.delete(sessionId)
        return next
      })
    }
  }

  const openNavTab = (tab: ResolvedNavTab) => {
    if (tab.component) {
      onOpenChange(false)
      void runPackAction(tab.component)
      return
    }
    if (tab.openMode === "window") {
      window.open(tab.href, "_blank", "noopener,noreferrer")
      onOpenChange(false)
      return
    }
    go(tab.href)
  }

  const renderSession = (session: SessionInfo) => {
    const topicName = chatGroups.find((topic) => topic.id === session.chat_group_id)?.name
    return <div key={session.id} className="flex min-h-11 items-center gap-1 rounded-lg px-2 active:bg-accent">
      <button type="button" onClick={() => go(getSessionRoute(session))} className="min-w-0 flex-1 truncate text-left text-[13px] text-foreground"><span className="block truncate">{getSessionTitleWithoutInternalId(session, "新会话")}</span>{topicName ? <span className="block truncate text-[11px] text-muted-foreground">{topicName}</span> : null}</button>
      {groupsEnabled && <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="移动对话"
          disabled={movingSessionIds.has(session.id)}
          className="inline-flex max-w-20 shrink-0 items-center gap-0.5 bg-transparent text-[11px] text-muted-foreground disabled:opacity-50"
        >
          <span className="truncate">移动</span>
          <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto max-w-[60vw]">
          {chatGroups.map((group) => (
            <DropdownMenuItem
              key={group.id}
              onSelect={() => void moveSessionToGroup(session.id, group.id)}
              className="text-[13px]"
            >
              <span className="truncate">{group.name}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>}
    </div>
  }

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          overlayClassName={MOBILE_SHEET_OVERLAY_CLASS}
          side="left"
          showCloseButton={false}
          className="max-w-[320px] gap-0 border-border bg-card text-base text-foreground shadow-[var(--swf-shadow-overlay)] data-[side=left]:w-[84vw] data-[side=left]:sm:max-w-[320px]"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <SheetTitle className="sr-only">历史对话</SheetTitle>
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <span className="text-[13px] font-medium text-foreground">历史对话</span>
            <div className="flex items-center">
              {/* 匿名会话下 user 为空，但仍要占住这个位置：给出「未登录」占位，
                  让用户知道自己当前身份，且随时能登录取回个人数据。 */}
              <div className="mr-1 flex items-center gap-1.5">
                <UserBadge user={user} />
                <button
                  type="button"
                  aria-label={user ? "切换用户" : "登录"}
                  title={user ? "切换用户" : "登录"}
                  onClick={() => {
                    onOpenChange(false)
                    if (user) {
                      logout()
                    } else {
                      navigate("/login")
                    }
                  }}
                  className="grid h-9 w-9 place-items-center rounded-lg text-muted-foreground active:bg-accent"
                >
                  {user ? <LogOut size={15} /> : <LogIn size={15} />}
                </button>
              </div>
              <button
                type="button"
                aria-label="设置"
                onClick={() => {
                  onOpenChange(false)
                  openSettings()
                }}
                className="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground"
              >
                <Settings size={16} />
              </button>
              {rechargeAvailable && (
                <button type="button" aria-label="余额充值" title="余额充值"
                  className="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground active:bg-accent"
                  onClick={() => {
                    onOpenChange(false)
                    openRechargeDialog()
                  }}>
                  <Wallet size={16} aria-hidden="true" />
                </button>
              )}
              <SheetClose
                aria-label="关闭"
                className="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground"
              >
                <X size={16} />
              </SheetClose>
            </div>
          </div>

          <div className="flex gap-2 border-b border-border px-3 py-1 text-sm">
            {user && <button type="button" className="flex min-h-10 items-center gap-1.5 rounded-md px-2 active:bg-accent" onClick={openProfile}>
              <UserRound size={15} aria-hidden="true" /> 我的资料
            </button>}
            <button type="button" className="flex min-h-10 items-center gap-1.5 rounded-md px-2 active:bg-accent" onClick={openFeedback}>
              <MessageSquareWarning size={15} aria-hidden="true" /> 意见反馈
            </button>
          </div>

          <div className="mx-3 mt-3 flex min-h-11 items-stretch rounded-lg border border-border text-foreground">
            <button type="button" onClick={() => go("/")} className="flex min-w-0 flex-1 items-center gap-2 px-3 text-[13px] font-medium">
              <MessageSquarePlus size={14} aria-hidden="true" />
              {newChatLabel}
            </button>
            <NewConversationMenu label={newChatLabel} onNewChat={() => go("/")}
              trigger={<button type="button" aria-label="新建对话选项"
                className="grid w-11 shrink-0 place-items-center border-l border-border active:bg-accent">
                <ChevronDown size={16} aria-hidden="true" />
              </button>}
            />
          </div>

          {navEntries.map((entry) =>
            "tabs" in entry ? (
              <div
                key={entry.id}
                className="mx-3 mt-2 rounded-lg border border-border p-1"
              >
                <div className="flex items-center gap-2 px-2 py-1.5 text-[13px] font-medium text-foreground">
                  <entry.Icon size={14} />
                  {entry.name}
                </div>
                {entry.tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => openNavTab(tab)}
                    className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-foreground active:bg-accent"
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
                className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 text-[13px] font-medium text-foreground"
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
              className="mx-3 mt-2 flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 text-[13px] font-medium text-foreground"
            >
              <ShieldCheck size={14} />
              <span>运营中心</span>
              <span className="ml-auto rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                仅管理员可见
              </span>
            </button>
          ) : null}

          {groupsEnabled && <div className="mt-3 max-h-48 overflow-y-auto px-3">
            <div className="flex items-center justify-between px-1 pb-1 text-xs font-medium text-muted-foreground"><span>工作空间</span><button type="button" aria-label="新建工作空间" title="新建工作空间" className="rounded p-1" onClick={() => setCreateGroupOpen(true)}><Plus size={14} /></button></div>
            {groupsPending ? <p className="px-1 py-1 text-xs text-muted-foreground">加载工作空间中…</p> : groupsError ? (
              <div className="px-1 py-1 text-xs text-muted-foreground"><p>工作空间加载失败</p><button type="button" onClick={() => void refetchGroups()} className="mt-1 rounded-md border border-border px-2 py-1 text-foreground">重试</button></div>
            ) : chatGroups.length ? chatGroups.map((group) => (
              <div key={group.id}>
              <div className="flex min-h-11 items-center gap-1 rounded-lg px-2 active:bg-accent">
                <button type="button" aria-label={`${expandedTopics.has(group.id) ? "收起" : "展开"}工作空间 ${group.name}`} aria-expanded={expandedTopics.has(group.id)} className="rounded p-1 text-foreground/85" onClick={() => setExpandedTopics((current) => { const next = new Set(current); if (next.has(group.id)) next.delete(group.id); else next.add(group.id); return next })}>{expandedTopics.has(group.id) ? <FolderOpen size={15} className="shrink-0" /> : <Folder size={15} className="shrink-0" />}</button>
                <button type="button" onClick={() => go(`/chat/groups/${group.id}`)} className="flex min-w-0 flex-1 items-center gap-2 py-3 text-left text-[13px] text-foreground">
                  <span className="min-w-0 flex-1 truncate">{group.name}</span><span className="text-[11px] text-muted-foreground">{group.member_count} 人</span>
                </button>
                <button
                  type="button"
                  aria-label={`在工作空间 ${group.name} 中新建会话`}
                  title="在此工作空间新建会话"
                  disabled={creatingGroupId !== null}
                  onClick={() => {
                    if (creatingGroupId) return
                    setCreatingGroupId(group.id)
                    void createSessionInGroupAndEnter(group.id, (sessionId) => {
                      onOpenChange(false)
                      navigate(`/chat/${sessionId}`)
                    })
                      .catch((error) => toast.error(`新建会话失败：${error instanceof Error ? error.message : "请稍后再试"}`))
                      .finally(() => setCreatingGroupId(null))
                  }}
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted-foreground disabled:opacity-60"
                >
                  {creatingGroupId === group.id ? <Loader2 size={16} className="animate-spin" /> : <MessageSquarePlus size={16} />}
                </button>
              </div>
              {expandedTopics.has(group.id) ? <MobileTopicSessions groupId={group.id} userId={user?.id || ""} showSdk={showSdk} onNavigate={go} /> : null}
              </div>
            )) : <p className="px-1 py-1 text-xs text-muted-foreground">暂无工作空间</p>}
          </div>}

          <div ref={setScrollRoot} className="mt-3 min-h-0 flex-1 overflow-y-auto px-3 pb-3">
            <div className="flex items-center justify-between px-1 pb-2 text-xs font-medium text-muted-foreground">
              <span>最近</span>
              {!groupsEnabled && <button type="button" className="rounded px-2 py-1 hover:bg-accent" onClick={toggleDisplay}>{activity ? "按时间" : "平铺"}</button>}
            </div>
            {isPending && (
              <p className="px-1 py-4 text-xs text-muted-foreground">加载中…</p>
            )}
            {isError && (
              <div className="px-1 py-4 text-xs text-muted-foreground">
                <p>加载失败，请检查网络</p>
                <button
                  type="button"
                  onClick={() => void refetch()}
                  className="mt-2 rounded-md border border-border px-3 py-1 text-foreground"
                >
                  重试
                </button>
              </div>
            )}
            {!isPending && !isError && groups.length === 0 && miniappGroups.length === 0 && (
              <p className="px-1 py-4 text-xs text-muted-foreground">
                还没有对话记录
              </p>
            )}
            {miniappGroups.map((group) => <MiniappSessionSection key={`${user?.id}:${group.app.name}`} group={group} userId={user?.id ?? ""} renderSession={renderSession} />)}
            {groups.map((group) => (
              <section key={group.key} className="mb-4">
                {group.label && <h2 className="px-1 pb-1 text-xs text-muted-foreground">{group.label}</h2>}
                {group.sessions.map(renderSession)}
              </section>
            ))}
            {hasNextPage && (
              <div ref={loadMoreRef} className="py-3 text-center text-xs text-muted-foreground">
                {isFetchingNextPage ? "加载中…" : ""}
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>
      {profileDialog}
      <CreateChatGroupDialog
        open={groupsEnabled && createGroupOpen}
        onOpenChange={setCreateGroupOpen}
        onCreated={async () => {
          await refetchGroups()
        }}
      />
    </>
  )
}

function MobileTopicSessions({ groupId, userId, showSdk, onNavigate }: { groupId: string; userId: string; showSdk: boolean; onNavigate: (path: string) => void }) {
  const query = useInfiniteQuery({
    ...sessionListQueryOptions,
    queryKey: [...queryKeys.chatGroups.sessions(groupId), "mobile", userId],
    queryFn: ({ pageParam }) => reconcileSidebarSessionPage(sessionsApi.listSessionsPaginated({ chat_group_id: groupId, limit: 30, offset: pageParam })),
    initialPageParam: 0,
    getNextPageParam: (page, pages) => { const count = pages.reduce((total, item) => total + item.items.length, 0); return count < page.total ? count : undefined },
    enabled: Boolean(userId),
  })
  return <div className="ml-6 border-l border-border pl-2 text-xs">
    {query.isPending ? <p className="py-2 text-muted-foreground">加载会话中…</p> : query.isError ? <button type="button" className="py-2" onClick={() => void query.refetch()}>加载失败，重试</button> : sortPersonalAgentSessions(query.data.pages.flatMap((page) => page.items).filter((session) => !session.pack && (showSdk || session.initiator !== "sdk"))).map((session) => <button key={session.id} type="button" className="block w-full truncate rounded px-2 py-2 text-left active:bg-accent" onClick={() => onNavigate(getSessionRoute(session))}>{getSessionTitleWithoutInternalId(session, "新会话")}</button>)}
    {query.data?.pages[0].total === 0 ? <p className="py-2 text-muted-foreground">暂无会话</p> : null}
    {query.hasNextPage ? <button type="button" className="py-2" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? "加载中…" : "加载更多"}</button> : null}
  </div>
}
