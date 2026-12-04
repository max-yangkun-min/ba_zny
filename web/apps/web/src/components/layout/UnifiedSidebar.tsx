import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { useCopy } from "@/agent/lib/pack-copy"
import { sessionListQueryOptions } from "@/lib/session-list-query"
import { HoverRowActions } from "@/components/common/HoverRowActions"
import { cn, isMacPlatform } from "@/lib/utils"
import {
  type SessionInfo,
  sessionsApi,
  chatGroupsApi,
  deleteSessionEverywhere,
  findCachedSession,
  patchSessionCaches,
  pinSessionEverywhere,
  reconcileSidebarSessionPage,
  useAuthStore,
  useSessionDetail,
  useSessionStore,
} from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronDown,
  ChevronRight,
  Import,
  ListTodo,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  Pin,
  Plus,
  Search,
  ShieldCheck,
  Folder,
  FolderOpen,
} from "lucide-react"
import { usePackAction } from "@/agent/hooks/use-pack-action"
import { MiniappSidebarGroup } from "./MiniappSidebarGroup"
import { useNavEntries } from "@/hooks/use-nav-entries"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useInView } from "react-intersection-observer"
import { Link, useLocation } from "wouter"
import { toast } from "sonner"
import { SidebarBrandMark } from "../layout/SidebarBrandMark"
import {
  filterSessionsBySelectedSolution,
  getPersonalAgentRole,
  getSessionTitleWithoutInternalId,
  groupSessionsByTime,
  groupFlatSessions,
  mergeActivitySessionPages,
  sortPersonalAgentSessions,
  withCurrentSession,
  withPersonalAgentIntentPrefix,
} from "../session/session-list-utils"
import { MiniappSessionSection, splitMiniappSessions } from "../session/miniapp-session-groups"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { SessionSearchDialog } from "../session/SessionSearchDialog"
import { useSessionImport } from "../session/useSessionImport"
import { HomeSessionItem } from "../home/HomeSessionItem"
import { createSessionInGroupAndEnter } from "../home/use-create-session"
import { SidebarUserFooter } from "./SidebarUserFooter"
import { NewConversationMenu } from "./NewConversationMenu"
import { SidebarViewMenu } from "./SidebarViewMenu"
import { getSidebarView, useSidebarViewStore } from "@/stores/sidebar-view-store"
import { StoreNavGroup } from "./StoreNavGroup"
import { BrandLogos } from "./BrandLogos"
import type { SidebarMode } from "./UnifiedShell"
import { Popover, PopoverAnchor, PopoverContent } from "@blade-hq/ui/composites/popover"
import { CreateChatGroupDialog } from "../chat-groups/create-chat-group"
import {
  readExpandedGroupIds,
  SESSION_DRAG_TYPE,
  writeExpandedGroupIds,
  getBrowserLocalStorage,
} from "./sidebar-group-drag"

const SESSION_PAGE_SIZE = 20
const SIDEBAR_PRIMARY_TEXT_CLASS = "text-[14px]"
const SIDEBAR_NAV_ITEM_CLASS =
  "flex items-center gap-[11px] rounded-[9px] px-[9px] py-[9px] text-[14px] transition-colors"
interface GroupSidebarItemProps {
  group: { id: string; name: string; session_count: number; member_count: number }
  expanded: boolean
  onToggle: () => void
  onDropSession: (sessionId: string) => Promise<void>
  creatingGroupId: string | null
  onCreateSession: () => Promise<void>
  active: boolean
  showSdk: boolean
  renderSession: (session: SessionInfo) => ReactNode
}

