import { cn, isMacPlatform } from "@/lib/utils"
import {
  type SessionInfo,
  sessionsApi,
  chatGroupsApi,
  chatGroupSidebarSessionsQueryKey,
  useAuthStore,
  useSessionStore,
} from "@/agent"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  Import,
  ListTodo,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  Pin,
  Search,
  ShieldCheck,
  Folder,
  Plus,
} from "lucide-react"
import { useNavEntries } from "@/lib/nav-tabs"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import { toast } from "sonner"
import { SidebarBrandMark } from "../layout/SidebarBrandMark"
import {
  filterSessionsBySelectedSolution,
  groupSessionsByTime,
} from "../session/session-list-utils"
import { SessionSearchDialog } from "../session/SessionSearchDialog"
import { useSessionImport } from "../session/useSessionImport"
import { HomeSessionItem } from "../home/HomeSessionItem"
import { createSessionInGroupAndEnter } from "../home/use-create-session"
import { SidebarUserFooter } from "./SidebarUserFooter"
import { StoreNavGroup } from "./StoreNavGroup"
import { BrandLogos } from "./BrandLogos"
import type { SidebarMode } from "./UnifiedShell"
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover"
import { CreateChatGroupDialog } from "../chat-groups/create-chat-group"
import {
  readExpandedGroupIds,
  SESSION_DRAG_TYPE,
  writeExpandedGroupIds,
  getBrowserLocalStorage,
} from "./sidebar-group-drag"

const SESSION_PAGE_SIZE = 20
const SIDEBAR_PRIMARY_TEXT_CLASS = "text-[14px]"
const SIDEBAR_SECONDARY_TEXT_CLASS = "text-[12px]"
/** 导航项：原型为 14px / 图标 18px / padding 9px / radius 9px。 */
const SIDEBAR_NAV_ITEM_CLASS =
  "flex items-center gap-[11px] rounded-[9px] px-[9px] py-[9px] text-[14px] transition-colors"
interface GroupSidebarItemProps {
  group: { id: string; name: string; session_count: number }
  expanded: boolean
  onToggle: () => void
  onDropSession: (sessionId: string) => Promise<void>
  /** 正在这个分组下建会话的分组 id，null 表示没有在建的。建会话要等一次请求
   *  再跳转，同一时刻只放一行出去——两行同时在飞会各建出一个空会话，两个完成
   *  回调还会抢着把用户带走。 */
  creatingGroupId: string | null
  onCreateSession: () => Promise<void>
  active: boolean
  renderSession: (session: SessionInfo) => ReactNode
}

