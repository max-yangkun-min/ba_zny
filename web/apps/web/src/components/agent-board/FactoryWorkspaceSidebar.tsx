import { SessionBranchesButton } from "@/agent/components/session/SessionBranchesButton"
import {
  apiFetchResponse,
  appDevTemplatesApi,
  useAuthStore,
  useSessionStore,
} from "@/agent"
import { IconButton } from "@/components/common/IconButton"
import { setPanelResizeDragging } from "@/components/layout/ResizeHandle"
import { SidebarUserFooter } from "@/components/layout/SidebarUserFooter"
import { VersionBadge } from "@/components/layout/VersionBadge"
import { cn } from "@/lib/utils"
import { fetchFactoryProjects } from "@/lib/factory-projects"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Popover, PopoverAnchor, PopoverContent } from "@blade-hq/ui/composites/popover"
import { PortalContainerProvider } from "@blade-hq/ui/lib/overlay-container"
import { useMediaQuery } from "@/hooks/use-media-query"
import { SOFTWARE_FACTORY_SCENE } from "@/lib/app-scene"
import {
  fetchOnlineServicesSummary,
  ONLINE_SERVICES_QUERY_KEY,
  openBladeOsServiceManager,
  useBladeOsServiceManagerUrl,
} from "@/lib/blade-os-services"
import { eliteDesignStudioPath, isEliteDesignSession } from "@/lib/design-sessions"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import * as AlertDialog from "@radix-ui/react-alert-dialog"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  ListTodo,
  MessageSquare,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Plus,
  Search,
  Pin,
  Trash2,
  WandSparkles,
  X,
} from "lucide-react"
import type { FocusEvent } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { queryKeys } from "@/lib/query-keys"

const API = "/api/agent-board"
const FACTORY_SIDEBAR_WIDTH_KEY = "factory-sidebar-width"
const FACTORY_SIDEBAR_DEFAULT_WIDTH = 300
const FACTORY_SIDEBAR_MIN_WIDTH = 240
const FACTORY_SIDEBAR_MAX_WIDTH = 480
const FACTORY_SIDEBAR_COLLAPSED_WIDTH = 68
/** 拖动把手跨过这个宽度就切换折叠态：往右拖过它展开，往左拖回它以下折起。 */
const FACTORY_SIDEBAR_TOGGLE_WIDTH = 160

function clampFactorySidebarWidth(width: number) {
  return Math.min(FACTORY_SIDEBAR_MAX_WIDTH, Math.max(FACTORY_SIDEBAR_MIN_WIDTH, width))
}

function readFactorySidebarWidth() {
  if (typeof window === "undefined") return FACTORY_SIDEBAR_DEFAULT_WIDTH
  const stored = Number(window.localStorage.getItem(FACTORY_SIDEBAR_WIDTH_KEY))
  return Number.isFinite(stored)
    ? clampFactorySidebarWidth(stored)
    : FACTORY_SIDEBAR_DEFAULT_WIDTH
}

function saveFactorySidebarWidth(width: number) {
  window.localStorage.setItem(
    FACTORY_SIDEBAR_WIDTH_KEY,
    String(Math.round(clampFactorySidebarWidth(width))),
  )
}

interface SidebarProject {
  id: number
  name: string
  description: string
  user_id?: string
  /** 创建者展示名/登录名。列表接口已经在下发，用来标"谁邀请的"。 */
  owner_display_name?: string | null
  owner_username?: string | null
  workspace_path?: string
  is_favorite?: boolean
  created_at: string
  updated_at: string
}

export interface SidebarSession {
  session_id: string
  session_type: string
  label: string
  solution_id?: string
  biz_role_id: string
  created_at: string
  is_headless?: boolean
  board_task_id?: number | null
  board_task_origin_session_id?: string | null
  owner_user_id?: string | null
  owner_username?: string | null
  owner_display_name?: string | null
}

export interface FactorySessionTree {
  /** 用户自己开的对话；看板任务会话不在这里，它们挂在各自的发起对话下面 */
  roots: SidebarSession[]
  childrenByParent: Map<string, SidebarSession[]>
  parentOf: Map<string, string>
}

/**
 * 把一个项目的会话列表收成两层以上的树：看板任务会话挂到发起它的那次对话下面。
 * 发起对话不在本项目列表里（被移出项目、任务是在看板上直接建的）时，这条会话
 * 仍然当根节点显示——宁可多一行，也不能让它整个消失、没法点进去。
 */
/**
 * 一张设计卡片只留最新那条会话。
 *
 * 返工会为同一张卡片建一条新会话，旧的那条会话链接行仍然留着。设计会话是要显示
 * 在对话列表里的，不收敛的话每返工一次就多一行；用户点进旧的那条还能继续聊，而
 * `status` / `export` / 再返工都顺着卡片解析到最新那条，两边说的不是同一件事。
 * 卡片指针永远指向最新一代，所以按 board_task_id 取 created_at 最新的即可。
 */
function keepLatestDesignSessionPerTask(sessions: SidebarSession[]): SidebarSession[] {
  const latestByTask = new Map<number, SidebarSession>()
  for (const session of sessions) {
    if (!isEliteDesignSession(session) || session.board_task_id == null) continue
    const current = latestByTask.get(session.board_task_id)
    if (!current || Date.parse(session.created_at) > Date.parse(current.created_at)) {
      latestByTask.set(session.board_task_id, session)
    }
  }
  if (latestByTask.size === 0) return sessions
  return sessions.filter((session) => {
    if (!isEliteDesignSession(session) || session.board_task_id == null) return true
    return latestByTask.get(session.board_task_id) === session
  })
}

export function buildFactorySessionTree(input: SidebarSession[]): FactorySessionTree {
  const sessions = keepLatestDesignSessionPerTask(input)
  const byId = new Map(sessions.map((session) => [session.session_id, session]))
  const parentOf = new Map<string, string>()
  for (const session of sessions) {
    // 专业设计任务是用户自己要点进去干活的地方，不是"围观后台执行现场"。挂到
    // 发起对话下面就会被默认收起的「展开看板对话」藏起来，等于没显示——它按
    // 根节点直接排在对话列表里。
    if (isEliteDesignSession(session)) continue
    const parentId = session.board_task_origin_session_id
    if (!parentId || parentId === session.session_id || !byId.has(parentId)) continue
    // 顺着父链往上走一遍：绕回自己说明数据成了环，这时当它没有父节点，
    // 否则环上的会话谁都不是根，整组都会从侧栏里消失。
    let cursor: string | undefined = parentId
    const walked = new Set<string>([session.session_id])
    while (cursor && !walked.has(cursor)) {
      walked.add(cursor)
      cursor = byId.get(cursor)?.board_task_origin_session_id ?? undefined
    }
    if (cursor) continue
    parentOf.set(session.session_id, parentId)
  }

  const childrenByParent = new Map<string, SidebarSession[]>()
  const roots: SidebarSession[] = []
  for (const session of sessions) {
    const parentId = parentOf.get(session.session_id)
    if (!parentId) {
      roots.push(session)
      continue
    }
    const siblings = childrenByParent.get(parentId)
    if (siblings) siblings.push(session)
    else childrenByParent.set(parentId, [session])
  }
  return { roots, childrenByParent, parentOf }
}

/** 从某个会话一路往上取到根，用来在选中看板对话时自动展开它的祖先。 */
export function factorySessionAncestors(tree: FactorySessionTree, sessionId: string) {
  const ancestors: string[] = []
  let cursor = tree.parentOf.get(sessionId)
  while (cursor) {
    ancestors.push(cursor)
    cursor = tree.parentOf.get(cursor)
  }
  return ancestors
}

interface FactoryWorkspaceSidebarProps {
  currentProject: SidebarProject | null
  currentSessions: SidebarSession[]
  currentSessionsLoading?: boolean
  drafts?: SidebarSession[]
  activeSessionId: string | null
  collapsed: boolean
  creatingConversation: boolean
  onToggle: () => void
  onCreateConversation: (projectId: number) => void | Promise<void>
  onSelectDraft?: (sessionId: string) => void
  onSelectSession: (projectId: number, sessionId: string) => void
  onRenameSession: (projectId: number, sessionId: string, title: string) => Promise<void>
  onRemoveSession: (projectId: number, sessionId: string) => void
  /** 这份实例是悬浮展开覆盖层（而不是真正受控的展开态）：真实的折叠/展开
   * 状态其实还是收起，点"折叠侧边栏"按钮实际触发的是 onToggle——对悬浮层
   * 来说这个 toggle 会把真实状态翻成展开（等于把悬浮"钉"住），跟按钮上写的
   * "折叠"正好相反，所以这份实例要把文案换成如实描述这个动作的"固定展开"。 */
  isHoverPeekOverlay?: boolean
  /** 真正的收窄实例专用：悬浮覆盖层正显示着。真实 resize 把手为了在悬浮态
   * 也能被点到而层级设得比悬浮层高（见下面 resize-line-edge 的 z-50
   * 说明），代价是它会一直盖在悬浮层内容上方——悬浮展开的是一整块连续的
   * 面板，中间凭空多一条可 hover 出高亮的竖线（本该只在收窄边缘出现）会
   * 很突兀。悬浮层已经在显示、且有"固定展开"按钮可以真的展开，这时候不
   * 需要把手也能交互，收起来时才重新露出。 */
  peekOverlayVisible?: boolean
}

/** "浏览结构"状态：置顶筛选、主列表/看板对话展开、草稿区展开——用户在一份
 * 展示态里做的这些选择，悬浮预览应该原样反映，不能悬浮一下就重置。真正
 * 临时的交互态（搜索框内容、正在改名/改标题、正在建/删的确认框）不在这份
 * 里——那些是某次具体操作的中间状态，两份展示之间没必要共享，也不该共享。
 * 由外层 FactoryWorkspaceSidebar 统一持有、传给两份 Impl 实例共用，实现
 * "收起态的 rail 和悬浮展开的覆盖层看到的是同一份浏览进度"。 */