function GroupSidebarItem({ group, expanded, onToggle, onDropSession, creatingGroupId, onCreateSession, active, renderSession, showSdk }: GroupSidebarItemProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const currentSession = useSessionDetail(activeSessionId)
  const [draggingOver, setDraggingOver] = useState(false)
  const [loading, setLoading] = useState(false)
  const creating = creatingGroupId === group.id
  const createDisabled = creatingGroupId !== null
  const [, navigate] = useLocation()
  const sessionsQuery = useInfiniteQuery({
    ...sessionListQueryOptions,
    queryKey: queryKeys.chatGroups.sidebarSessions(group.id),
    queryFn: async ({ pageParam }) => reconcileSidebarSessionPage(
      sessionsApi.listSessionsPaginated({ limit: 20, offset: pageParam, chat_group_id: group.id }),
    ),
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((total, page) => total + page.items.length, 0)
      return loaded < lastPage.total ? loaded : undefined
    },
    enabled: expanded,
  })
  const sessions = sortPersonalAgentSessions(withCurrentSession(
    sessionsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    currentSession?.chat_group_id === group.id ? currentSession : undefined,
  ).filter((session) => !session.pack && !session.is_pinned && (showSdk || session.initiator !== "sdk")))
  return (
    <div>
      <div
        className={cn(
          "hover-row flex min-w-0 items-center gap-1 rounded-[9px] text-[13px] transition-colors",
          active ? "bg-sidebar-item-active" : "hover:bg-sidebar-item-hover",
          draggingOver && "bg-sidebar-item-active ring-1 ring-ring",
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
            .catch((error) => toast.error(`移动失败：${error instanceof Error ? error.message : "请稍后再试"}`))
            .finally(() => setLoading(false))
        }}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-label={expanded ? `收起工作空间 ${group.name}` : `展开工作空间 ${group.name}`}
          aria-expanded={expanded}
          className="ml-1 grid h-8 w-7 shrink-0 place-items-center rounded-md text-sidebar-foreground/85 hover:bg-sidebar-item-active hover:text-sidebar-foreground"
        >
          {expanded ? <FolderOpen size={15} className="shrink-0" /> : <Folder size={15} className="shrink-0" />}
        </button>
        <button
          type="button"
          onClick={() => {
            onToggle()
            void navigate(`/chat/groups/${group.id}`)
          }}
          aria-label={`${expanded ? "收起" : "展开"}工作空间 ${group.name}，并查看工作空间详情`}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pr-1 pl-0.5 text-left hover:bg-sidebar-item-active"
        >
          <span className="min-w-0 flex-1 truncate">{group.name}</span>
          <span className="shrink-0 pr-1 text-[11px] text-muted-foreground">{group.member_count} 人</span>
        </button>
        <HoverRowActions className="pr-1" visible={creating} inlineOnTouch>
          <button
            type="button"
            disabled={createDisabled}
            onClick={() => {
              if (createDisabled) return
              void onCreateSession().catch((error) =>
                toast.error(`新建会话失败：${error instanceof Error ? error.message : "请稍后再试"}`),
              )
            }}
            className="grid h-7 w-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-item-active hover:text-foreground disabled:opacity-60"
            title="在此工作空间新建会话"
            aria-label={`在工作空间 ${group.name} 中新建会话`}
          >
            {creating ? <Loader2 size={14} className="animate-spin" /> : <MessageSquarePlus size={14} />}
          </button>
        </HoverRowActions>
      </div>
      {expanded ? <div className="ml-5 mt-0.5 space-y-0.5 border-l border-sidebar-border pl-1">
        {sessionsQuery.isPending ? <div className="px-2 py-1 text-[11px] text-muted-foreground">加载中…</div> : null}
        {sessionsQuery.isError ? <div className="px-2 py-1 text-[11px] text-muted-foreground">加载失败，<button type="button" className="underline disabled:opacity-50" disabled={sessionsQuery.isFetching} onClick={() => void sessionsQuery.refetch()}>{sessionsQuery.isFetching ? "重试中…" : "重试"}</button></div> : null}
        {sessions.map(renderSession)}
        {sessionsQuery.hasNextPage ? <button type="button" className="px-2 py-1 text-[11px] text-muted-foreground" onClick={() => void sessionsQuery.fetchNextPage()}>加载更多</button> : null}
        {!sessionsQuery.isPending && !sessionsQuery.isError && sessions.length === 0 ? <div className="px-2 py-1 text-[11px] text-muted-foreground">暂无会话</div> : null}
      </div> : null}
    </div>
  )
}

interface UnifiedSidebarProps {
  mode?: SidebarMode
  onToggleMode?: () => void
  installGlobalShortcuts?: boolean
  isHoverPeekOverlay?: boolean
  isVisible?: boolean
  expandedGroupIds?: Set<string>
  onExpandedGroupIdsChange?: (value: Set<string> | ((current: Set<string>) => Set<string>)) => void
}