function GroupSidebarItem({ group, expanded, onToggle, onDropSession, creatingGroupId, onCreateSession, active, renderSession }: GroupSidebarItemProps) {
  const [draggingOver, setDraggingOver] = useState(false)
  const [loading, setLoading] = useState(false)
  const creating = creatingGroupId === group.id
  const createDisabled = creatingGroupId !== null
  // 标题本身要"开合 + 跳转"两件事一起做，不能再用 <a>/<Link> 包住文字：
  // 那样点标题只会跳走，想开合只能去够左边那个 28px 的箭头。
  const [, navigate] = useLocation()
  const sessionsQuery = useInfiniteQuery({
    queryKey: chatGroupSidebarSessionsQueryKey(group.id),
    queryFn: ({ pageParam }) => sessionsApi.listSessionsPaginated({ limit: 20, offset: pageParam, chat_group_id: group.id }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((total, page) => total + page.items.length, 0)
      return loaded < lastPage.total ? loaded : undefined
    },
    enabled: expanded,
  })
  const sessions = sessionsQuery.data?.pages.flatMap((page) => page.items) ?? []
  return (
    <div>
      <div
        className={cn(
          "hover-row flex min-w-0 items-center gap-1 rounded-[9px] text-[13px] transition-colors",
          active ? "bg-sidebar-item-active" : "hover:bg-sidebar-item-hover",
          draggingOver && "bg-sidebar-item-active ring-1 ring-[hsl(var(--ring))]",
          // 操作条底下的渐变要跟这一行当前的底色是同一个面：选中态和拖入态是
          // active，其余情况只在悬停时才是 hover——所以非选中态要把面也挂在
          // hover 上（见 app.css 里 .hover-row 的用法）。
          active || draggingOver
            ? "[--hover-row-surface:hsl(var(--sidebar-item-active))]"
            : "hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]",
        )}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) {
            event.preventDefault()
            event.dataTransfer.dropEffect = "move"
            setDraggingOver(true)
          }
        }}
        onDragLeave={() => setDraggingOver(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDraggingOver(false)
          const sessionId = event.dataTransfer.getData(SESSION_DRAG_TYPE) || event.dataTransfer.getData("text/plain")
          if (!sessionId || loading) return
          setLoading(true)
          void onDropSession(sessionId)
            .catch((error) => window.alert(`移动失败：${error instanceof Error ? error.message : "请稍后再试"}`))
            .finally(() => setLoading(false))
        }}
      >
        <button type="button" onClick={onToggle} aria-label={expanded ? `收起分组 ${group.name}` : `展开分组 ${group.name}`} aria-expanded={expanded} className="grid h-8 w-7 shrink-0 place-items-center rounded-md hover:bg-sidebar-item-active">
          <ChevronRight size={13} className={cn("transition-transform", expanded && "rotate-90")} />
        </button>
        <button
          type="button"
          onClick={() => {
            // 点标题 = 开合 + 跳转。先开合再跳转：跳转要走路由，开合是本地
            // 状态，顺序反过来也不会丢，但先开合能让原地展开的动画立刻响应，
            // 不用等路由切完。
            onToggle()
            void navigate(`/chat/groups/${group.id}`)
          }}
          aria-label={`${expanded ? "收起" : "展开"}分组 ${group.name}，并查看分组详情`}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left hover:bg-sidebar-item-active"
        >
          <Folder size={15} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{group.name}</span>
          <span className="shrink-0 text-[11px] text-[hsl(var(--muted-foreground))]">{group.session_count}</span>
        </button>
        {/* 悬停才出现的行内操作，浮在标题右端（见 app.css 的 .hover-row）。 */}
        <div className="hover-row-actions group-create-action pr-1" data-visible={creating ? "true" : undefined}>
          <button
            type="button"
            disabled={createDisabled}
            onClick={() => {
              if (createDisabled) return
              void onCreateSession().catch((error) =>
                toast.error(`新建会话失败：${error instanceof Error ? error.message : "请稍后再试"}`),
              )
            }}
            className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))] disabled:opacity-60"
            title="在此分组新建会话"
            aria-label={`在分组 ${group.name} 中新建会话`}
          >
            {creating ? <Loader2 size={14} className="animate-spin" /> : <MessageSquarePlus size={14} />}
          </button>
        </div>
      </div>
      {expanded ? <div className="ml-5 mt-0.5 space-y-0.5 border-l border-sidebar-border pl-1">
        {sessionsQuery.isPending ? <div className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">加载中…</div> : null}
        {sessionsQuery.isError ? <div className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">加载失败</div> : null}
        {sessions.map(renderSession)}
        {sessionsQuery.hasNextPage ? <button type="button" className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]" onClick={() => void sessionsQuery.fetchNextPage()}>加载更多</button> : null}
        {!sessionsQuery.isPending && !sessionsQuery.isError && sessions.length === 0 ? <div className="px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">暂无会话</div> : null}
      </div> : null}
    </div>
  )
}