interface FactoryWorkspaceSidebarBrowseState {
  pinnedOnly: boolean
  setPinnedOnly: (updater: boolean | ((current: boolean) => boolean)) => void
  mainListExpandOverride: Map<number, boolean>
  setMainListExpandOverride: (
    updater: Map<number, boolean> | ((current: Map<number, boolean>) => Map<number, boolean>),
  ) => void
  expandedSessionIds: Set<string>
  setExpandedSessionIds: (updater: Set<string> | ((current: Set<string>) => Set<string>)) => void
  showAllSessionProjectIds: Set<number>
  setShowAllSessionProjectIds: (
    updater: Set<number> | ((current: Set<number>) => Set<number>),
  ) => void
  draftsExpanded: boolean
  setDraftsExpanded: (updater: boolean | ((current: boolean) => boolean)) => void
}

type FactoryWorkspaceSidebarImplProps = FactoryWorkspaceSidebarProps &
  FactoryWorkspaceSidebarBrowseState

async function fetchProjects(): Promise<SidebarProject[]> {
  // 与工厂首页/项目页共用 ["agent-board","projects"] 缓存键，必须用同一个规范化
  // fetch：这里以前 !ok 时把 [] 当成功写进共享缓存，别的页面首帧会误渲染成
  // "还没有项目"空态。失败改为抛错，消费方都有 `?? []` 兜底。
  return fetchFactoryProjects()
}

export async function fetchProjectSessions(projectId: number): Promise<SidebarSession[]> {
  const response = await apiFetchResponse(`${API}/projects/${projectId}/sessions`)
  if (!response.ok) return []
  return response.json()
}

async function fetchFactoryDrafts(): Promise<SidebarSession[]> {
  const response = await apiFetchResponse(`${API}/drafts`)
  if (!response.ok) return []
  return response.json()
}

class ProjectDeleteError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function deleteProject(projectId: number): Promise<void> {
  const response = await apiFetchResponse(`${API}/projects/${projectId}`, { method: "DELETE" })
  if (response.ok) return
  const body = await response.json().catch(() => null)
  const detail =
    body && typeof body === "object" && "detail" in body && typeof body.detail === "string"
      ? body.detail
      : ""
  throw new ProjectDeleteError(
    response.status,
    detail || (response.status === 404 ? "项目不存在或你无权删除" : "项目删除失败，请重试"),
  )
}

export function canDeleteFactoryProject(ownerUserId?: string, currentUserId?: string) {
  return Boolean(ownerUserId && currentUserId && ownerUserId === currentUserId)
}

/**
 * 这个项目是不是"别人建好、邀请我加入"的。
 *
 * 项目列表接口只返回我有成员身份的项目（owner 或 member），所以创建者不是我
 * 就等于我是被邀请进来的。判据跟 `canDeleteFactoryProject` 同源，都只比
 * `user_id`——两者分开写会漂移，出现"标签说别人邀请、删除入口却给我"之类
 * 自相矛盾的界面。
 */
export function isInvitedFactoryProject(ownerUserId?: string, currentUserId?: string) {
  return Boolean(ownerUserId && currentUserId && ownerUserId !== currentUserId)
}

/**
 * 标签上写谁邀请的。
 *
 * 优先展示名，其次登录名，都取不到才退回"他人"——列表接口偶尔拿不到用户资料
 * （账号已删、user 表查不到）时不能让标签空成"邀请"两个字。跟 AppDevPage 上
 * 「创建者：X」的兜底顺序保持一致，同一份数据别在两处呈现成不同的人。
 */
/**
 * 项目**创建者**的展示名。
 *
 * 注意它拿到的只有 owner，拿不到"是谁把我加进来的"：台账里成员记录有
 * `added_by`，但项目列表接口不下发。所以这个值只能用来描述创建者，
 * 不要拿去说"某某邀请了你"——同一个项目里任何成员都能加人，Bob 把 Charlie
 * 加进 Alice 的项目时，Charlie 看到的创建者是 Alice，而"邀请人"是 Bob。
 */
export function factoryProjectOwnerLabel(project: {
  owner_display_name?: string | null
  owner_username?: string | null
}): string {
  return project.owner_display_name?.trim() || project.owner_username?.trim() || "他人"
}

/**
 * 「<创建者>的项目」标签。
 *
 * 侧栏有三个入口能列到项目：主列表、收起态的「历史项目」悬浮层、搜索结果。
 * 三处都要标，漏一处就会出现"同一个项目在主列表说别人邀请、在搜索里跟自己的
 * 项目长得一样"——判据和样式都收在这里，别在各入口各写一份。
 *
 * `size` 区分主列表（`xs`，跟对话名同级）和另外两个入口（`sm`，项目名更大）。
 */
export function InvitedProjectBadge({
  project,
  currentUserId,
  size = "xs",
}: {
  project: { user_id?: string | null; owner_display_name?: string | null; owner_username?: string | null }
  currentUserId?: string | null
  size?: "xs" | "sm"
}) {
  if (!isInvitedFactoryProject(project.user_id ?? undefined, currentUserId ?? undefined)) return null
  return (
    <span
      className={[
        // 用 -ml 抵掉父级 gap：标签跟名字是一体的，那段空隙会把它推得像另一个列。
        "shrink-0 truncate rounded-full bg-[hsl(var(--swf-info-soft))] font-medium text-[hsl(var(--swf-info))]",
        size === "xs" ? "-ml-1.5 max-w-[8rem] px-1.5 py-0.5 text-[10px]" : "max-w-[9rem] px-1.5 py-0.5 text-[11px]",
      ].join(" ")}
      title={`这个项目由 ${factoryProjectOwnerLabel(project)} 创建，你以协作成员身份加入`}
    >
      {factoryProjectOwnerLabel(project)}的项目
    </span>
  )
}

export function isFactoryProjectQuery(queryKey: readonly unknown[], projectId: number) {
  return (
    queryKey[0] === "agent-board" &&
    queryKey[1] !== "projects" &&
    queryKey.slice(2).some((value) => String(value) === String(projectId))
  )
}

function projectInitial(name: string) {
  return Array.from(name.trim())[0] ?? "项"
}

function sessionIsVisible(session: SidebarSession) {
  // 智能体自动执行的看板任务是后台运行现场，不放进左侧对话列表；人工接管的
  // 同类任务、以及以前台身份建会话的专业设计任务（is_headless=false）仍需显示。
  return session.session_type !== "agent_board_task" || session.is_headless !== true
}

export function shouldShowFactoryDrafts(collapsed: boolean, draftCount: number) {
  return !collapsed && draftCount > 0
}