export function UnifiedSidebar({
  mode = "expanded",
  onToggleMode,
  installGlobalShortcuts = true,
  isHoverPeekOverlay = false,
  isVisible = true,
  expandedGroupIds: controlledExpandedGroupIds,
  onExpandedGroupIdsChange,
}: UnifiedSidebarProps) {
  const newChatLabel = useCopy("sidebar.new_chat")
  const user = useAuthStore((state) => state.user)
  const isAdmin = Boolean(user?.is_admin)
  const savedView = useSidebarViewStore((state) => state.views[user?.id ?? "anonymous"])
  const groupsEnabled = useChatGroupsEnabled()
  const storedView = savedView ?? getSidebarView(user?.id ?? "anonymous")
  const view = !groupsEnabled && storedView.display === "groups" ? { ...storedView, display: "time" as const } : storedView
  const activity = !groupsEnabled && view.display === "flat"
  const updateView = (change: Partial<typeof view>) => useSidebarViewStore.getState().update(user?.id ?? "anonymous", change)
  const navEntries = useNavEntries()
  const runPackAction = usePackAction()
  const [location, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [searchDialogOpen, setSearchDialogOpen] = useState(false)
  const [createGroupOpen, setCreateGroupOpen] = useState(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const { data: chatGroupsData, isPending: chatGroupsPending, isError: chatGroupsError, refetch: refetchChatGroups } = useQuery({
    queryKey: ["chat-groups"],
    refetchOnWindowFocus: true,
    queryFn: chatGroupsApi.listChatGroups,
    enabled: Boolean(user) && groupsEnabled,
  })
  const chatGroups = (groupsEnabled ? chatGroupsData ?? [] : []).filter((group) => view.showSdk || group.initiator !== "sdk")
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

  const { data, isError, isFetching, refetch, isFetchingNextPage, isPending, hasNextPage, fetchNextPage } =
    useInfiniteQuery({
      ...sessionListQueryOptions,
      queryKey: ["sessions", "home-sidebar", user?.id ?? "anonymous", "general_chat", "all-groups", ...(activity ? ["activity"] : [])],
      queryFn: async ({ pageParam }) =>
        reconcileSidebarSessionPage(sessionsApi.listSessionsPaginated({
          limit: SESSION_PAGE_SIZE,
          offset: pageParam,
          solution_registry_id: "general_chat",
          ...(activity ? { sort: "activity" } as const : {}),
        })),
      initialPageParam: 0,
      getNextPageParam: (lastPage, allPages) => {
        const loadedCount = allPages.reduce((total, page) => total + page.items.length, 0)
        return loadedCount < lastPage.total ? loadedCount : undefined
      },
      enabled: Boolean(user),
    })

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

  const routedSessionId =
    location.startsWith("/chat/") && !location.startsWith("/chat/groups/")
      ? location.slice("/chat/".length)
      : null
  const routedSession = useSessionDetail(routedSessionId)
  const allLoadedSessions = useMemo(
    () => activity
      ? mergeActivitySessionPages(data?.pages ?? [])
      : withCurrentSession(data?.pages.flatMap((page) => page.items) ?? [], routedSession),
    [data?.pages, routedSession, activity],
  )
  const sessions = useMemo(
    () => filterSessionsBySelectedSolution(allLoadedSessions, null).filter((session) => view.showSdk || session.initiator !== "sdk"),
    [allLoadedSessions, view.showSdk],
  )
  const miniapps = usePackProfileStore((state) => state.profile?.miniapps)
  const { regular, miniappGroups } = useMemo(() => splitMiniappSessions(sessions, miniapps), [sessions, miniapps])
  const groupedSessions = useMemo(
    () => {
      if (activity) return groupFlatSessions(regular)
      const buckets = groupSessionsByTime(regular, { includePinned: true, monthGroupOlder: true })
      if (view.display === "time") return buckets
      const pinned = buckets.filter((group) => group.key === "pinned")
      const recent = buckets.filter((group) => group.key !== "pinned").flatMap((group) => group.sessions)
        .filter((session) => view.display !== "groups" || !session.chat_group_id)
      return [...pinned, ...(recent.length ? [{ key: "recent", label: view.display === "groups" ? "最近对话" : "", sessions: recent }] : [])]
    },
    [regular, view.display, activity],
  )
  const hasVisibleSessions = miniappGroups.length > 0 || groupedSessions.some((group) => group.sessions.length > 0)
  useEffect(() => {
    if (!hasNextPage || isFetchingNextPage || isError) return
    if (!inView) return
    void fetchNextPage()
  }, [
    fetchNextPage,
    hasNextPage,
    inView,
    isError,
    isFetchingNextPage,
  ])

  function beginEditTitle(session: SessionInfo) {
    setEditingSessionId(session.id)
    // 编辑框从显示标题开始，不能把 intent 里的 `personal-agent:<id>` 前缀暴露给用户。
    setTitleDraft(getSessionTitleWithoutInternalId(session, ""))
  }

  function cancelEditTitle() {
    setEditingSessionId(null)
    setTitleDraft("")
  }

  async function saveTitle(session: SessionInfo) {
    const next = titleDraft.trim()
    if (titleSaving) return
    // 比较用显示标题，保存的是重建回前缀的 intent，否则个人助手会话会丢掉角色。
    const currentTitle = getSessionTitleWithoutInternalId(session, "")
    if (next === currentTitle) {
      cancelEditTitle()
      return
    }
    setTitleSaving(true)
    try {
      const updated = await sessionsApi.updateSession(session.id, {
        intent: withPersonalAgentIntentPrefix(session, next),
      })
      patchSessionCaches(session.id, {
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
    await pinSessionEverywhere(session.id, !session.is_pinned)
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
  }

  async function moveSessionToGroup(sessionId: string, groupId: string | null) {
    const updated = await sessionsApi.updateSession(sessionId, { chat_group_id: groupId })
    patchSessionCaches(sessionId, updated)
    await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
  }

  async function handleMoveSession(session: SessionInfo, groupId: string | null) {
    await moveSessionToGroup(session.id, groupId)
  }

  async function handleDropSession(sessionId: string, groupId: string) {
    const session = findCachedSession(sessionId)
    if (session?.chat_group_id === groupId) return
    await moveSessionToGroup(sessionId, groupId)
  }

  async function handleCreateSessionInGroup(groupId: string) {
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
    const displaySession = session
    return <HomeSessionItem
      compact
      showInitiator
      topicLabel={chatGroups.find((group) => group.id === displaySession.chat_group_id)?.name}
      key={session.id}
      session={displaySession}
      isActive={location === `/chat/${session.id}`}
      isEditing={editingSessionId === session.id}
      titleDraft={titleDraft}
      titleSaving={titleSaving}
      onNavigate={() => { setHistoryOpen(false); void navigate(`/chat/${session.id}`) }}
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

  /** 工作空间内的个人助手会话额外区分主助手/分工角色，图标和标题都按工作空间语境渲染。 */
  function renderTopicSession(session: SessionInfo) {
    return <HomeSessionItem
      compact
      showInitiator
      topicLabel={chatGroups.find((group) => group.id === session.chat_group_id)?.name}
      key={session.id}
      session={session}
      personalAgentRole={getPersonalAgentRole(session)}
      isActive={location === `/chat/${session.id}`}
      isEditing={editingSessionId === session.id}
      titleDraft={titleDraft}
      titleSaving={titleSaving}
      onNavigate={() => { setHistoryOpen(false); void navigate(`/chat/${session.id}`) }}
      onBeginEdit={() => beginEditTitle(session)}
      onCancelEdit={cancelEditTitle}
      onDraftChange={setTitleDraft}
      onSaveTitle={() => saveTitle(session)}
      onTogglePin={() => handleTogglePin(session)}
      onConfirmDelete={(deleteWorkspace) => handleConfirmDelete(session, deleteWorkspace)}
      moveOptions={chatGroups}
      currentGroupId={session.chat_group_id}
      onMove={(groupId) => handleMoveSession(session, groupId)}
    />
  }

  async function handleConfirmDelete(
    session: SessionInfo,
    deleteWorkspace: boolean,
  ) {
    const wasActive = location === `/chat/${session.id}`
    await deleteSessionEverywhere(session.id, { deleteWorkspace })
    const sessionStore = useSessionStore.getState()
    if (!wasActive && sessionStore.activeSessionId === session.id) {
      const nextId = allLoadedSessions.find((item) => item.id !== session.id)?.id
      if (nextId) sessionStore.setActiveSession(nextId)
      else sessionStore.clearActiveSession()
    }
    await queryClient.invalidateQueries({ queryKey: ["sessions", "home-sidebar"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups", "sessions"] })
    await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
    if (wasActive) {
      navigate("/chat")
    }
  }

  const conversationList = (
      <section className="group/history flex min-h-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center justify-between px-2 text-[14px] font-medium text-sidebar-foreground">
          {view.display === "groups" ? <button type="button" aria-expanded={!view.groupsCollapsed} aria-label={view.groupsCollapsed ? "展开工作空间列表" : "收起工作空间列表"} onClick={() => updateView({ groupsCollapsed: !view.groupsCollapsed })} className="flex items-center gap-1 text-muted-foreground hover:text-sidebar-foreground"><ChevronRight size={12} aria-hidden="true" className={cn("transition-transform", !view.groupsCollapsed && "rotate-90")} />工作空间</button> : <span>最近对话</span>}
          {isVisible ? <div className="flex items-center gap-0.5">
            {view.display === "groups" ? <button type="button" aria-label="新建工作空间" title="新建工作空间" onClick={() => setCreateGroupOpen(true)} className="rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-item-hover hover:text-sidebar-foreground"><Plus size={14} aria-hidden="true" /></button> : null}
            <SidebarViewMenu groupsEnabled={groupsEnabled} view={view} onChange={updateView}
            allExpanded={!view.groupsCollapsed && chatGroups.length > 0 && chatGroups.every((group) => expandedGroupIds.has(group.id))}
            onToggleGroups={() => {
              const allExpanded = !view.groupsCollapsed && chatGroups.length > 0 && chatGroups.every((group) => expandedGroupIds.has(group.id))
              if (view.groupsCollapsed) updateView({ groupsCollapsed: false })
              setExpandedGroupIds(allExpanded ? new Set() : new Set(chatGroups.map((group) => group.id)))
            }}
            onCreateGroup={() => setCreateGroupOpen(true)} /></div> : null}
        </div>
        <div ref={setScrollRoot} className="hover-scrollbar min-h-0 flex-1 overflow-y-auto pr-1">
          {view.display === "groups" ? <>
            {groupedSessions.filter((group) => group.key === "pinned").map((group) => <div key={group.key} className="mb-2">
              <div className="px-2 pb-1 text-[11px] font-normal text-muted-foreground">置顶</div>
              {group.sessions.map(renderGroupSession)}
            </div>)}
            {chatGroupsPending || chatGroupsError || chatGroups.length > 0 ? <div className="mb-2 @max-[176px]:hidden">

        {!view.groupsCollapsed ? (chatGroupsPending ? <p className="px-2 text-[12px] text-muted-foreground">加载工作空间中…</p> : chatGroupsError ? <div className="px-2 text-[12px] text-muted-foreground"><p>工作空间加载失败</p><button type="button" onClick={() => void refetchChatGroups()} className="mt-1 rounded border border-border px-2 py-1">重试</button></div> : chatGroups.length ? <div className="space-y-0.5">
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
            showSdk={view.showSdk}
            renderSession={renderTopicSession}
          />)}
        </div> : <p className="px-2 text-[12px] text-muted-foreground">暂无工作空间</p>) : null}
            </div> : null}
          </> : null}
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
            <div className={`px-2 py-2 text-muted-foreground ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>历史记录加载失败，<button type="button" className="underline disabled:opacity-50" disabled={isFetching} onClick={() => void refetch()}>{isFetching ? "重试中…" : "重试"}</button></div>
          ) : allLoadedSessions.length > 0 ? (
            <div className="space-y-2">
              {!hasVisibleSessions ? (
                <div className={`px-2 py-2 text-muted-foreground ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>
                  {view.display === "groups" ? "暂无未归属工作空间的会话" : "当前筛选下暂无会话"}
                </div>
              ) : (
                <>
                  {miniappGroups.map((group) => <MiniappSessionSection key={`${user?.id}:${group.app.name}`} group={group} userId={user?.id ?? ""} renderSession={renderGroupSession} />)}
                  {groupedSessions.filter((group) => view.display !== "groups" || group.key !== "pinned").map((group) => (
                    <div key={group.key}>
                      {group.label ? <div className="flex items-center gap-1 px-2 pb-1 text-[11px] font-normal text-muted-foreground">
                        {group.key === "pinned" ? <Pin size={12} aria-hidden="true" /> : null}
                        {group.label}
                      </div> : null}
                      <div className="space-y-0.5">
                        {group.sessions.map(renderGroupSession)}
                      </div>
                    </div>
                  ))}
                </>
              )}
              {hasNextPage ? <div ref={loadMoreRef} className="h-1" aria-hidden="true" /> : null}
              {isFetchingNextPage ? (
                <div className="flex items-center justify-center py-3 text-muted-foreground">
                  <Loader2 size={14} className="animate-spin" />
                </div>
              ) : null}
            </div>
          ) : (
            <div className={`px-2 py-2 text-muted-foreground ${SIDEBAR_PRIMARY_TEXT_CLASS}`}>{view.display === "groups" ? "暂无未归属工作空间的会话" : "当前筛选下暂无会话"}</div>
          )}
        </div>
      </section>
  )

  if (mode === "rail") {
    const railButtonLayoutClass =
      "flex h-9 w-full items-center justify-center rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    const railButtonClass = cn(
      railButtonLayoutClass,
      "text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground",
    )

    const openSearchDialog = () => setSearchDialogOpen(true)

    return (
      <aside className="group/rail flex h-full w-full flex-col items-center border-r border-sidebar-border bg-sidebar-bg px-2 py-3">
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
            className="absolute text-foreground opacity-0 transition-opacity group-hover/rail:opacity-100 group-focus-visible/brand:opacity-100"
          />
        </button>
        <div className="flex w-full flex-col items-center gap-0.5">
          <NewConversationMenu label={newChatLabel} onNewChat={() => navigate("/chat")}
            trigger={<button type="button" className={railButtonClass} title={newChatLabel} aria-label={newChatLabel}>
              <MessageSquarePlus size={18} aria-hidden="true" />
            </button>}
          />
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
            ) : entry.kind === "miniapps" ? (
              <MiniappSidebarGroup key={entry.id} group={entry} location={location} linkClass={railButtonClass} rail />
            ) : entry.component ? (
              <button key={entry.id} type="button" onClick={() => entry.component && void runPackAction(entry.component)} className={railButtonClass} title={entry.name} aria-label={entry.name}>
                <entry.Icon size={16} aria-hidden="true" />
              </button>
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
            className="h-[min(72vh,640px)] w-[336px] gap-0 overflow-hidden p-2"
          >
            {conversationList}
          </PopoverContent>
        </Popover>
        <div className="flex-1" />
        <SidebarUserFooter variant="rail" />
        <CreateChatGroupDialog open={groupsEnabled && createGroupOpen} onOpenChange={setCreateGroupOpen} onCreated={() => queryClient.invalidateQueries({ queryKey: ["chat-groups"] })} />
        <SessionSearchDialog open={searchDialogOpen} onClose={() => setSearchDialogOpen(false)} />
      </aside>
    )
  }

  return (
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
            className="grid h-8 w-8 place-items-center rounded-lg text-foreground/92 transition-colors hover:bg-sidebar-item-hover hover:text-foreground"
            title="搜索对话"
            aria-label="搜索对话"
          >
            <Search size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onToggleMode}
            className="grid h-8 w-8 place-items-center rounded-lg text-foreground/92 transition-colors hover:bg-sidebar-item-hover hover:text-foreground"
            title={isHoverPeekOverlay ? "固定展开侧边栏" : "收起侧边栏"}
            aria-label={isHoverPeekOverlay ? "固定展开侧边栏" : "收起侧边栏"}
          >
            <PanelLeft size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <nav className="mb-2.5 space-y-0.5 px-1">
        <div className="flex items-center gap-0.5">
          <div className="hover-row flex min-w-0 flex-1 items-center rounded-[9px] text-foreground/92 transition-colors hover:bg-sidebar-item-hover hover:text-foreground hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]">
            <Link
              href="/chat"
              className="flex min-w-0 flex-1 items-center gap-[11px] px-[9px] py-[9px] text-[14px] font-medium"
            >
              <MessageSquarePlus size={18} aria-hidden="true" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{newChatLabel}</span>
              <kbd className="@max-[176px]:hidden shrink-0 rounded-[5px] bg-sidebar-item-active px-1.5 py-0.5 font-mono text-[10px] font-normal text-muted-foreground">
                {isMacPlatform() ? "⌘K" : "Ctrl K"}
              </kbd>
            </Link>
            <HoverRowActions
              className="pr-1"
              visible={sessionImport.importing || sessionImport.previewing}
              inlineOnTouch
            >
              <button
                type="button"
                onClick={() => sessionImport.openImportFile()}
                disabled={sessionImport.importing || sessionImport.previewing}
                className="grid h-7 w-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-item-active hover:text-foreground disabled:opacity-50"
                title="导入对话"
                aria-label="导入对话"
              >
                {sessionImport.importing || sessionImport.previewing ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Import size={14} />
                )}
              </button>
            </HoverRowActions>
          </div>
          <NewConversationMenu label={newChatLabel} onNewChat={() => navigate("/chat")}
            trigger={<button type="button" aria-label="新建对话选项" title="新建对话选项"
              className="grid h-9 w-7 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground">
              <ChevronDown size={15} aria-hidden="true" />
            </button>}
          />
        </div>
        {navEntries.map((entry) =>
          entry.kind === "store" ? (
            <StoreNavGroup
              key={entry.id}
              group={entry}
              variant="expanded"
              triggerClassName={cn(SIDEBAR_NAV_ITEM_CLASS, "font-medium")}
            />
          ) : entry.kind === "miniapps" ? (
            <MiniappSidebarGroup key={entry.id} group={entry} location={location} linkClass={SIDEBAR_NAV_ITEM_CLASS} />
          ) : entry.component ? (
            <button key={entry.id} type="button" onClick={() => entry.component && void runPackAction(entry.component)} className={cn(SIDEBAR_NAV_ITEM_CLASS, "w-full font-medium text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground")}>
              <entry.Icon size={18} aria-hidden="true" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate text-left">{entry.name}</span>
            </button>
          ) : entry.openMode === "window" ? (
            <a
              key={entry.id}
              href={entry.href}
              target="_blank"
              rel="noreferrer"
              className={cn(
                SIDEBAR_NAV_ITEM_CLASS,
                "font-medium text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground",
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
                  ? "bg-sidebar-item-active text-foreground"
                  : "text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground",
              )}
            >
              <entry.Icon size={18} aria-hidden="true" />
              <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{entry.name}</span>
            </Link>
          ),
        )}

      </nav>

      <CreateChatGroupDialog
        open={groupsEnabled && createGroupOpen}
        onOpenChange={setCreateGroupOpen}
        onCreated={() => queryClient.invalidateQueries({ queryKey: ["chat-groups"] })}
      />

      {conversationList}

      <div className="mt-2 shrink-0 pt-2">
        {isAdmin ? (
          <a
            href="/admin"
            target="_blank"
            rel="noreferrer"
            className={cn(SIDEBAR_NAV_ITEM_CLASS, "font-medium text-foreground/92 hover:bg-sidebar-item-hover hover:text-foreground")}
          >
            <ShieldCheck size={18} aria-hidden="true" />
            <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">运营中心</span>
            <span className="@max-[176px]:hidden ml-auto shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
              仅管理员可见
            </span>
          </a>
        ) : null}
        <SidebarUserFooter pollFeedback={!isHoverPeekOverlay} />
      </div>

      {sessionImport.input}
      <SessionSearchDialog open={searchDialogOpen} onClose={() => setSearchDialogOpen(false)} />
    </aside>
  )
}