interface UnifiedSidebarProps {
  variant: "home" | "inner"
  mode?: SidebarMode
  onToggleMode?: () => void
  /** rail 悬浮展开的覆盖层会额外挂一份 mode="expanded" 的实例——它跟真正的
   * 收窄 rail 同时挂载,两份都装一遍全局快捷键会让按一次 Cmd/Ctrl+K 触发两次
   * 导航。真正交互的那份（rail 本身、非悬浮场景下唯一的展开态实例）留 true,
   * 悬浮覆盖层这份纯展示的传 false。 */
  installGlobalShortcuts?: boolean
  /** 这份实例是悬浮展开覆盖层（而不是真正受控的展开态）：真实的折叠/展开
   * 状态其实还是 rail，点顶部那个"收起侧边栏"按钮实际触发的是
   * `onToggleMode`——对悬浮层来说这个 toggle 会把 rail 真的翻成展开态（等
   * 于把悬浮"钉"住），跟按钮上写的"收起"正好相反，所以这份实例要把文案换成
   * 如实描述这个动作的"固定展开"。 */
  isHoverPeekOverlay?: boolean
  expandedGroupIds?: Set<string>
  onExpandedGroupIdsChange?: (value: Set<string> | ((current: Set<string>) => Set<string>)) => void
}