function FactoryWorkspaceSidebarImpl({
  currentProject,
  currentSessions,
  currentSessionsLoading = false,
  drafts = [],
  activeSessionId,
  collapsed,
  creatingConversation,
  onToggle,
  onCreateConversation,
  onSelectDraft,
  onSelectSession,
  onRenameSession,
  onRemoveSession,
  isHoverPeekOverlay = false,
  peekOverlayVisible = false,
  pinnedOnly,
  setPinnedOnly,
  mainListExpandOverride,
  setMainListExpandOverride,
  expandedSessionIds,
  setExpandedSessionIds,
  showAllSessionProjectIds,
  setShowAllSessionProjectIds,
  draftsExpanded,
  setDraftsExpanded,
}: FactoryWorkspaceSidebarImplProps) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const storeSessions = useSessionStore((state) => state.sessions)
  const fetchAllSessions = useSessionStore((state) => state.fetchAllSessions)
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const currentUserId = useAuthStore((state) => state.user?.id)
  // 专业设计任务点开的是工作台整页（原型 + 演示 + 与设计智能体对话），不是普通
  // 聊天页——它和别的看板任务会话不一样，用户本来就要进去干活。
  //
  // 侧栏里**每一处**点开会话的地方都要走这里（主列表行、折叠态历史弹层、搜索结果），
  // 它是 onSelectSession 的唯一调用点。绕过去的那处会先跳到项目聊天页、再被页面
  // 二次弹到工作台，留下一个多余的中间页——搜索结果就这么漏过一次。
  const openSessionRow = useCallback(
    (projectId: number, session: SidebarSession) => {
      if (isEliteDesignSession(session)) {
        navigate(eliteDesignStudioPath(session.session_id, projectId))
        return
      }
      onSelectSession(projectId, session.session_id)
    },
    [navigate, onSelectSession],
  )
  // 折叠态历史项目弹层只用点击开合（不挂 hover）：跟收窄 rail 悬浮展开整个
  // 侧栏是两套不冲突的交互，之前挂过 onMouseEnter 自动展开会跟悬浮展开同时
  // 触发，两层悬浮内容叠在一起。
  const [historyOpen, setHistoryOpen] = useState(false)
  // 只喂这个弹层里每个项目自己的展开/收起（跟主列表的 mainListExpandOverride
  // 是两份独立状态，语义不同：这份记「被折叠的」，默认全展开）。
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Set<number>>(() => new Set())
  // 记「用户手动切换过的项目」，默认展开态不查这份 Set，直接算
  // project.id === currentProject?.id——不依赖任何异步到达的集合，天然绕开了
  // 「项目列表异步到达、初始集合里没有新项目」这类同步坑，同时又能做到
  // "默认只展开当前项目"（design.html 侧边栏双态设计要的效果）。
  const isMainListProjectExpanded = (projectId: number) =>
    mainListExpandOverride.get(projectId) ?? projectId === currentProject?.id
  const [sidebarWidth, setSidebarWidth] = useState(readFactorySidebarWidth)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  // 拖拽中途被卸载（路由切走）时兜底释放全站遮罩计数，否则整个页面再也点不动
  // （同 ResizeHandle.tsx 的 releaseIfDragging）。用 ref 读最新值、依赖数组留空：
  // 放进依赖的话每次正常松手都会让 cleanup 多减一次。
  const sidebarResizingRef = useRef(sidebarResizing)
  sidebarResizingRef.current = sidebarResizing
  useEffect(() => {
    return () => {
      if (sidebarResizingRef.current) setPanelResizeDragging(false)
    }
  }, [])
  const resizeStartRef = useRef({
    pointerX: 0,
    width: FACTORY_SIDEBAR_DEFAULT_WIDTH,
    expandedWidth: FACTORY_SIDEBAR_DEFAULT_WIDTH,
  })
  // 拖动过程中的折叠态。props.collapsed 要等父组件重渲染才更新，
  // 中间到达的 pointermove 读到的还是旧值，会把侧栏来回 toggle。
  const draggingCollapsedRef = useRef(collapsed)

  function resizeSidebar(width: number, persist = false) {
    const nextWidth = clampFactorySidebarWidth(width)
    setSidebarWidth(nextWidth)
    if (persist) saveFactorySidebarWidth(nextWidth)
  }

  function syncCollapsedWhileResizing(width: number) {
    const nextCollapsed = width < FACTORY_SIDEBAR_TOGGLE_WIDTH
    if (nextCollapsed === draggingCollapsedRef.current) return
    draggingCollapsedRef.current = nextCollapsed
    onToggle()
  }

  function resizePointerWidth(event: import("react").PointerEvent<HTMLDivElement>) {
    return resizeStartRef.current.width + event.clientX - resizeStartRef.current.pointerX
  }

  function handleResizePointerDown(event: import("react").PointerEvent<HTMLDivElement>) {
    event.preventDefault()
    draggingCollapsedRef.current = collapsed
    resizeStartRef.current = {
      pointerX: event.clientX,
      width: collapsed ? FACTORY_SIDEBAR_COLLAPSED_WIDTH : sidebarWidth,
      expandedWidth: sidebarWidth,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setSidebarResizing(true)
    // 手写把手不经过 ResizeHandle.tsx，要自己成对调用，接入全站拖拽遮罩（app.css）。
    setPanelResizeDragging(true)
  }

  function handleResizePointerMove(event: import("react").PointerEvent<HTMLDivElement>) {
    if (!sidebarResizing) return
    const width = resizePointerWidth(event)
    syncCollapsedWhileResizing(width)
    if (!draggingCollapsedRef.current) resizeSidebar(width)
  }

  function finishSidebarResize(event: import("react").PointerEvent<HTMLDivElement>) {
    if (!sidebarResizing) return
    const width = resizePointerWidth(event)
    syncCollapsedWhileResizing(width)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setSidebarResizing(false)
    setPanelResizeDragging(false)
    // 收回折叠态时把展开宽度还原成拖动前的值：跨过阈值之前的那几帧
    // 已经把它一路钳到了下限 240，不还原的话下次展开就丢了用户调好的宽度。
    if (draggingCollapsedRef.current) {
      setSidebarWidth(resizeStartRef.current.expandedWidth)
      return
    }
    const finalWidth = clampFactorySidebarWidth(width)
    setSidebarWidth(finalWidth)
    saveFactorySidebarWidth(finalWidth)
  }
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingProjectId, setEditingProjectId] = useState<number | null>(null)
  const [sessionTitleDraft, setSessionTitleDraft] = useState("")
  const [sessionTitleSaving, setSessionTitleSaving] = useState(false)
  const [creatingProjectId, setCreatingProjectId] = useState<number | null>(null)
  const [deletingProject, setDeletingProject] = useState<SidebarProject | null>(null)
  const [deletingDraft, setDeletingDraft] = useState<SidebarSession | null>(null)

  const projectsQuery = useQuery({
    queryKey: ["agent-board", "projects"],
    queryFn: fetchProjects,
  })
  // 跟项目列表页头部那份统计同一个 queryKey，react-query 去重，不会多发请求；
  // 放在这里是为了不管当前停在哪个页面（对话中、看板里……）都能在侧边栏看到，
  // 不用先跳回项目列表页才看得到几个服务在线。
  const onlineSummaryQuery = useQuery({
    queryKey: ONLINE_SERVICES_QUERY_KEY,
    queryFn: fetchOnlineServicesSummary,
    refetchInterval: 30_000,
  })
  const onlineSummary = onlineSummaryQuery.data
  const serviceManagerUrl = useBladeOsServiceManagerUrl()
  const draftsQuery = useQuery({
    queryKey: ["agent-board", "drafts"],
    queryFn: fetchFactoryDrafts,
    enabled: drafts.length === 0,
  })
  const visibleDrafts = useMemo(
    () =>
      (drafts.length > 0 ? drafts : (draftsQuery.data ?? []))
        .slice()
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [drafts, draftsQuery.data],
  )
  const templatesQuery = useQuery({
    queryKey: ["app-dev", "templates"],
    queryFn: () => appDevTemplatesApi.list({ limit: 100 }),
    enabled: searchOpen,
    staleTime: 5 * 60 * 1000,
  })
  const projects = useMemo(() => {
    const items = projectsQuery.data ?? []
    const withCurrent = currentProject && !items.some((project) => project.id === currentProject.id)
      ? [currentProject, ...items]
      : items
    return [...withCurrent].sort(
      (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
    )
  }, [currentProject, projectsQuery.data])

  const sessionQueries = useQueries({
    queries: projects.map((project) => ({
      queryKey: queryKeys.agentBoard.projectSessions(project.id),
      queryFn: () => fetchProjectSessions(project.id),
      staleTime: 30_000,
      // 主列表默认只有当前项目展开，其余项目收起时不用拉会话列表——展开了
      // 才拉，跟主列表的默认折叠态保持一致，顺带省掉一堆没人看的请求。
      // historyOpen 覆盖折叠态历史项目弹层，跟主列表展开状态无关。
      enabled:
        searchOpen ||
        historyOpen ||
        (!collapsed &&
          project.id !== currentProject?.id &&
          isMainListProjectExpanded(project.id)),
    })),
  })
  const sessionsByProjectId = useMemo(() => {
    const result = new Map<number, SidebarSession[]>()
    projects.forEach((project, index) => {
      const sessions = project.id === currentProject?.id
        ? currentSessions
        : (sessionQueries[index]?.data ?? [])
      result.set(
        project.id,
        sessions
          .filter(sessionIsVisible)
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
      )
    })
    return result
  }, [currentProject?.id, currentSessions, projects, sessionQueries])

  const sessionTreeByProjectId = useMemo(() => {
    const result = new Map<number, FactorySessionTree>()
    for (const [projectId, sessions] of sessionsByProjectId) {
      result.set(projectId, buildFactorySessionTree(sessions))
    }
    return result
  }, [sessionsByProjectId])

  // 这里原来有个 effect 负责「把当前项目补进展开集合」。默认全展开之后它没有
  // 意义了——不需要谁去补，展开是默认值本身。

  // 看板对话默认收起：平时只看自己开的对话。选中的正好是某条看板对话时（比如
  // 从看板卡片点进来），把它的祖先展开，否则侧栏里看不到自己现在停在哪。
  useEffect(() => {
    if (!activeSessionId) return
    let ancestors: string[] = []
    for (const tree of sessionTreeByProjectId.values()) {
      ancestors = factorySessionAncestors(tree, activeSessionId)
      if (ancestors.length > 0) break
    }
    if (ancestors.length === 0) return
    setExpandedSessionIds((current) => {
      if (ancestors.every((id) => current.has(id))) return current
      const next = new Set(current)
      for (const id of ancestors) next.add(id)
      return next
    })
  }, [activeSessionId, sessionTreeByProjectId, setExpandedSessionIds])

  useEffect(() => {
    if (!searchOpen) return
    setSearchQuery("")
  }, [searchOpen])

  const getSessionTitle = (session: SidebarSession) => {
    const intent = storeSessions.find((item) => item.id === session.session_id)?.intent?.trim()
    return intent || session.label || "未命名"
  }

  // 本人会话：无拥有者信息（老会话）或拥有者就是当前用户
  const isOwnSession = (session: SidebarSession) =>
    !session.owner_user_id || session.owner_user_id === currentUserId

  // 置顶的项目排在最前；开着「置顶」筛选时只留置顶项目。
  const visibleProjects = (pinnedOnly ? projects.filter((project) => project.is_favorite) : projects)
    .slice()
    .sort((a, b) => (a.is_favorite === b.is_favorite ? 0 : a.is_favorite ? -1 : 1))
  const normalizedSearch = searchQuery.trim().toLowerCase()
  const searchProjectResults = projects.filter((project) =>
    !normalizedSearch || `${project.name} ${project.description}`.toLowerCase().includes(normalizedSearch),
  )
  const searchTemplateResults = (templatesQuery.data?.items ?? []).filter((template) =>
    !normalizedSearch ||
    `${template.title} ${template.summary} ${template.category.label}`.toLowerCase().includes(normalizedSearch),
  )
  const searchSessionResults = projects
    .flatMap((project) =>
      (sessionsByProjectId.get(project.id) ?? [])
        .filter((session) => !normalizedSearch || getSessionTitle(session).toLowerCase().includes(normalizedSearch))
        .map((session) => ({ project, session })),
    )
    .sort((a, b) => Date.parse(b.session.created_at) - Date.parse(a.session.created_at))
  const searchResultsLoading =
    searchProjectResults.length === 0 &&
    searchTemplateResults.length === 0 &&
    searchSessionResults.length === 0 &&
    (projectsQuery.isPending ||
      templatesQuery.isPending ||
      sessionQueries.some((query) => query.isPending && query.fetchStatus === "fetching"))

  const beginRenameSession = (projectId: number, session: SidebarSession) => {
    setEditingProjectId(projectId)
    setEditingSessionId(session.session_id)
    setSessionTitleDraft(getSessionTitle(session))
  }

  const saveSessionTitle = async () => {
    const projectId = editingProjectId
    const sessionId = editingSessionId
    const nextTitle = sessionTitleDraft.trim()
    if (projectId === null || !sessionId || !nextTitle || sessionTitleSaving) return
    setSessionTitleSaving(true)
    try {
      await onRenameSession(projectId, sessionId, nextTitle)
      setEditingSessionId(null)
      setEditingProjectId(null)
    } finally {
      setSessionTitleSaving(false)
    }
  }

  const createConversationForProject = async (projectId: number) => {
    if (creatingProjectId !== null || creatingConversation) return
    setCreatingProjectId(projectId)
    try {
      await onCreateConversation(projectId)
    } catch (error) {
      // 建对话失败时必须让用户看到，否则点击后没有任何反馈。
      toast.error(error instanceof Error ? error.message : "新建对话失败，请重试")
    } finally {
      setCreatingProjectId(null)
    }
  }

  const deleteProjectMutation = useMutation({
    mutationFn: (project: SidebarProject) => deleteProject(project.id),
    onSuccess: (_result, project) => {
      setDeletingProject(null)
      setCollapsedProjectIds((current) => {
        const next = new Set(current)
        next.delete(project.id)
        return next
      })
      setMainListExpandOverride((current) => {
        if (!current.has(project.id)) return current
        const next = new Map(current)
        next.delete(project.id)
        return next
      })
      setShowAllSessionProjectIds((current) => {
        const next = new Set(current)
        next.delete(project.id)
        return next
      })
      queryClient.setQueryData<SidebarProject[]>(["agent-board", "projects"], (current) =>
        current?.filter((item) => item.id !== project.id),
      )
      queryClient.removeQueries({
        predicate: (query) => isFactoryProjectQuery(query.queryKey, project.id),
      })
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      void fetchAllSessions().catch(() => {})
      if (currentProject?.id === project.id) {
        clearActiveSession()
        navigate("/projects")
      }
      toast.success("项目已删除")
    },
    onError: (error) => {
      if (error instanceof ProjectDeleteError && error.status === 404) {
        void queryClient.invalidateQueries({ queryKey: ["agent-board", "projects"] })
      }
      toast.error(error instanceof Error ? error.message : "项目删除失败，请重试")
    },
  })

  // 草稿没有项目记录，删的是会话本身；deleteWorkspace 一起清掉它的工作目录，
  // 否则草稿删完只是从列表消失，文件还留在磁盘上。
  const deleteDraftMutation = useMutation({
    mutationFn: (draft: SidebarSession) =>
      useSessionStore.getState().deleteSession(draft.session_id, { deleteWorkspace: true }),
    onSuccess: (_result, draft) => {
      setDeletingDraft(null)
      void queryClient.invalidateQueries({ queryKey: ["agent-board", "drafts"] })
      if (draft.session_id === activeSessionId) {
        clearActiveSession()
        navigate("/projects")
      }
      toast.success("草稿已删除")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "删除草稿失败，请重试")
    },
  })

  const renderSessionRow = (project: SidebarProject, session: SidebarSession, depth = 0) => {
    const active = project.id === currentProject?.id && session.session_id === activeSessionId
    const boardSessions =
      sessionTreeByProjectId.get(project.id)?.childrenByParent.get(session.session_id) ?? []
    const boardSessionsExpanded = expandedSessionIds.has(session.session_id)
    return (
      <div key={session.session_id} className="flex flex-col gap-px">
        {/* 底色挂在整行上，不是挂在文字那层。原来选中态是文字外面一个小圆角块，
            和悬停时整行变色对不上；Manus 两种状态都是整行。 */}
        <div
          className={`hover-row group/session flex items-center rounded-[10px] ${
            active
              ? "bg-sidebar-item-active [--hover-row-surface:hsl(var(--sidebar-item-active))]"
              : "hover:bg-sidebar-item-hover hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]"
          }`}
          // depth 0（项目自己的根会话）也要缩进一级——之前是 depth>0 才缩进，
          // 根会话跟项目行完全对齐，看不出"这是项目底下的对话"这层嵌套关系。
          style={{ marginLeft: (depth + 1) * 14 }}
        >
          {boardSessions.length > 0 ? (
            <button
              type="button"
              onClick={() =>
                setExpandedSessionIds((current) => {
                  const next = new Set(current)
                  if (next.has(session.session_id)) next.delete(session.session_id)
                  else next.add(session.session_id)
                  return next
                })
              }
              className="grid h-9 w-6 shrink-0 place-items-center text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              title={
                boardSessionsExpanded
                  ? "收起看板对话"
                  : `展开看板对话（${boardSessions.length}）`
              }
              aria-label={
                boardSessionsExpanded
                  ? "收起看板对话"
                  : `展开看板对话（${boardSessions.length}）`
              }
              aria-expanded={boardSessionsExpanded}
            >
              <ChevronRight
                size={12}
                className={
                  boardSessionsExpanded ? "rotate-90 transition-transform" : "transition-transform"
                }
              />
            </button>
          ) : (
            // 没有看板对话的行也留出同宽的位置，否则同一层的会话名会错开。
            <span className="h-9 w-6 shrink-0" aria-hidden="true" />
          )}
          {editingSessionId === session.session_id ? (
            <input
              // biome-ignore lint/a11y/noAutofocus: inline rename should be immediately editable
              autoFocus
              value={sessionTitleDraft}
              disabled={sessionTitleSaving}
              onChange={(event) => setSessionTitleDraft(event.target.value)}
              onBlur={() => setEditingSessionId(null)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void saveSessionTitle()
                }
                if (event.key === "Escape") {
                  event.preventDefault()
                  setEditingSessionId(null)
                }
              }}
              className="mx-1 h-8 min-w-0 flex-1 rounded-[8px] border border-sidebar-border bg-[hsl(var(--background))] px-2 text-xs outline-none focus:border-[hsl(var(--ring))]"
            />
          ) : (
            <button
              type="button"
              onClick={() => openSessionRow(project.id, session)}
              className="flex h-9 min-w-0 flex-1 items-center gap-2 pr-2 text-left"
            >
              {isEliteDesignSession(session) ? (
                <WandSparkles size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
              ) : (
                <MessageSquare size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
              )}
              <span
                className={`min-w-0 flex-1 truncate text-xs ${
                  active ? "text-[hsl(var(--foreground))]" : "text-[hsl(var(--secondary-foreground))]"
                }`}
              >
                {getSessionTitle(session)}
              </span>
              {boardSessions.length > 0 && !boardSessionsExpanded ? (
                <span
                  className="shrink-0 rounded-full border border-border bg-muted px-1 py-0.5 text-[8px] font-medium text-[hsl(var(--muted-foreground))]"
                  title={`这次对话发起了 ${boardSessions.length} 个看板对话`}
                >
                  看板 {boardSessions.length}
                </span>
              ) : null}
              {session.board_task_id != null ? (
                <span
                  className="shrink-0 rounded-full border border-border bg-muted px-1 py-0.5 text-[8px] font-medium text-foreground"
                  title={`看板任务 #${session.board_task_id}`}
                >
                  #{session.board_task_id}
                </span>
              ) : null}
              {session.owner_user_id && session.owner_user_id !== currentUserId
                ? (() => {
                    const ownerName =
                      session.owner_display_name?.trim() || session.owner_username || "他人"
                    return (
                      <span
                        className="shrink-0 rounded-full bg-[hsl(var(--muted))] px-1 py-0.5 text-[8px] text-[hsl(var(--muted-foreground))]"
                        title={`会话拥有者：${ownerName}`}
                      >
                        {Array.from(ownerName).length > 3
                          ? `${Array.from(ownerName).slice(0, 3).join("")}…`
                          : ownerName}
                      </span>
                    )
                  })()
                : null}
            </button>
          )}
          <div className="hover-row-actions pr-1">
            {isOwnSession(session) ? <SessionBranchesButton session={session} sessionId={session.session_id} onCheckout={() => openSessionRow(project.id, session)} /> : null}
            <IconButton
              icon={Pencil}
              label="修改对话名称"
              size="sm"
              onClick={() => beginRenameSession(project.id, session)}
            />
            {/* 专业设计任务不给删除入口：这个按钮删的是会话本身，而看板卡片还
                指着它、还记着一次成功交付——删掉之后工作台打不开、
                `blade elite-design export` 找不到工作区、设计过程也没了，全是
                不可逆的。要清理请从看板上处理整张卡片。 */}
            {isEliteDesignSession(session) ? null : (
              <IconButton
                icon={Trash2}
                label="从项目中移除"
                size="sm"
                tone="danger"
                onClick={() => onRemoveSession(project.id, session.session_id)}
              />
            )}
          </div>
        </div>
        {boardSessionsExpanded
          ? boardSessions.map((child) => renderSessionRow(project, child, depth + 1))
          : null}
      </div>
    )
  }

  return (
    <aside
      className={`group/rail relative flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar-bg text-sidebar-foreground ${
        sidebarResizing ? "select-none transition-none" : "motion-panel"
      }`}
      style={{
        width: isMobile ? "100%" : collapsed ? FACTORY_SIDEBAR_COLLAPSED_WIDTH : sidebarWidth,
      }}
    >
      {/* 折叠态也保留把手，这样细长条能直接拖开，不用先找到展开按钮；悬浮
          覆盖层不给把手——它强制 collapsed=false 渲染，拖过阈值/按方向键
          会走到 onToggle，那个调用触达的是真实状态，会把悬浮"钉"成真的
          展开，跟点按钮误触发那个问题是同一个根子，这里直接不给交互入口。
          收窄实例自己这份把手不在悬浮态隐藏（隐藏了又会重新挡不到，见下面
          z-50 那处说明，Codex 已经指出过一次），只在悬浮态压掉它 hover 才
          出的那条高亮线（下面 data-suppress-hover-line）：这条线本来只该
          在收窄边缘出现，悬浮展开时它会凭空贯穿一整块连续的宽面板，很
          突兀；压掉的只是被动划过时的视觉提示，真正按住拖（data-active）
          时不受影响，照常拖得动。 */}
      {!isMobile && !isHoverPeekOverlay ? (
        <hr
          aria-label={collapsed ? "拖动展开软件工厂侧栏" : "调整软件工厂侧栏宽度"}
          aria-orientation="vertical"
          aria-valuemin={FACTORY_SIDEBAR_COLLAPSED_WIDTH}
          aria-valuemax={FACTORY_SIDEBAR_MAX_WIDTH}
          aria-valuenow={Math.round(collapsed ? FACTORY_SIDEBAR_COLLAPSED_WIDTH : sidebarWidth)}
          tabIndex={0}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishSidebarResize}
          onPointerCancel={finishSidebarResize}
          onDoubleClick={() => {
            if (collapsed) onToggle()
            resizeSidebar(FACTORY_SIDEBAR_DEFAULT_WIDTH, true)
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
            event.preventDefault()
            const growing = event.key === "ArrowRight"
            if (collapsed) {
              if (growing) onToggle()
              return
            }
            if (!growing && sidebarWidth <= FACTORY_SIDEBAR_MIN_WIDTH) {
              onToggle()
              return
            }
            resizeSidebar(sidebarWidth + (growing ? 16 : -16), true)
          }}
          data-active={sidebarResizing ? "true" : undefined}
          // 悬浮层正显示着时压掉 hover 才出的那条高亮线（见上面的说明；对应
          // CSS 在 app.css 的 resize-line-edge 规则旁边），不影响实际拖拽——
          // data-active 走的是独立判断，真按住拖的时候这个属性管不到它。
          data-suppress-hover-line={peekOverlayVisible ? "true" : undefined}
          // 悬浮展开时压到悬浮覆盖层（z-40）之下，覆盖层内容优先能被点到；
          // 代价是折叠态不能靠拖拽展开，只能双击或点展开按钮。之前固定 z-50
          // 高于覆盖层，悬浮层里贴着这条窄边的内容会被误点成把手（用户反馈）。
          className={cn(
            "resize-line-edge absolute -right-1 top-0 h-full w-2 cursor-[ew-resize] border-0 bg-transparent outline-none",
            peekOverlayVisible ? "z-30" : "z-50",
          )}
          style={{ cursor: "ew-resize" }}
          title={collapsed ? "拖动展开侧栏" : "拖动调整侧栏宽度，双击恢复默认"}
        />
      ) : null}
      <div
        className={`flex shrink-0 items-center ${
          collapsed ? "h-12 justify-center" : "h-14 px-3"
        }`}
      >
        {/* 折叠时这个位置只放得下一个控件，所以让它一物两用：静止显示 Logo，
            鼠标进入整条细长条（或键盘聚焦到它）时换成折叠图标，点击即展开。
            触发范围取整条侧栏而不是 Logo 本身，省得为了展开还要瞄准那 32 像素。
            展开态恢复成"回首页"。 */}
        <button
          type="button"
          onClick={() => (collapsed ? onToggle() : navigate("/projects"))}
          className={`group/brand flex min-w-0 items-center gap-2 rounded-[8px] ${
            collapsed ? "relative grid h-8 w-8 shrink-0 place-items-center transition-colors hover:bg-sidebar-item-hover" : ""
          }`}
          title={collapsed ? "展开侧边栏" : "软件工厂首页"}
          aria-label={collapsed ? "展开侧边栏" : "软件工厂首页"}
        >
          <img
            src={SOFTWARE_FACTORY_SCENE.icon}
            alt=""
            className={`block h-8 w-8 shrink-0 object-contain grayscale ${
              collapsed
                ? "transition-opacity group-hover/rail:opacity-0 group-focus-visible/brand:opacity-0"
                : ""
            }`}
          />
          {collapsed ? (
            <PanelLeft
              size={16}
              aria-hidden="true"
              className="absolute text-[hsl(var(--foreground))] opacity-0 transition-opacity group-hover/rail:opacity-100 group-focus-visible/brand:opacity-100"
            />
          ) : (
            <span className="flex min-w-0 flex-col items-start">
              <span className="max-w-full truncate text-[15px] font-semibold leading-tight">
                {SOFTWARE_FACTORY_SCENE.title}
              </span>
              <VersionBadge className="mt-0.5" />
            </span>
          )}
        </button>
        {!collapsed ? <div className="ml-auto" /> : null}
        {!collapsed ? (
          <IconButton icon={Search} label="搜索" onClick={() => setSearchOpen(true)} />
        ) : null}
        {!collapsed ? (
          <button
            type="button"
            onClick={onToggle}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
            title={isHoverPeekOverlay ? "固定展开侧边栏" : "折叠侧边栏"}
          >
            <PanelLeft size={16} />
          </button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
        <nav className="mt-1 space-y-0.5">
          {collapsed ? (
            <>
              <SidebarAction collapsed icon={<Search size={16} />} label="搜索" onClick={() => setSearchOpen(true)} />
              {currentProject ? (
                <button
                  type="button"
                  onClick={() => void createConversationForProject(currentProject.id)}
                  disabled={creatingConversation || creatingProjectId !== null}
                  className="flex h-9 w-full items-center justify-center rounded-[8px] hover:bg-sidebar-item-hover disabled:opacity-60"
                  title="新建对话"
                >
                  {creatingProjectId === currentProject.id ? (
                    <Loader2 size={18} className="animate-spin" />
                  ) : (
                    <MessageSquarePlus size={18} />
                  )}
                </button>
              ) : null}
            </>
          ) : null}
          <SidebarAction
            collapsed={collapsed}
            icon={<FolderOpen size={18} />}
            label="项目"
            onClick={() => {
              setPinnedOnly(false)
              navigate("/projects/list")
            }}
            trailing={
              !collapsed &&
              serviceManagerUrl &&
              onlineSummary?.configured &&
              onlineSummary.online > 0 ? (
                <button
                  type="button"
                  onClick={() => openBladeOsServiceManager(serviceManagerUrl)}
                  title="在新标签页打开「服务与应用管理」"
                  className="ml-auto shrink-0 rounded-full bg-[hsl(var(--swf-success-soft))] px-2 py-0.5 text-[10px] font-medium leading-snug text-[hsl(var(--swf-success))] ring-1 ring-[hsl(var(--swf-success)/0.3)] transition-colors hover:ring-[hsl(var(--swf-success)/0.6)]"
                >
                  {onlineSummary.online} 个在线
                </button>
              ) : null
            }
          />
          <SidebarAction
            collapsed={collapsed}
            icon={<FileText size={18} />}
            label="模板"
            onClick={() => navigate("/projects/templates")}
          />
          <SidebarAction
            collapsed={collapsed}
            active={pinnedOnly}
            icon={<Pin size={18} />}
            label="置顶"
            onClick={() => setPinnedOnly((current) => !current)}
          />
        </nav>

        <div className="my-3 border-t border-sidebar-border" />

        {!collapsed ? (
          <div className="flex h-9 items-center justify-between gap-3 pl-2.5 pr-0.5 text-[13px] font-medium leading-[18px] tracking-[-0.09px] text-[hsl(var(--muted-foreground))]">
            <span id="factory-sidebar-projects-heading">
              {pinnedOnly ? "置顶项目" : "项目"}
            </span>
            <button
              type="button"
              onClick={() => navigate("/projects")}
              className="grid h-6 w-6 place-items-center rounded-[8px] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
              title="新建项目"
            >
              <Plus size={14} />
            </button>
          </div>
        ) : null}

        {collapsed ? (
          <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
            <PopoverAnchor asChild>
              <button
                type="button"
                onClick={() => setHistoryOpen((open) => !open)}
                className={`grid h-10 w-full place-items-center rounded-[8px] transition-colors hover:bg-sidebar-item-hover ${
                  historyOpen ? "bg-sidebar-item-active text-[hsl(var(--foreground))]" : ""
                }`}
                title="历史项目"
                aria-label="历史项目"
                aria-expanded={historyOpen}
              >
                <ListTodo size={18} />
              </button>
            </PopoverAnchor>
            <PopoverContent
              side="right"
              align="start"
              sideOffset={2}
              className="max-h-[min(72vh,640px)] w-[328px] gap-0 overflow-hidden p-0"
            >
              <div className="min-h-0 overflow-y-auto p-2">
                {projectsQuery.isPending ? (
                  <FactorySidebarProjectsLoading count={4} />
                ) : projectsQuery.isError ? (
                  <p className="px-3 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
                    历史项目暂时无法读取
                  </p>
                ) : visibleProjects.length === 0 ? (
                  <p className="px-3 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
                    还没有历史项目
                  </p>
                ) : (
                  visibleProjects.map((project) => {
                    const expanded = !collapsedProjectIds.has(project.id)
                    // 这个悬浮层是收起态的快速跳转入口，只列根对话；看板对话要展开
                    // 侧栏才看得到，跟展开态的规则保持一致。
                    const sessions =
                      sessionTreeByProjectId.get(project.id)?.roots ??
                      sessionsByProjectId.get(project.id) ??
                      []
                    return (
                      <div key={project.id} className="mb-1">
                        <div className="flex items-center rounded-[8px] hover:bg-sidebar-item-hover">
                          <button
                            type="button"
                            onClick={() => {
                              setCollapsedProjectIds((current) => {
                                const next = new Set(current)
                                if (next.has(project.id)) next.delete(project.id)
                                else next.add(project.id)
                                return next
                              })
                            }}
                            className="grid h-9 w-8 shrink-0 place-items-center text-[hsl(var(--muted-foreground))]"
                            title={expanded ? "收起历史对话" : "展开历史对话"}
                            aria-label={expanded ? "收起历史对话" : "展开历史对话"}
                          >
                            <ChevronRight
                              size={14}
                              className={expanded ? "rotate-90 transition-transform" : "transition-transform"}
                            />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setHistoryOpen(false)
                              navigate(factoryProjectPath(project.id))
                            }}
                            className="flex h-9 min-w-0 flex-1 items-center gap-2 pr-2 text-left"
                            title={project.name}
                          >
                            <span className="grid h-6 w-6 shrink-0 place-items-center text-[hsl(var(--muted-foreground))]">
                              {expanded ? <FolderOpen size={16} /> : <Folder size={16} />}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                              {project.name}
                            </span>
                            <InvitedProjectBadge
                              project={project}
                              currentUserId={currentUserId}
                              size="sm"
                            />
                          </button>
                        </div>
                        {expanded ? (
                          <div className="ml-4 border-l border-sidebar-border pl-3">
                            {sessions.length > 0 ? (
                              sessions.map((session) => (
                                <button
                                  key={session.session_id}
                                  type="button"
                                  onClick={() => {
                                    setHistoryOpen(false)
                                    openSessionRow(project.id, session)
                                  }}
                                  className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[8px] px-2 py-1 text-left text-[12px] text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
                                  title={getSessionTitle(session)}
                                >
                                  {isEliteDesignSession(session) ? (
                                    <WandSparkles size={12} className="shrink-0" />
                                  ) : (
                                    <MessageSquare size={12} className="shrink-0" />
                                  )}
                                  <span className="min-w-0 flex-1 truncate">{getSessionTitle(session)}</span>
                                </button>
                              ))
                            ) : sessionQueries[projects.findIndex((item) => item.id === project.id)]?.isLoading ? (
                              <p className="px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">正在加载对话…</p>
                            ) : (
                              <p className="px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">暂无历史对话</p>
                            )}
                          </div>
                        ) : null}
                      </div>
                    )
                  })
                )}
              </div>
            </PopoverContent>
          </Popover>
        ) : (
        // 行之间只留 1px：行高已经是 36px，靠留白分隔就够了，再加间距会把
        // 同一组的项拆散成一块块。
        <section
          aria-labelledby="factory-sidebar-projects-heading"
          className="flex flex-col gap-px"
        >
          {projectsQuery.isPending && visibleProjects.length === 0 ? (
            <FactorySidebarProjectsLoading />
          ) : projectsQuery.isError && visibleProjects.length === 0 ? (
            <p className="px-2 py-3 text-[13px] text-[hsl(var(--muted-foreground))]">
              项目列表暂时无法读取
            </p>
          ) : visibleProjects.map((project) => {
            const expanded = isMainListProjectExpanded(project.id)
            const sessions = sessionsByProjectId.get(project.id) ?? []
            const projectIndex = projects.findIndex((item) => item.id === project.id)
            const sessionsLoading = project.id === currentProject?.id
              ? currentSessionsLoading
              : Boolean(sessionQueries[projectIndex]?.isPending)
            const showAllSessions = showAllSessionProjectIds.has(project.id)
            // 只铺开根节点：看板对话跟在各自的发起对话下面，由那一行自己控制展开。
            const tree = sessionTreeByProjectId.get(project.id)
            const rootSessions = tree?.roots ?? sessions
            // 按整棵子树判「本人」：任务可能是别人的对话发起、指派给我，我认领后
            // 那条看板对话归我。只看根节点的话，我自己的对话会跟着别人的根一起被
            // 折进「其他人会话」，在自己的列表里凭空消失。
            const isOwnSubtree = (item: SidebarSession): boolean =>
              isOwnSession(item) ||
              (tree?.childrenByParent.get(item.session_id) ?? []).some(isOwnSubtree)
            const ownSessions = rootSessions.filter(isOwnSubtree)
            const otherSessions = rootSessions.filter((item) => !isOwnSubtree(item))
            const activeAncestors = new Set(
              tree && activeSessionId ? factorySessionAncestors(tree, activeSessionId) : [],
            )
            // 折叠时仍保留当前选中的他人会话（可能是正在只读查看的会话）；选中的
            // 是它底下的看板对话时也要留着，否则那条链整个看不见。
            const shownOtherSessions = showAllSessions
              ? otherSessions
              : otherSessions.filter(
                  (item) =>
                    item.session_id === activeSessionId || activeAncestors.has(item.session_id),
                )
            // 项目行的底色只表达「选中」，不表达「展开」。展开由左侧箭头的
            // 旋转表达；两者共用 bg-sidebar-item-active 的话，停在
            // /p/:id/chat/:sessionId 时当前项目默认展开、当前会话又选中，
            // 同一时刻会有两行亮着，看不出到底选中了谁。
            // 项目本身被选中 = 它就是当前项目、且当前没有选中它底下的会话
            // （草稿也走同一个 activeSessionId，一并覆盖）。
            const projectSelected = project.id === currentProject?.id && !activeSessionId
            return (
              <div key={project.id}>
                <div
                  className={cn(
                    "hover-row group/project flex items-center rounded-[8px] hover:bg-sidebar-item-hover hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]",
                    projectSelected &&
                      "bg-sidebar-item-active [--hover-row-surface:hsl(var(--sidebar-item-active))]",
                  )}
                >
                  {!collapsed ? (
                    <button
                      type="button"
                      onClick={() => {
                        setMainListExpandOverride((current) => {
                          const next = new Map(current)
                          next.set(project.id, !isMainListProjectExpanded(project.id))
                          return next
                        })
                      }}
                      className="grid h-9 w-6 shrink-0 place-items-center text-[hsl(var(--muted-foreground))]"
                      title={expanded ? "收起对话" : "展开对话"}
                    >
                      <ChevronRight
                        size={14}
                        className={expanded ? "rotate-90 transition-transform" : "transition-transform"}
                      />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      if (collapsed) {
                        onToggle()
                        return
                      }
                      navigate(factoryProjectPath(project.id))
                    }}
                    className={`flex h-9 min-w-0 flex-1 items-center text-left ${collapsed ? "justify-center" : "gap-3 pr-2"}`}
                    title={project.name}
                  >
                    <span className="grid h-[18px] w-[18px] shrink-0 place-items-center text-[hsl(var(--muted-foreground))]">
                      {expanded ? <FolderOpen size={18} /> : <Folder size={18} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs">{project.name}</span>
                    {/* 别人创建、邀请我加入的项目标一下来源：列表里"我的"和"别人拉我进来的"
                        混在一起，不标的话点进去才发现不是自己的，权限差异要事后才暴露。
                        窄栏（collapsed）下整行只剩一个图标，标签没地方放也不该放。 */}
                    {!collapsed ? (
                      <InvitedProjectBadge project={project} currentUserId={currentUserId} />
                    ) : null}
                  </button>
                  {!collapsed ? (
                    <div
                      className="hover-row-actions pr-1"
                      data-visible={creatingProjectId === project.id ? "true" : undefined}
                    >
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation()
                          void createConversationForProject(project.id)
                        }}
                        disabled={creatingConversation || creatingProjectId !== null}
                        className="grid h-7 w-7 place-items-center rounded-[8px] text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))] disabled:pointer-events-none"
                        title="新建对话"
                        aria-label="新建对话"
                      >
                        {creatingProjectId === project.id ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <MessageSquarePlus size={14} />
                        )}
                      </button>
                      {canDeleteFactoryProject(project.user_id, currentUserId) ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              className="grid h-7 w-7 place-items-center rounded-[8px] text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-active hover:text-[hsl(var(--foreground))]"
                              title="项目操作"
                              aria-label={`${project.name} 项目操作`}
                            >
                              <MoreHorizontal size={14} />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="min-w-32">
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => setDeletingProject(project)}
                            >
                              <Trash2 size={14} />
                              删除项目
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* 缩进靠子项自己的 pl-6，不画竖线：竖线要占一列宽度，行悬停时
                    背景在竖线处断开，而缩进本身已经把层级说清楚了。 */}
                {!collapsed && expanded ? (
                  <div className="flex flex-col gap-px">
                    {ownSessions.map((session) => renderSessionRow(project, session))}
                    {otherSessions.length > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          setShowAllSessionProjectIds((current) => {
                            const next = new Set(current)
                            if (next.has(project.id)) next.delete(project.id)
                            else next.add(project.id)
                            return next
                          })
                        }
                        className="flex h-9 w-full items-center gap-2 rounded-[10px] pl-6 pr-2 text-[13px] text-[hsl(var(--muted-foreground))] hover:bg-sidebar-item-hover hover:text-[hsl(var(--foreground))]"
                      >
                        <ChevronRight
                          size={12}
                          style={{
                            transitionDuration: "var(--motion-duration-fast)",
                            transitionTimingFunction: "var(--motion-ease-enter)",
                          }}
                          className={cn("shrink-0 transition-transform", showAllSessions && "rotate-90")}
                        />
                        <span className="truncate">
                          {showAllSessions
                            ? "折叠其他人会话"
                            : `展开其他人会话（${otherSessions.length}）`}
                        </span>
                      </button>
                    ) : null}
                    {shownOtherSessions.map((session) => renderSessionRow(project, session))}
                    {sessions.length === 0 && sessionsLoading ? (
                      <FactorySidebarSessionsLoading />
                    ) : null}
                    {sessions.length === 0 && !sessionsLoading ? (
                      <p className="py-2 pl-6 pr-2 text-[13px] text-[hsl(var(--muted-foreground))]">暂无对话</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })}
        </section>
        )}

        {shouldShowFactoryDrafts(collapsed, visibleDrafts.length) ? (
          <section aria-labelledby="factory-sidebar-drafts-heading" className="mb-3">
            <button
              type="button"
              onClick={() => setDraftsExpanded((expanded) => !expanded)}
              className="flex h-9 w-full items-center gap-3 pl-2.5 pr-0.5 text-left text-[13px] font-medium leading-[18px] tracking-[-0.09px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              title={draftsExpanded ? "收起草稿" : "展开草稿"}
              aria-expanded={draftsExpanded}
            >
              <span id="factory-sidebar-drafts-heading">草稿</span>
              <span className="ml-auto tabular-nums">{visibleDrafts.length}</span>
              <ChevronRight
                size={14}
                style={{
                  transitionDuration: "var(--motion-duration-fast)",
                  transitionTimingFunction: "var(--motion-ease-enter)",
                }}
                className={cn("ml-1 transition-transform", draftsExpanded && "rotate-90")}
              />
            </button>
            <div className={cn("motion-reveal", draftsExpanded && "open")}>
              <div className="motion-reveal-inner" inert={!draftsExpanded || undefined}>
                <div className="max-h-48 overflow-y-auto">
                  {visibleDrafts.map((draft) => {
                    const active = draft.session_id === activeSessionId
                    return (
                      <div
                        key={draft.session_id}
                        className={`hover-row group/draft flex items-center rounded-[10px] ${
                          active
                            ? "bg-sidebar-item-active [--hover-row-surface:hsl(var(--sidebar-item-active))]"
                            : "hover:bg-sidebar-item-hover hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectDraft?.(draft.session_id)}
                          className={`flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] pl-2 pr-2 text-left text-xs ${
                            active
                              ? "text-[hsl(var(--foreground))]"
                              : "text-[hsl(var(--secondary-foreground))] group-hover/draft:text-[hsl(var(--foreground))]"
                          }`}
                          title={getSessionTitle(draft)}
                        >
                          <MessageSquare size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                          <span className="min-w-0 flex-1 truncate">{getSessionTitle(draft)}</span>
                        </button>
                        <div className="hover-row-actions pr-1">
                          <SessionBranchesButton session={draft} sessionId={draft.session_id} onCheckout={() => onSelectDraft?.(draft.session_id)} />
                          <IconButton
                            icon={Trash2}
                            label="删除草稿"
                            size="sm"
                            tone="danger"
                            onClick={() => setDeletingDraft(draft)}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </section>
        ) : null}

      </div>

      <div className={`shrink-0 p-2 ${collapsed ? "flex justify-center" : ""}`}>
        <SidebarUserFooter variant={collapsed ? "rail" : "expanded"} />
      </div>

      <AlertDialog.Root
        open={deletingDraft !== null}
        onOpenChange={(open) => {
          if (!open && !deleteDraftMutation.isPending) setDeletingDraft(null)
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="fixed inset-0 z-[70] bg-black/35 backdrop-blur-[1px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
          <AlertDialog.Content
            onEscapeKeyDown={(event) => {
              if (deleteDraftMutation.isPending) event.preventDefault()
            }}
            className="fixed left-1/2 top-1/2 z-[71] w-[calc(100%_-_2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-[12px] border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-[var(--swf-shadow-overlay)] focus:outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          >
            <AlertDialog.Title className="text-lg font-semibold text-[hsl(var(--foreground))]">
              删除草稿“{deletingDraft ? getSessionTitle(deletingDraft) : ""}”？
            </AlertDialog.Title>
            <AlertDialog.Description className="mt-3 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
              草稿和它的全部文件会一起删除，无法恢复。想留着的话，先把它保存成项目。
            </AlertDialog.Description>
            <div className="mt-6 flex justify-end gap-2">
              <AlertDialog.Cancel asChild>
                <button
                  type="button"
                  disabled={deleteDraftMutation.isPending}
                  className="inline-flex h-9 items-center rounded-[8px] border border-[hsl(var(--border))] px-4 text-sm font-semibold hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                >
                  取消
                </button>
              </AlertDialog.Cancel>
              <button
                type="button"
                disabled={!deletingDraft || deleteDraftMutation.isPending}
                onClick={() => {
                  if (deletingDraft) deleteDraftMutation.mutate(deletingDraft)
                }}
                className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-[hsl(var(--destructive))] px-4 text-sm font-semibold text-[hsl(var(--destructive-foreground))] disabled:opacity-50"
              >
                {deleteDraftMutation.isPending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Trash2 size={14} />
                )}
                {deleteDraftMutation.isPending ? "删除中" : "删除草稿"}
              </button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>

      <AlertDialog.Root
        open={deletingProject !== null}
        onOpenChange={(open) => {
          if (!open && !deleteProjectMutation.isPending) setDeletingProject(null)
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="fixed inset-0 z-[70] bg-black/35 backdrop-blur-[1px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
          <AlertDialog.Content
            onEscapeKeyDown={(event) => {
              if (deleteProjectMutation.isPending) event.preventDefault()
            }}
            className="fixed left-1/2 top-1/2 z-[71] w-[calc(100%_-_2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-[12px] border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-[var(--swf-shadow-overlay)] focus:outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          >
            <AlertDialog.Title className="text-lg font-semibold text-[hsl(var(--foreground))]">
              删除项目“{deletingProject?.name}”？
            </AlertDialog.Title>
            <AlertDialog.Description className="mt-3 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
              删除后会移除项目记录、关联对话和看板任务。工作目录中的文件会原样保留。
            </AlertDialog.Description>
            {deletingProject?.workspace_path ? (
              <div className="mt-4 rounded-[12px] border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] p-3 text-xs leading-5 text-[hsl(var(--swf-success))]">
                保留工作目录：
                <span className="ml-1 break-all font-mono">{deletingProject.workspace_path}</span>
              </div>
            ) : null}
            <div className="mt-6 flex justify-end gap-2">
              <AlertDialog.Cancel asChild>
                <button
                  type="button"
                  disabled={deleteProjectMutation.isPending}
                  className="inline-flex h-9 items-center rounded-[8px] border border-[hsl(var(--border))] px-4 text-sm font-semibold hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                >
                  取消
                </button>
              </AlertDialog.Cancel>
              <button
                type="button"
                disabled={!deletingProject || deleteProjectMutation.isPending}
                onClick={() => {
                  if (deletingProject) deleteProjectMutation.mutate(deletingProject)
                }}
                className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-[hsl(var(--destructive))] px-4 text-sm font-semibold text-[hsl(var(--destructive-foreground))] disabled:opacity-50"
              >
                {deleteProjectMutation.isPending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Trash2 size={14} />
                )}
                {deleteProjectMutation.isPending ? "删除中" : "删除项目"}
              </button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>

      <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
        <DialogContent
          showCloseButton={false}
          className="top-[12vh] flex max-h-[68vh] w-full max-w-[620px] translate-y-0 flex-col gap-0 overflow-hidden p-0"
        >
          <DialogTitle className="sr-only">搜索项目、对话和模板</DialogTitle>
          <div className="flex items-center gap-3 border-b border-[hsl(var(--border))] px-5 py-4">
            <Search size={18} className="text-[hsl(var(--muted-foreground))]" />
            <input
              // biome-ignore lint/a11y/noAutofocus: search dialog should be ready for typing
              autoFocus
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索项目、对话和模板…"
              className="min-w-0 flex-1 bg-transparent text-[15px] outline-none"
            />
            <button type="button" onClick={() => setSearchOpen(false)} className="grid h-7 w-7 place-items-center rounded-[8px] hover:bg-[hsl(var(--accent))]">
              <X size={16} />
            </button>
          </div>
          <div className="min-h-0 overflow-y-auto p-3">
              {searchResultsLoading ? (
                <FactorySearchResultsLoading />
              ) : null}
              {!searchResultsLoading && searchProjectResults.length === 0 && searchSessionResults.length === 0 && searchTemplateResults.length === 0 ? (
                <p className="py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">没有匹配的项目、对话或模板</p>
              ) : null}
              {searchProjectResults.length > 0 ? (
                <div className="mb-3">
                  <div className="px-3 pb-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">项目</div>
                  {searchProjectResults.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      onClick={() => {
                        setSearchOpen(false)
                        navigate(factoryProjectPath(project.id))
                      }}
                      className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left hover:bg-[hsl(var(--accent))]"
                    >
                      <span className="grid h-7 w-7 place-items-center text-[hsl(var(--muted-foreground))]">
                        <Folder size={18} />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{project.name}</span>
                      <InvitedProjectBadge project={project} currentUserId={currentUserId} size="sm" />
                    </button>
                  ))}
                </div>
              ) : null}
              {searchSessionResults.length > 0 ? (
                <div>
                  <div className="px-3 pb-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">对话</div>
              {searchSessionResults.map(({ project, session }) => (
                <button
                  key={`${project.id}:${session.session_id}`}
                  type="button"
                  onClick={() => {
                    setSearchOpen(false)
                    openSessionRow(project.id, session)
                  }}
                  className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left hover:bg-[hsl(var(--accent))]"
                >
                  <span className="grid h-7 w-7 place-items-center text-[hsl(var(--muted-foreground))]">
                    {isEliteDesignSession(session) ? (
                      <WandSparkles size={18} />
                    ) : (
                      <Folder size={18} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{getSessionTitle(session)}</span>
                    <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">{project.name}</span>
                  </span>
                </button>
              ))}
                </div>
              ) : null}
              {searchTemplateResults.length > 0 ? (
                <div>
                  <div className="px-3 pb-1 text-xs font-semibold text-[hsl(var(--muted-foreground))]">模板</div>
                  {searchTemplateResults.map((template) => (
                    <button
                      key={template.id}
                      type="button"
                      onClick={() => {
                        setSearchOpen(false)
                        navigate(`/projects/templates/${appDevTemplatesApi.encodePathSegments(template.id)}`)
                      }}
                      className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left hover:bg-[hsl(var(--accent))]"
                    >
                      <span className="grid h-7 w-7 place-items-center rounded-[8px] bg-muted text-xs font-semibold text-foreground">
                        {projectInitial(template.title)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{template.title}</span>
                        <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">
                          {template.summary || template.category.label}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
        </DialogContent>
      </Dialog>
    </aside>
  )
}

/** 折叠态下鼠标悬浮/键盘聚焦到细长条时，用覆盖层展开完整侧栏内容，跟
 * UnifiedShell（聊天侧栏）rail 悬浮展开是同一套交互，这里独立实现一份是
 * 因为软件工厂侧栏是自己的宽度拖拽/折叠状态机，不接入 react-resizable-panels。
 * 悬浮层是收窄的 <aside> 之外新包一层 relative 容器里的 absolute 兄弟节点，
 * 不影响真实宽度，移开自动收起，不碰 collapsed 这个受控状态本身。 */
export function FactoryWorkspaceSidebar(props: FactoryWorkspaceSidebarProps) {
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const [isHoverPeeking, setIsHoverPeeking] = useState(false)
  const closeTimeoutRef = useRef<number | null>(null)

  // "浏览结构"状态由这层统一持有、传给下面两份 Impl 实例共用（见
  // FactoryWorkspaceSidebarBrowseState 的注释）——rail 收起态和悬浮展开的
  // 覆盖层看到的必须是同一份筛选/展开进度，不能各自独立、悬浮一下就重置。
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [mainListExpandOverride, setMainListExpandOverride] = useState<Map<number, boolean>>(
    () => new Map(),
  )
  const [expandedSessionIds, setExpandedSessionIds] = useState<Set<string>>(() => new Set())
  const [showAllSessionProjectIds, setShowAllSessionProjectIds] = useState<Set<number>>(
    () => new Set(),
  )
  const [draftsExpanded, setDraftsExpanded] = useState(true)
  const browseState: FactoryWorkspaceSidebarBrowseState = {
    pinnedOnly,
    setPinnedOnly,
    mainListExpandOverride,
    setMainListExpandOverride,
    expandedSessionIds,
    setExpandedSessionIds,
    showAllSessionProjectIds,
    setShowAllSessionProjectIds,
    draftsExpanded,
    setDraftsExpanded,
  }

  const cancelClose = useCallback(() => {
    if (closeTimeoutRef.current !== null) {
      window.clearTimeout(closeTimeoutRef.current)
      closeTimeoutRef.current = null
    }
  }, [])

  const openPeek = useCallback(() => {
    cancelClose()
    setIsHoverPeeking(true)
  }, [cancelClose])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimeoutRef.current = window.setTimeout(() => setIsHoverPeeking(false), 150)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  useEffect(() => {
    if (!props.collapsed || isMobile) {
      cancelClose()
      setIsHoverPeeking(false)
    }
  }, [props.collapsed, isMobile, cancelClose])

  const canPeek = props.collapsed && !isMobile
  const wrapperRef = useRef<HTMLDivElement>(null)
  // 悬浮层里打开的 Popover/DropdownMenu（账号菜单、项目"..."操作菜单、
  // 历史项目里每个项目/会话的操作菜单……）默认 Portal 到 document.body，
  // 跟悬浮层自己的 DOM 子树完全脱钩——鼠标/焦点移进去，在浏览器眼里就是
  // "离开了"悬浮层，会把它自动收起，弹层内容却不会跟着收，只能晾在原地。
  // 用这份 state 把悬浮层的 DOM 节点喂给 PortalContainerProvider，让悬浮层
  // 内部触发的弹层落进悬浮层自己的子树里，下面的 contains() 判断天然覆盖
  // 住它们——用 state 是因为 Context 的值要在这个节点真正挂载后才更新
  // 重渲染，纯 ref 不会触发依赖它的组件重渲染。
  const [overlayNode, setOverlayNode] = useState<HTMLDivElement | null>(null)

  // rail 和悬浮覆盖层这里是相邻的兄弟节点（跟 UnifiedShell 那份不一样，那边
  // 覆盖层排在整个 PanelGroup 之后、跟 rail 不相邻），所以只用一个包住两者的
  // ref 就够统一判断"焦点是不是真的离开了 rail+覆盖层这整块区域"——不在 rail、
  // 覆盖层各自身上分别挂 onFocus/onBlur，那样任何一边单独失焦都会误关，即使
  // 焦点只是移到了另一边。
  const handleWrapperBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      const related = event.relatedTarget
      if (related === null) return
      if (related instanceof Node && wrapperRef.current?.contains(related)) return
      scheduleClose()
    },
    [scheduleClose],
  )

  // 真正的实例（第一个 FactoryWorkspaceSidebarImpl）不能跟着 canPeek 在
  // "直接返回它自己" 和 "包一层 div 再返回" 之间切换——那样 React 会把它当成
  // 树上不同位置的不同组件，收起/展开一次就把 pinnedOnly、展开的项目/对话、
  // draftsExpanded 这些本地状态整个卸载重建掉。改成外层 div 和真实实例永远
  // 渲染，只有悬浮覆盖层（第二份实例）跟着 canPeek 有无。
  return (
    <div
      ref={wrapperRef}
      className="relative h-full shrink-0"
      onMouseEnter={canPeek ? openPeek : undefined}
      // 收起判断放在这个外层容器上，不放在悬浮层自己身上：真实把手为了盖过
      // 悬浮层能被点到（见下面 resize-line-edge 的 z-50 说明）层级比悬浮层
      // 高，鼠标划过去时悬浮层会被判定成"被挡住了"进而在它自己身上触发
      // mouseleave——但鼠标其实还在这整块区域里，没有真的离开。mouseenter/
      // mouseleave 只看有没有跨出这层外层容器自己的边界，不看中间哪个子元素
      // 盖住了哪个，能天然避开这个问题。
      onMouseLeave={canPeek ? scheduleClose : undefined}
      // 不接 onFocus：这里 rail 和悬浮层虽然 DOM 相邻，键盘 Tab 能顺着流入
      // 悬浮层，但那只解决了"最后一步够不到"——聚焦 rail 上任意一个按钮就
      // 立刻展开悬浮层的话，展开态的 z-40 层会先盖住 rail 剩下还没 Tab 到的
      // 那些按钮的焦点环，用户得先摸黑 Tab 完 rail 剩余控件、才会看到焦点
      // 落在悬浮层的可见控件上，比不展开更让人困惑。rail 上每个按钮本身不
      // 依赖悬浮展开也能直接 Tab+Enter 操作，跟聊天侧栏那份是同一个道理。
      onBlur={canPeek ? handleWrapperBlur : undefined}
    >
      <FactoryWorkspaceSidebarImpl {...props} {...browseState} peekOverlayVisible={isHoverPeeking} />
      {canPeek && (
        <div
          ref={setOverlayNode}
          className={cn(
            "absolute inset-y-0 left-0 z-40 shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-fast) ease-out",
            isHoverPeeking ? "translate-x-0" : "pointer-events-none -translate-x-full",
          )}
          // 收起态才把悬浮覆盖层挂进无障碍树——展开或者还没悬浮时它是屏幕外的
          // 第二份侧栏，pointer-events-none 只挡鼠标，屏幕阅读器的虚拟导航还是
          // 会遍历到它；inert 才能同时把它从可达性树和 Tab 顺序里摘掉。
          inert={!isHoverPeeking}
        >
          <PortalContainerProvider value={overlayNode}>
            <FactoryWorkspaceSidebarImpl
              {...props}
              {...browseState}
              collapsed={false}
              isHoverPeekOverlay
            />
          </PortalContainerProvider>
        </div>
      )}
    </div>
  )
}

export function FactorySidebarProjectsLoading({ count = 5 }: { count?: number }) {
  return (
    <div
      aria-label="正在加载项目"
      aria-busy="true"
      className="space-y-1 animate-pulse"
    >
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-9 items-center gap-2 px-2">
          <div className="h-3 w-3 shrink-0 rounded bg-sidebar-item-active" />
          <div className="h-5 w-5 shrink-0 rounded bg-sidebar-item-active" />
          <div
            className={`h-3 rounded bg-sidebar-item-active ${
              index % 3 === 0 ? "w-28" : index % 3 === 1 ? "w-36" : "w-24"
            }`}
          />
        </div>
      ))}
    </div>
  )
}

function FactorySidebarSessionsLoading() {
  return (
    <div aria-label="正在加载项目对话" aria-busy="true" className="space-y-1 py-1 animate-pulse">
      {Array.from({ length: 2 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-7 items-center gap-2 px-2">
          <div className="h-3 w-3 shrink-0 rounded bg-sidebar-item-active" />
          <div className={`h-2.5 rounded bg-sidebar-item-active ${index === 0 ? "w-28" : "w-20"}`} />
        </div>
      ))}
    </div>
  )
}

function FactorySearchResultsLoading() {
  return (
    <div aria-label="正在搜索软件工厂内容" aria-busy="true" className="space-y-2 px-3 py-3 animate-pulse">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-10 items-center gap-3">
          <div className="h-7 w-7 shrink-0 rounded-[8px] bg-[hsl(var(--accent))]" />
          <div className={`h-3 rounded bg-[hsl(var(--accent))] ${index % 2 === 0 ? "w-40" : "w-28"}`} />
        </div>
      ))}
    </div>
  )
}

function SidebarAction({
  collapsed,
  active = false,
  icon,
  label,
  onClick,
  trailing,
}: {
  collapsed: boolean
  active?: boolean
  icon: import("react").ReactNode
  label: string
  onClick: () => void
  trailing?: import("react").ReactNode
}) {
  if (!trailing) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`flex h-9 w-full items-center rounded-[8px] text-[13px] hover:bg-sidebar-item-hover ${
          collapsed ? "justify-center" : "gap-2 px-2.5"
        } ${active ? "bg-sidebar-item-active" : ""}`}
        title={label}
      >
        {icon}
        {!collapsed ? label : null}
      </button>
    )
  }
  // 带 trailing 的场景（比如"项目"旁边的在线服务徽标）需要一个独立可点的
  // 子元素，跟主按钮不能互相嵌套，所以外层换成不可点的 div，两块各自是
  // 真正的 <button>。
  return (
    <div
      className={`flex h-9 w-full items-center rounded-[8px] text-[13px] ${
        collapsed ? "justify-center" : "gap-1 px-1"
      } ${active ? "bg-sidebar-item-active" : ""}`}
    >
      <button
        type="button"
        onClick={onClick}
        className={`flex h-full min-w-0 flex-1 items-center rounded-[8px] hover:bg-sidebar-item-hover ${
          collapsed ? "justify-center" : "gap-2 px-1.5"
        }`}
        title={label}
      >
        {icon}
        {!collapsed ? <span className="truncate">{label}</span> : null}
      </button>
      {trailing}
    </div>
  )
}