export function UnifiedSidebar({
  mode = "expanded",
  onToggleMode,
  installGlobalShortcuts = true,
  isHoverPeekOverlay = false,
  expandedGroupIds: controlledExpandedGroupIds,
  onExpandedGroupIdsChange,
}: UnifiedSidebarProps) {
  const user = useAuthStore((state) => state.user)
  const isAdmin = Boolean(user?.is_admin)
  const navEntries = useNavEntries()
  const [location, navigate] = useLocation()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
  const sessionStoreSessions = useSessionStore((state) => state.sessions)
  const pinSessionAction = useSessionStore((state) => state.pinSession)
  const deleteSessionAction = useSessionStore((state) => state.deleteSession)
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [searchDialogOpen, setSearchDialogOpen] = useState(false)
  const [createGroupOpen, setCreateGroupOpen] = useState(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  // 只用点击开合（不挂 hover），跟 rail 悬浮展开整条侧栏是两套不冲突的交互——
  // 之前挂过 onMouseEnter 自动展开，会跟悬浮展开同时触发，两层悬浮内容叠在一起。
  const [historyOpen, setHistoryOpen] = useState(false)
  const { data: chatGroupsData, isPending: chatGroupsPending, isError: chatGroupsError, refetch: refetchChatGroups } = useQuery({
    queryKey: ["chat-groups"],
    queryFn: chatGroupsApi.listChatGroups,
    enabled: Boolean(user),
  })
  const chatGroups = chatGroupsData ?? []
  const [internalExpandedGroupIds, setInternalExpandedGroupIds] = useState<Set<string>>(() =>
    readExpandedGroupIds(getBrowserLocalStorage()),
  )
  const expandedGroupIds = controlledExpandedGroupIds ?? internalExpandedGroupIds
  const setExpandedGroupIds = onExpandedGroupIdsChange ?? setInternalExpandedGroupIds
  const [creatingGroupId, setCreatingGroupId] = useState<string | null>(null)
  useEffect(() => {
    if (controlledExpandedGroupIds) return
    writeExpandedGroupIds(getBrowserLocalStorage(), expandedGroupIds)
  }, [controlledExpandedGroupIds, expandedGroupIds])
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
          chat_group_id: "none",
        }),
      initialPageParam: 0,
      getNextPageParam: (lastPage, allPages) => {
        const loadedCount = allPages.reduce((total, page) => total + page.items.length, 0)
        return loadedCount < lastPage.total ? loadedCount : undefined
      },
      enabled: Boolean(user),
    })

  // Cmd/Ctrl+K 新建对话，跟"新建对话"这一行本身绑定的动作一致（导航到 /chat，
  // 由 /chat 路由自己的 effect 清空当前会话），不单独重复一份"新建"逻辑。
  useEffect(() => {
    if (!installGlobalShortcuts) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return
      event.preventDefault()
      void navigate("/chat")
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [navigate, installGlobalShortcuts])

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
  // 直接从 URL 进来的会话如果老到超出首页大小，在它出现在 allLoadedSessions
  // 之前不能等滚动触发懒加载，否则侧栏一直找不到当前会话。找到后就交还给正常
  // 的滚动加载节奏；这个会话仍只出现在自己的时间分组里，不做摘取或置顶。
  const routedSessionId =
    location.startsWith("/chat/") && !location.startsWith("/chat/groups/")
      ? location.slice("/chat/".length)
      : null
  const routedSessionMissing =
    routedSessionId !== null && !allLoadedSessions.some((item) => item.id === routedSessionId)
  useEffect(() => {
    // 拉页失败后 isFetchingNextPage 会回落到 false，hasNextPage 通常还是 true——
    // 不挡住的话，失败一次就立刻重试，一直失败就一直重试。
    if (!hasNextPage || isFetchingNextPage || isError) return
    // 直接从 URL 进来的会话还没加载到时不受 inView 限制——用户不是在滚动翻历史，
    // 是被链接直接带到这个会话；找到之前都得继续拉页。
    const routedSessionHasGroup = routedSessionId !== null && sessionStoreSessions.some((item) => item.id === routedSessionId && (item as SessionInfo & { chat_group_id?: string | null }).chat_group_id != null)
    if (routedSessionMissing && !routedSessionHasGroup) {
      void fetchNextPage()
      return
    }
    if (!inView) return
    void fetchNextPage()
  }, [
    fetchNextPage,
    hasNextPage,
    inView,
    isError,
    isFetchingNextPage,
    routedSessionMissing,
    routedSessionId,
    sessionStoreSessions,
  ])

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
      await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
      cancelEditTitle()
    } finally {
      setTitleSaving(false)
    }
  }

  async function handleTogglePin(session: SessionInfo) {
    await pinSessionAction(session.id, !session.is_pinned)
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
  }

  async function moveSessionToGroup(sessionId: string, groupId: string | null) {
    const updated = await sessionsApi.updateSession(sessionId, { chat_group_id: groupId })
    patchSession(sessionId, { chat_group_id: updated.chat_group_id })
    await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
  }

  async function handleMoveSession(session: SessionInfo, groupId: string | null) {
    await moveSessionToGroup(session.id, groupId)
  }

  async function handleDropSession(sessionId: string, groupId: string) {
    const session = sessionStoreSessions.find((item) => item.id === sessionId)
    if (session?.chat_group_id === groupId) return
    await moveSessionToGroup(sessionId, groupId)
  }

  async function handleCreateSessionInGroup(groupId: string) {
    // 建会话要等一次请求再跳转，同一时刻只放一行出去：两行同时在飞会各建出
    // 一个空会话，两个完成回调还会抢着把用户带走。锁在模块级的 store 里——
    // 它得比这份侧栏活得久（见 stores/group-session-create-store）。
    if (creatingGroupId) return
    setCreatingGroupId(groupId)
    try {
      await createSessionInGroupAndEnter(groupId, (sessionId) => {
        void navigate(`/chat/${sessionId}`)
      })
    } finally {
      setCreatingGroupId(null)
    }
  }

  function renderGroupSession(session: SessionInfo) {
    const liveSession = sessionStoreSessions.find((item) => item.id === session.id)
    const displaySession = liveSession ? { ...session, ...liveSession } : session
    return <HomeSessionItem
      key={session.id}
      session={displaySession}
      isActive={location === `/chat/${session.id}`}
      isEditing={editingSessionId === session.id}
      titleDraft={titleDraft}
      titleSaving={titleSaving}
      onNavigate={() => void navigate(`/chat/${session.id}`)}
      onBeginEdit={() => beginEditTitle(displaySession)}
      onCancelEdit={cancelEditTitle}
      onDraftChange={setTitleDraft}
      onSaveTitle={() => saveTitle(displaySession)}
      onTogglePin={() => handleTogglePin(displaySession)}
      onConfirmDelete={(deleteWorkspace) => handleConfirmDelete(displaySession, deleteWorkspace)}
      moveOptions={chatGroups}
      currentGroupId={displaySession.chat_group_id}
      onMove={(groupId) => handleMoveSession(displaySession, groupId)}
    />
  }

  async function handleConfirmDelete(
    session: SessionInfo,
    deleteWorkspace: boolean,
  ) {
    const wasActive = location === `/chat/${session.id}`
    await deleteSessionAction(session.id, { deleteWorkspace })
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
    if (wasActive) {
      navigate("/chat")
    }
  }

  if (mode === "rail") {
    // 排版和颜色分开：分组行要把颜色换成自己的选中态，排版得跟旁边那些按钮一致。
    const railButtonLayoutClass =
      "flex h-9 w-full items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
    const railButtonClass = cn(
      railButtonLayoutClass,
      "text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
    )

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
          {navEntries.map((entry) =>
            entry.kind === "store" ? (
              <StoreNavGroup
                key={entry.id}
                group={entry}
                variant="rail"
                triggerClassName={railButtonLayoutClass}
              />
            ) : entry.openMode === "window" ? (
              <a key={entry.id} href={entry.href} target="_blank" rel="noreferrer" className={railButtonClass} title={entry.name} aria-label={entry.name}>
                <entry.Icon size={16} aria-hidden="true" />
              </a>
            ) : (
              <Link key={entry.id} href={entry.href} className={railButtonClass} title={entry.name} aria-label={entry.name}>
                <entry.Icon size={16} aria-hidden="true" />
              </Link>
            ),
          )}
          {isAdmin ? (
            <a href="/admin" target="_blank" rel="noreferrer" className={railButtonClass} title="运营中心（仅管理员可见）" aria-label="运营中心（仅管理员可见）">
              <ShieldCheck size={16} aria-hidden="true" />
            </a>
          ) : null}
        </div>
        <div className="my-3 w-full border-t border-sidebar-border" aria-hidden="true" />
        <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
          <PopoverAnchor asChild>
            <button
              type="button"
              onClick={() => setHistoryOpen((open) => !open)}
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
                              setHistoryOpen(false)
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
                            moveOptions={chatGroups}
                            currentGroupId={session.chat_group_id}
                            onMove={(groupId) => handleMoveSession(session, groupId)}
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
    // @container：面板拖到极窄时，文字截断到只剩一两像素会裂成看不出字形的残片
    // （比整行换行更难看）。低于阈值直接不渲染文字/徽标，只留图标，跟折叠态的
    // 纯图标 rail 视觉呼应，而不是硬挤出截断到快消失的文字。挂在整个侧栏根节点，
    // 下面 nav 的导航项、分组区块的错误态文案都吃同一个容器宽度。
    <aside className="@container flex h-full w-full flex-col border-r border-sidebar-border bg-sidebar-bg px-2.5 py-3">
      <div className="flex items-center justify-between gap-2 px-1 pb-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Link href="/chat" className="flex min-w-0 items-center">
            <SidebarBrandMark />
          </Link>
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
            title={isHoverPeekOverlay ? "固定展开侧边栏" : "收起侧边栏"}
            aria-label={isHoverPeekOverlay ? "固定展开侧边栏" : "收起侧边栏"}
          >
            <PanelLeft size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <nav className="mb-2.5 space-y-0.5 px-1">
        <div className="hover-row flex items-center rounded-[9px] text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))] hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]">
          <Link
            href="/chat"
            className="flex min-w-0 flex-1 items-center gap-[11px] px-[9px] py-[9px] text-[14px] font-medium"
          >
            <MessageSquarePlus size={18} aria-hidden="true" />
            <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">新建对话</span>
            <kbd className="@max-[176px]:hidden shrink-0 rounded-[5px] bg-sidebar-item-active px-1.5 py-0.5 font-mono text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
              {isMacPlatform() ? "⌘K" : "Ctrl K"}
            </kbd>
          </Link>
          <div
            className="hover-row-actions pr-1"
            data-visible={sessionImport.importing || sessionImport.previewing ? "true" : undefined}
          >
            <button
              type="button"
              onClick={() => sessionImport.openImportFile()}
              disabled={sessionImport.importing || sessionImport.previewing}
              className="grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))] disabled:opacity-50"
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
        </div>
        {navEntries.map((entry) =>
          entry.kind === "store" ? (
            <StoreNavGroup
              key={entry.id}
              group={entry}
              variant="expanded"
              triggerClassName={cn(SIDEBAR_NAV_ITEM_CLASS, "font-medium")}
            />
          ) : entry.openMode === "window" ? (
            <a
              key={entry.id}
              href={entry.href}
              target="_blank"
              rel="noreferrer"
              className={cn(
                SIDEBAR_NAV_ITEM_CLASS,
                "font-medium text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
              )}
            >
              <entry.Icon size={18} aria-hidden="true" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{entry.name}</span>
            </a>
          ) : (
            <Link
              key={entry.id}
              href={entry.href}
              className={cn(
                SIDEBAR_NAV_ITEM_CLASS,
                "font-medium",
                entry.matchPaths.includes(location)
                  ? "bg-sidebar-item-active text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]",
              )}
            >
              <entry.Icon size={18} aria-hidden="true" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{entry.name}</span>
            </Link>
          ),
        )}
        {isAdmin ? (
          <a
            href="/admin"
            target="_blank"
            rel="noreferrer"
            className={cn(SIDEBAR_NAV_ITEM_CLASS, "font-medium text-[hsl(var(--foreground)/0.92)] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]")}
          >
            <ShieldCheck size={18} aria-hidden="true" />
            <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">运营中心</span>
            <span className="@max-[176px]:hidden ml-auto shrink-0 whitespace-nowrap rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] font-normal text-[hsl(var(--muted-foreground))]">
              仅管理员可见
            </span>
          </a>
        ) : null}
      </nav>

      {/* 窄于阈值时整块隐藏，不让"分组加载失败"/"重试"这类错误态文案在极窄宽度下
          硬挤裂开——跟上面导航项、下面 nav 是同一个 @container 阈值。 */}
      <section className="@max-[176px]:hidden mb-2 px-1">
        <div className="flex h-8 items-center justify-between px-2 text-[12px] font-semibold text-[hsl(var(--muted-foreground))]">
          <span>分组</span>
          <button
            type="button"
            className="rounded p-1 hover:bg-sidebar-item-hover"
            title="新建分组"
            onClick={() => setCreateGroupOpen(true)}
          ><Plus size={14} /></button>
        </div>
        {chatGroupsPending ? <p className="px-2 text-[12px] text-[hsl(var(--muted-foreground))]">加载分组中…</p> : chatGroupsError ? <div className="px-2 text-[12px] text-[hsl(var(--muted-foreground))]"><p>分组加载失败</p><button type="button" onClick={() => void refetchChatGroups()} className="mt-1 rounded border border-[hsl(var(--border))] px-2 py-1">重试</button></div> : chatGroups.length ? <div className="max-h-64 space-y-0.5 overflow-y-auto">
          {chatGroups.map((group) => <GroupSidebarItem
            key={group.id}
            group={group}
            expanded={expandedGroupIds.has(group.id)}
            onToggle={() => setExpandedGroupIds((current) => {
              const next = new Set(current)
              if (next.has(group.id)) next.delete(group.id)
              else next.add(group.id)
              return next
            })}
            onDropSession={(sessionId) => handleDropSession(sessionId, group.id)}
            creatingGroupId={creatingGroupId}
            onCreateSession={() => handleCreateSessionInGroup(group.id)}
            active={location === `/chat/groups/${group.id}`}
            renderSession={renderGroupSession}
          />)}
        </div> : <p className="px-2 text-[12px] text-[hsl(var(--muted-foreground))]">暂无分组</p>}
      </section>

      <CreateChatGroupDialog
        open={createGroupOpen}
        onOpenChange={setCreateGroupOpen}
        onCreated={() => queryClient.invalidateQueries({ queryKey: ["chat-groups"] })}
      />

      <section className="group/history flex min-h-0 flex-1 flex-col">
        {allLoadedSessions.length > 0 ? (
          <div
            className={cn(
              "flex h-8 shrink-0 items-center px-2 font-semibold text-[hsl(var(--muted-foreground))]",
              SIDEBAR_SECONDARY_TEXT_CLASS,
            )}
          >
            对话
          </div>
        ) : null}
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
                <>
                  {groupedSessions.map((group) => (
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
                            moveOptions={chatGroups}
                            currentGroupId={session.chat_group_id}
                            onMove={(groupId) => handleMoveSession(session, groupId)}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </>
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
