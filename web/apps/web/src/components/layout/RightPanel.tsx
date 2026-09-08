import {
  type ActiveRightTab,
  apiFetch,
  buildMessageContent,
  getSocket,
  readStoredRightTab,
  rememberRightTab,
  sanitizeEliteDesignPreviewUri,
  sessionsApi,
  useChatStore,
  useCheckSkillFile,
  useSessionStore,
  useSkills,
  useUiStore,
} from "@/agent"
import {
  isAgentBrowserShutdownToolCall,
  isAgentBrowserToolCall,
} from "@/agent/lib/agent-browser-command"
import {
  classifyAgentComputerLaunchOutcome,
  isAgentComputerToolCall,
} from "@/agent/lib/agent-computer-command"
import { isAppMirrorPopupOpen } from "@/components/app-mirror/popup-registry"
import {
  BROWSER_HEALTH_RETRY_LIMIT,
  browserHealthRetryable,
  browserHealthShowsTab,
  statusOf,
} from "@/components/browser/browser-probe"
import { extractLatestPlanMessages } from "@/agent/components/plan"
import { revealWorkspaceArtifact } from "@/agent/lib/artifact-reveal"
import { isEliteDesignPreview, isUiMeta } from "@/agent/lib/ui-meta"
import type { TurnProjection } from "@/agent/schemas/projection"
import { FileAreaTabBar, type FileAreaTab } from "./FileAreaTabBar"
import {
  FileText,
  Globe,
  History,
  Kanban,
  Monitor,
  Palette,
  PanelRightOpen,
  Upload,
  UserCheck,
  Users,
} from "lucide-react"
import type { ComponentType, ReactNode } from "react"
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { PollingBackoff } from "@blade-hq/agent-client"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "./app-dev-board-project"
import { buildProjectFileArtifact } from "./project-file-artifact"
import type { ProjectMessageContext } from "@/lib/project-message-context"

export interface ExtraTab {
  id: string
  label: string
  render: () => ReactNode
}

const EMPTY_MESSAGES: never[] = []
const EMPTY_TURNS: never[] = []

/** app-mirror-running 探测查询下一次轮询间隔（毫秒），false 表示停止轮询。
 * 抽成纯函数单独导出，方便脱离组件渲染和真实定时器直接做单元测试——组件里
 * 只是把 react-query 的 refetchInterval 回调接进来调用它，逻辑本身见下方
 * 三个分支的注释。 */
const APP_MIRROR_RUNNING_POLL_MS = 3000
const APP_MIRROR_RUNNING_POLL_GRACE_TICKS = 5
export function appMirrorRunningPollInterval(
  state: { data?: boolean; dataUpdateCount: number; errorUpdateCount?: number },
  isStreaming: boolean,
  graceBaseline: number,
): number | false {
  if (state.data === true) return false // 已经确认在跑，不需要再查
  // agent 还在流式输出时紧跟着查（它随时可能触发 launch）；流式一结束再宽限
  // 几次（覆盖"消息刚说完，appmirrord 状态还没来得及同步"的短窗口），之后
  // 停手——不用为一个已经说完话、且从没显示过要用这个能力的静态会话无限占用
  // 资源轮询。
  //
  // 宽限次数必须从 graceBaseline（streaming 结束那一刻的 dataUpdateCount）往
  // 后数，不能直接用 dataUpdateCount 本身——dataUpdateCount 是这个 query 整个
  // 生命周期的累计值，一轮跑得比较久的 streaming（agent 好几步之后才触发
  // launch）光是流式期间就已经轮询超过宽限次数，streaming 一结束宽限当场
  // "已经用完"，直接停轮询；这时如果 launch 恰好在这条 turn 快结束时才真正
  // 成功，探测器永远追不上，标签页要等用户手动刷新页面才会出现（Codex review
  // 指出，历史加载会立刻查到 running:true，跟实时视图不一致，违反"流式与
  // 历史必须产生相同结果"这条约束）。
  const ticksSinceStreamingEnded = state.dataUpdateCount + (state.errorUpdateCount ?? 0) - graceBaseline
  return isStreaming || ticksSinceStreamingEnded < APP_MIRROR_RUNNING_POLL_GRACE_TICKS
    ? APP_MIRROR_RUNNING_POLL_MS
    : false
}

type AgentBoardFileOpEvent = {
  project_id: number
  session_id: string
  tool_call_id?: string | null
  action: string
  file_path: string
  description?: string | null
  content_preview?: string | null
  final_content?: string | null
  content_delta?: boolean | null
  is_final?: boolean | null
  created_at: string
}

type AgentBoardProjectFileResponse = {
  path: string
  name: string
  content: string
}

async function fetchAgentBoardProjectFileContent(projectId: number, filePath: string) {
  const data = await apiFetch<AgentBoardProjectFileResponse>(
    `/api/agent-board/projects/${projectId}/files/${encodeURIComponent(filePath)}`,
  )
  return data.content
}

function lazyNamed<TName extends string>(
  // biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
  loader: () => Promise<Record<TName, ComponentType<any>>>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const PlanVisualization = lazyNamed(() => import("@/agent/components/plan"), "PlanVisualization")
const PreviewPanel = lazyNamed(() => import("../preview/PreviewPanel"), "PreviewPanel")
const BrowserMirror = lazyNamed(() => import("../browser/BrowserMirror"), "BrowserMirror")
const AppMirrorViewer = lazyNamed(
  () => import("../app-mirror/AppMirrorViewer"),
  "AppMirrorViewer",
)
const FilePreviewTab = lazyNamed(() => import("./FilePreviewTab"), "FilePreviewTab")
const SkillTestPanel = lazyNamed(() => import("./SkillTestPanel"), "SkillTestPanel")
const AppDevPreviewPanel = lazyNamed(
  () => import("./AppDevPreviewPanel"),
  "AppDevPreviewPanel",
)
const AppDevBoardPanel = lazyNamed(
  () => import("./AppDevBoardPanel"),
  "AppDevBoardPanel",
)

function TabBar({
  tabs,
  tab,
  setTab,
  unreadTabs,
  actions,
}: {
  tabs: [string, string][]
  tab: string
  setTab: (tab: string) => void
  unreadTabs?: string[]
  actions?: ReactNode
}) {
  return (
    <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3">
      <div className="flex min-w-0 overflow-x-auto">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`relative shrink-0 whitespace-nowrap px-3 py-3 text-[13px] font-semibold transition-colors ${
              tab === id
                ? "text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            {label}
            {unreadTabs?.includes(id) ? (
              <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[hsl(var(--foreground))] shadow-[0_0_0_3px_hsl(var(--foreground)/0.15)]" />
            ) : null}
            {tab === id && (
              <span className="absolute inset-x-2 bottom-0 h-0.5 bg-[hsl(var(--primary))]" />
            )}
          </button>
        ))}
      </div>
      {actions && <div className="flex items-center">{actions}</div>}
    </div>
  )
}

const WORKSPACE_TAB_ICONS: Record<string, ComponentType<{ size?: number }>> = {
  files: FileText,
  "elite-design": Palette,
  "vibe-preview": Monitor,
  // 和普通对话页那套页签栏用同一个图标：History 是带箭头的时钟、Clock3 是时钟，
  // 两个挤在一起分不出来，而「版本记录」就在旁边。
  board: Kanban,
  "my-tasks": UserCheck,
  git: History,
  browser: Globe,
  "app-mirror": Monitor,
  members: Users,
}

function WorkspaceTabBar({
  tabs,
  tab,
  setTab,
  unreadTabs,
  actions,
}: {
  tabs: [string, string][]
  tab: string
  setTab: (tab: string) => void
  unreadTabs?: string[]
  actions?: ReactNode
}) {
  return (
    <div className="workspace-tab-bar flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3">
      <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.map(([id, label]) => {
          const Icon = WORKSPACE_TAB_ICONS[id] ?? FileText
          const active = tab === id
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`workspace-tab-button relative inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border text-xs transition-colors ${
                active
                  ? "border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 font-medium text-[hsl(var(--foreground))]"
                  : "w-9 border-transparent text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
              title={label}
              aria-label={label}
            >
              <Icon size={16} />
              {active ? <span className="workspace-tab-label">{label}</span> : null}
              {unreadTabs?.includes(id) ? (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[hsl(var(--foreground))]" />
              ) : null}
            </button>
          )
        })}
      </div>
      {actions ? <div className="flex shrink-0 items-center">{actions}</div> : null}
    </div>
  )
}

/**
 * 决定右侧真正展示哪个页签。
 *
 * 优先级：当前选择（含用户记住的那个）→ 调用方给的默认落位建议 → 第一个可用页签。
 * 中间这一层是必需的：换会话后沿用上次选择很常见，而上次那个页签可能在这个会话
 * 根本不存在（记着「AI 正在使用电脑」但这个会话智能体还没开过浏览器）。
 * 少了它就会直接掉到第一个页签，把「有应用预览就落在预览、否则落在文件」那条
 * 默认判断整个跳过。
 */
export function resolveEffectiveTab(
  tab: string,
  validTabs: string[],
  defaultTab?: string,
): string {
  if (validTabs.includes(tab)) return tab
  if (defaultTab && validTabs.includes(defaultTab)) return defaultTab
  return validTabs[0] ?? "preview"
}

export function buildPlainFileAreaTabs({
  hasPlan,
  hasBrowserMirror,
  hasComputerMirror,
  hasEliteDesignPreview,
  hasTaskBoard = false,
}: {
  hasPlan: boolean
  hasBrowserMirror: boolean
  hasComputerMirror: boolean
  hasEliteDesignPreview: boolean
  /** 这个对话真的派过后台任务才有看板，没派过不挂一个点开永远空着的页签。 */
  hasTaskBoard?: boolean
}): FileAreaTab[] {
  return [
    // 规划不属于文件区页签，但普通聊天进过规划模式后仍需要入口，否则是功能回退。
    ...(hasPlan ? (["plan"] as FileAreaTab[]) : []),
    "preview",
    "code",
    // 专业设计由 blade elite-design show/create 的 _meta.ui 触发，只在当前会话有 URL 后显示。
    ...(hasEliteDesignPreview ? (["elite-design"] as FileAreaTab[]) : []),
    // 浏览器镜像：普通聊天会话也要能围观 agent 操作沙盒浏览器（health 可用时才显示）。
    ...(hasBrowserMirror ? (["browser"] as FileAreaTab[]) : []),
    // 电脑镜像：同浏览器，普通聊天会话也要能围观 agent 操作沙盒里的通用应用。
    ...(hasComputerMirror ? (["app-mirror"] as FileAreaTab[]) : []),
    // 这个对话派出去的后台任务和它们的进度。
    ...(hasTaskBoard ? (["board"] as FileAreaTab[]) : []),
    // 仪表盘/数据库/文件存储/设置 尚未实现，先隐藏；实现后再加回（FileAreaTabBar 已支持）。
  ]
}

export function resolveActivePlainFileAreaTab({
  storeTab,
  hasBrowserMirror,
  hasComputerMirror,
  hasPlan,
  planTabActive,
  filePreviewMode,
  hasEliteDesignPreview,
  hasTaskBoard = false,
}: {
  storeTab: string
  hasBrowserMirror: boolean
  hasComputerMirror: boolean
  hasPlan: boolean
  planTabActive: boolean
  filePreviewMode: "preview" | "source"
  hasEliteDesignPreview: boolean
  hasTaskBoard?: boolean
}): FileAreaTab {
  if ((storeTab === "board" || storeTab === "vibe-board") && hasTaskBoard) return "board"
  if (storeTab === "elite-design" && hasEliteDesignPreview) return "elite-design"
  if (storeTab === "browser" && hasBrowserMirror) return "browser"
  if (storeTab === "app-mirror" && hasComputerMirror) return "app-mirror"
  if (hasPlan && planTabActive) return "plan"
  return filePreviewMode === "source" ? "code" : "preview"
}

export function findLatestEliteDesignPreviewUri(turns: TurnProjection[]): string | undefined {
  for (const turn of [...turns].reverse()) {
    for (const block of [...turn.blocks].reverse()) {
      if (block.type !== "tool_ui" || !isUiMeta(block.content) || !isEliteDesignPreview(block.content)) {
        continue
      }
      const uri = block.content.resourceUri ?? block.content.resourceURI
      if (uri) return sanitizeEliteDesignPreviewUri(uri)
    }
  }
  return undefined
}

export function extractEliteDesignSessionId(uri: string | undefined): string | undefined {
  if (!uri) return undefined
  const path = (() => {
    try {
      return uri.startsWith("http") ? new URL(uri).pathname : uri.split("?")[0]
    } catch {
      return uri.split("?")[0]
    }
  })()
  const decode = (value: string) => {
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  const solPrefix = "/sol/elite-design/sess/"
  if (path.startsWith(solPrefix)) return decode(path.slice(solPrefix.length))
  const directPrefix = "/elite-design/"
  if (path.startsWith(directPrefix)) return decode(path.slice(directPrefix.length))
  return undefined
}

export function RightPanel({
  extraTabs,
  showAppDevBoard = true,
  sessionId,
  compactLayout = false,
  workspaceMode = false,
  workspaceInitialTab,
  workspaceDefaultTab,
  workspaceTabActivationId = 0,
  projectMessageContext,
  boardTaskId = null,
  onManualTabChange,
}: {
  extraTabs?: ExtraTab[]
  showAppDevBoard?: boolean
  sessionId?: string | null
  compactLayout?: boolean
  workspaceMode?: boolean
  // 调用方明确要求打开的页签（路由 / URL 参数），会强制切过去。
  workspaceInitialTab?: string
  // 没有更好选择时的默认落位建议：只在当前页签对这个会话不可用时才生效。
  workspaceDefaultTab?: string
  workspaceTabActivationId?: number
  projectMessageContext?: ProjectMessageContext | null
  // URL 里 `right_panel=board/<卡片号>` 指定要展开的看板卡片。
  boardTaskId?: number | null
  // 用户手动点右侧页签时回调（自动跳转不触发），用于把页签写进 URL 以便刷新恢复。
  onManualTabChange?: (tabId: string) => void
} = {}) {
  const globalActiveSessionId = useSessionStore((state) => state.activeSessionId)
  const activeSessionId = sessionId === undefined ? globalActiveSessionId : sessionId
  const solutionId = useSessionStore(
    (state) => state.sessions.find((s) => s.id === activeSessionId)?.solution_id,
  )
  const isAppDev = solutionId === "app-dev"

  const storeTab = useUiStore((state) => state.activeRightTab)
  const eliteDesignPreviewUris = useUiStore((state) => state.eliteDesignPreviewUris)
  const activeEliteDesignPreviewUris = useUiStore((state) => state.activeEliteDesignPreviewUris)
  const rightTabActivationId = useUiStore((state) => state.rightTabActivationId)
  const rightPanelAutoJump = useUiStore((state) => state.rightPanelAutoJump)
  const unreadTabs = useUiStore((state) => state.rightPanelUnreadTabs)
  const setStoreTab = useUiStore((state) => state.setActiveRightTab)
  const setRightPanelAutoJump = useUiStore((state) => state.setRightPanelAutoJump)
  const clearRightPanelTabUnread = useUiStore((state) => state.clearRightPanelTabUnread)
  const activateLatestUnreadArtifact = useUiStore((state) => state.activateLatestUnreadArtifact)
  const setActiveEliteDesignPreviewUri = useUiStore((state) => state.setActiveEliteDesignPreviewUri)
  const [localTab, setLocalTab] = useState<string | null>(null)
  const activationRef = useRef(rightTabActivationId)
  const projectFileContentsRef = useRef<Map<string, string>>(new Map())
  const projectFileLastOpRef = useRef<Map<string, string>>(new Map())
  const routedStoreTab = storeTab === "preview" && activeSessionId ? "files" : storeTab
  const tab = localTab ?? routedStoreTab
  const setTabState = useCallback(
    (next: string) => {
      const knownTabs: string[] = ["situation", "preview", "browser", "app-mirror", "skill-test", "vibe-service", "vibe-preview", "vibe-board", "elite-design"]
      if (knownTabs.includes(next)) {
        setLocalTab(null)
        setStoreTab(next as ActiveRightTab)
      } else {
        setLocalTab(next)
      }
    },
    [setStoreTab],
  )
  const setTab = useCallback(
    (next: string) => {
      const currentUnreadTabs = useUiStore.getState().rightPanelUnreadTabs
      const hasUnread = currentUnreadTabs.includes(next)
      // 「浏览器」「电脑镜像」标签不改写自动跳转：这个开关同时承担镜像标签的跟随，
      // 点开这两个面板恰恰是想围观 agent 操作，不能把跟随悄悄关掉。
      // 其余标签保持原语义：手动切换视为用户接管，只在有未读时保持开启。
      if (next !== "browser" && next !== "app-mirror") {
        setRightPanelAutoJump(hasUnread)
      }
      if (hasUnread) {
        clearRightPanelTabUnread(next)
        if (next === "files") {
          activateLatestUnreadArtifact()
        }
      }
      if (activeSessionId && (next === "elite-design" || storeTab === "elite-design")) {
        setActiveEliteDesignPreviewUri(activeSessionId, null)
      }
      setTabState(next)
      // 用户手动选的页签跨刷新、跨会话记住；自动跳转不走这里，不会污染记忆。
      rememberRightTab(next)
      onManualTabChange?.(next)
    },
    [
      activateLatestUnreadArtifact,
      clearRightPanelTabUnread,
      setRightPanelAutoJump,
      activeSessionId,
      setActiveEliteDesignPreviewUri,
      storeTab,
      setTabState,
      onManualTabChange,
    ],
  )
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  // 当前会话是否有过 elite-design 原型：有则页签持续存在（已持久化，跨刷新不丢）。
  const turns = useChatStore((state) =>
    activeSessionId ? (state.turns[activeSessionId] ?? EMPTY_TURNS) : EMPTY_TURNS,
  )
  const eliteDesignPreviewUriFromHistory = useMemo(
    () => findLatestEliteDesignPreviewUri(turns),
    [turns],
  )
  const eliteDesignPreviewUri = activeSessionId
    ? (activeEliteDesignPreviewUris[activeSessionId] ?? eliteDesignPreviewUris[activeSessionId] ?? eliteDesignPreviewUriFromHistory)
    : undefined
  const eliteDesignSessionId = useMemo(
    () => extractEliteDesignSessionId(eliteDesignPreviewUri),
    [eliteDesignPreviewUri],
  )
  const { data: eliteDesignSession } = useQuery({
    queryKey: ["elite-design-preview-session", eliteDesignSessionId],
    queryFn: () => sessionsApi.getSession(eliteDesignSessionId!),
    enabled: Boolean(eliteDesignSessionId),
    refetchInterval: 5_000,
  })
  const eliteDesignRunning =
    eliteDesignSession?.status === "running" || eliteDesignSession?.status === "created"
  const setEliteDesignPreviewUri = useUiStore((state) => state.setEliteDesignPreviewUri)
  useEffect(() => {
    if (!activeSessionId || !eliteDesignPreviewUriFromHistory) return
    setEliteDesignPreviewUri(activeSessionId, eliteDesignPreviewUriFromHistory)
  }, [activeSessionId, eliteDesignPreviewUriFromHistory, setEliteDesignPreviewUri])
  const { exists: hasSkillTest, refetch: refetchSkillFile } = useCheckSkillFile(activeSessionId)
  const isStreaming = useChatStore(
    (state) => (activeSessionId ? state.isStreaming[activeSessionId] : false) ?? false,
  )
  const hasExtraTabs = (extraTabs?.length ?? 0) > 0
  const appDevBoardTabId = showAppDevBoard
    ? "vibe-board"
    : extraTabs?.some((item) => item.id === "board")
      ? "board"
      : null
  const { data: appDevBoardProject } = useQuery({
    queryKey: appDevBoardProjectQueryKey(activeSessionId ?? ""),
    queryFn: () => fetchAppDevBoardProject(activeSessionId!),
    enabled: Boolean(activeSessionId && appDevBoardTabId),
    staleTime: 60_000,
    // 还没有看板时要接着探：智能体是在对话进行中用 `blade kanban` 建的第一张卡，
    // 那一刻前端还没订阅这块看板，没有任何东西会让这个 key 失效；全局 query
    // client 又关了 focus refetch，光靠 staleTime 不会再发请求，页签就一直不出现。
    refetchInterval: (query) => (query.state.data ? false : 15_000),
  })

  // 浏览器镜像是否对本会话可用：探测 /browser/health。
  // 200 = 可用；503 = 沙盒还在起；410 = 已休眠，仍挂标签好让用户点重连。
  // 404 才是本会话没有浏览器。502 常见于端口已落盘、进程还没起来，先重试再判定。
  const { data: hasBrowserMirror = false } = useQuery({
    queryKey: ["browser-mirror-available", activeSessionId],
    queryFn: async () => {
      try {
        await apiFetch<unknown>(`/api/sessions/${activeSessionId}/browser/health`, {
          method: "GET",
        })
        return true
      } catch (err: unknown) {
        if (browserHealthShowsTab(false, statusOf(err))) return true
        if (browserHealthRetryable(statusOf(err))) throw err
        return false
      }
    },
    enabled: Boolean(activeSessionId),
    retry: (failureCount, error) => (
      browserHealthRetryable(statusOf(error)) && failureCount < BROWSER_HEALTH_RETRY_LIMIT
    ),
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
    staleTime: 60_000,
  })

  // streaming 结束那一刻的 dataUpdateCount 快照，宽限次数从这里往后数（见
  // appMirrorRunningPollInterval 顶部注释）；用 ref 而不是 state，因为它只是
  // 给 refetchInterval 回调读的内部记账值，变化不需要触发重新渲染。
  //
  // 这个 ref 是整个组件实例共用的一份，不会随 activeSessionId 变化自动清零
  // （query 本身换了新的 queryKey、dataUpdateCount 从 0 重新计数，但这个 ref
  // 不属于 query 状态，不会跟着重置）——如果不主动清，切换会话（Codex review
  // 指出）会把上一个会话残留的基线（比如上一个会话跑了很久的 streaming，
  // 基线是 100）原样带到新会话：新会话刚打开、自己的 dataUpdateCount 从 0
  // 起算，ticksSinceStreamingEnded = 0 - 100 = -100，远小于宽限阈值 5，新
  // 会话（哪怕完全静止、从没提过要用镜像能力）也会一直轮询到自己的
  // dataUpdateCount 涨到 105 才停，平白多打几分钟健康检查请求。切会话时清零。
  const appMirrorRunningGraceBaselineRef = useRef(0)
  useEffect(() => {
    appMirrorRunningGraceBaselineRef.current = 0
  }, [activeSessionId])
  // biome-ignore lint/correctness/useExhaustiveDependencies: 每个会话有独立的退避状态。
  const appMirrorBackoff = useMemo(() => new PollingBackoff(APP_MIRROR_RUNNING_POLL_MS), [activeSessionId])
  const appMirrorRunningRefetchInterval = useCallback(
    (query: { state: { data?: boolean; dataUpdateCount: number; errorUpdateCount?: number } }): number | false => {
      const interval = appMirrorRunningPollInterval(
        query.state,
        isStreaming,
        appMirrorRunningGraceBaselineRef.current,
      )
      const wait = appMirrorBackoff.waitMs()
      return interval === false || wait === false ? false : Math.max(interval, wait)
    },
    [isStreaming, appMirrorBackoff],
  )

  // 「电脑镜像」是否真有目标在跑：探测 /app-mirror/health 的 running 字段。
  // agent 触发 computer launch 不止「直接在 bash 里敲命令」一种路径——Solution
  // 工具函数也可能内部 subprocess 调用它，下面 agentUsedComputerMirror 的历史
  // 消息扫描识别不了这种间接调用（也不该为了识别它去硬编码某个 Solution 的
  // 工具函数名，那是探测器不该管的具体业务）。用运行时状态兜底，跟历史消息
  // 扫描取或，不依赖猜 agent 具体怎么调用的。
  //
  // 必须轮询，查一次不够：agent 可能要跑好几步才会真正调用 launch，用户打开
  // 页面/切会话那一刻查到的 false 不代表"以后也不会变成 true"，react-query
  // 默认不会自己重新拉取，只查一次会让这次探测永远停在过时的结果上（真实复现
  // 过：agent 跑了 15 步才启动 Warlock，首次探测早就查完了，标签一直没出现）。
  // 轮询策略见 appMirrorRunningPollInterval。
  const appMirrorRunningQueryKey = useMemo(
    () => ["app-mirror-running", activeSessionId] as const,
    [activeSessionId],
  )
  const queryClient = useQueryClient()
  const { data: appMirrorRunning = false, refetch: refetchAppMirrorRunning } = useQuery({
    queryKey: appMirrorRunningQueryKey,
    queryFn: async ({ signal }) => {
      try {
        const resp = await apiFetch<{ data?: { running?: boolean } }>(
          `/api/sessions/${activeSessionId}/app-mirror/health`,
          { method: "GET", signal },
        )
        appMirrorBackoff.reset()
        return resp.data?.running === true
      } catch (error) {
        if (!signal.aborted) appMirrorBackoff.failed(error)
        throw error
      }
    },
    enabled: Boolean(activeSessionId),
    staleTime: 0,
    retry: false,
    // A new panel policy may retry an exhausted cached probe once. Existing
    // policies still honor Retry-After and terminal failures.
    retryOnMount: appMirrorBackoff.waitMs() === 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: appMirrorRunningRefetchInterval,
    // 用户很自然地会在 agent 跑多步操作时切去做别的事——react-query 默认只在
    // 浏览器标签页处于前台时才触发 refetchInterval，切走的这段时间轮询会被
    // 暂停，切回来也不会自动补上，只有刷新页面（组件重新挂载）才会重新查。
    refetchIntervalInBackground: true,
  })
  // 轮询一旦因为长时间空闲用完宽限次数而停止（见 appMirrorRunningPollInterval），
  // 之后就算 agent 真的开始新一轮操作（isStreaming 重新变 true），也不会自动
  // 恢复——没有任何机制会去"重新唤醒"一个已经停掉的轮询循环，dataUpdateCount
  // 是整个 query 生命周期的累计值，不会因为 isStreaming 变化而重置。这里显式
  // 监听 isStreaming 由 false 翻到 true 的边沿，主动 refetch 一次唤醒它；唤醒
  // 之后 refetchInterval 会因为 isStreaming=true 继续正常轮询下去。
  //
  // 反过来，isStreaming 由 true 翻到 false 这个边沿同样要处理：一轮跑得比较
  // 久的 streaming（agent 好几步之后才触发 launch）本身在流式期间就已经轮询
  // 超过宽限次数，streaming 一结束、宽限计数照旧从 0 起会立刻判定"早就用完"
  // 直接停轮询——所以这里把宽限基线重置为这一刻的 dataUpdateCount，宽限次数
  // 改成从这个新基线往后数；同时主动 refetch 一次，缩小"launch 恰好在这条
  // turn 快结束时才真正成功"这种情况下的追赶窗口。
  const wasStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (isStreaming && !wasStreamingRef.current) {
      if (appMirrorBackoff.waitMs() === 0) refetchAppMirrorRunning()
    } else if (!isStreaming && wasStreamingRef.current) {
      const state = queryClient.getQueryState(appMirrorRunningQueryKey)
      appMirrorRunningGraceBaselineRef.current =
        (state?.dataUpdateCount ?? 0) + (state?.errorUpdateCount ?? 0)
      if (appMirrorBackoff.waitMs() === 0) refetchAppMirrorRunning()
    }
    wasStreamingRef.current = isStreaming
  }, [isStreaming, refetchAppMirrorRunning, queryClient, appMirrorRunningQueryKey, appMirrorBackoff])

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0
  // 「AI 正在使用电脑」只在智能体真的开过沙盒里的浏览器之后才出现。判定直接读
  // 会话消息里的工具调用参数，所以流式和历史加载得出同一个结论。一旦成立就锁定，
  // 既避免长会话每帧重扫，也避免页签在智能体切换动作时闪现又消失。
  const [agentUsedBrowser, setAgentUsedBrowser] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换会话即重置，activeSessionId 是触发源
  useEffect(() => {
    setAgentUsedBrowser(false)
  }, [activeSessionId])
  useEffect(() => {
    if (agentUsedBrowser) return
    const used = messages.some((message) =>
      message.tool_calls?.some((toolCall) => isAgentBrowserToolCall(toolCall.arguments)),
    )
    if (used) setAgentUsedBrowser(true)
  }, [agentUsedBrowser, messages])
  // 「电脑镜像」标签：同 agentUsedBrowser，只有智能体真的启动过 computer 目标
  // 才出现。appmirrord 是无条件注入的（不像浏览器镜像有功能开关），所以不是
  // 「功能开没开」这层 health 探测；上面 appMirrorRunning 是「运行时状态」这层
  // 补充信号，两者取或——历史消息扫描到直接命令，或者查到 appmirrord 当前真有
  // 目标在跑，任一为真就锁定展示，不会因为目标后来被闲置回收又把标签页撤掉。
  const [agentUsedComputerMirror, setAgentUsedComputerMirror] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换会话即重置，activeSessionId 是触发源
  useEffect(() => {
    setAgentUsedComputerMirror(false)
  }, [activeSessionId])
  useEffect(() => {
    if (agentUsedComputerMirror) return
    // 只认参数命中 `computer launch` 还不够——必须是真的跑成功的那一次
    // （event-bridge.ts 的 _maybeRevealComputerMirrorPanel 是同一个判据，见
    // 那边头注释）：可执行文件缺失、不可执行、启动后随即退出这些 appmirrord
    // 侧的失败，Bash 工具调用本身仍然是 status:"done"（判据是
    // classifyAgentComputerLaunchOutcome 用输出里的成功标记做的完整判定，不是
    // 简单看这条 Bash 调用有没有报错），不看这个结果会把"启动失败过一次"也当成
    // "标签页应该永远出现"的理由，历史加载出一个从来没真正连上过画面的空标签页
    // （Codex review 指出）。
    //
    // 这里只排除明确的 "failed"，"unknown"（会话整理之后 result 被裁剪，见
    // classifyAgentComputerLaunchOutcome 头注释）也当作足够展示标签页——两种
    // 误判代价不对等：真正失败过的 launch 被误展示，用户点开顶多看到
    // AppMirrorViewer 自己的"未连接"空状态；真正成功过的 launch 被漏判，
    // 标签页直接消失，用户连"这个会话用过电脑镜像"这件事本身都看不到，后一种
    // 伤害更大（Codex review 指出）。
    const used =
      appMirrorRunning ||
      messages.some((message) =>
        message.tool_calls?.some((toolCall) => {
          if (!isAgentComputerToolCall(toolCall.arguments)) return false
          const outcome = classifyAgentComputerLaunchOutcome(toolCall)
          return outcome !== "failed" && outcome !== "pending"
        }),
      )
    if (used) setAgentUsedComputerMirror(true)
  }, [agentUsedComputerMirror, appMirrorRunning, messages])
  // 「标签页存不存在」和「要不要自动跳转过去」是两处独立判定，event-bridge.ts
  // 的 _maybeRevealComputerMirrorPanel 只处理实时事件流里能识别到的直接调用
  // （跟这里的 isAgentComputerToolCall 历史消息扫描是同一个判据、同一个漏判
  // 场景：Solution 工具函数间接调用识别不到）。跳转这一半不能只靠 event-bridge
  // 补，运行时状态命中时这里也要补一次，否则标签虽然出现了，用户还是停在原地
  // 看不到画面——这正是"改了一个入口漏了另一个"的典型情况，两处入口用同一个
  // 兜底信号堵上，不是各自发明一套。effect 依赖数组只放 appMirrorRunning，
  // 值从 false 变 true 时只会触发这一次，不会在用户后续手动切走标签后又抢跳。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 只在触发时读一次判断弹窗归属，不是这个 effect 的触发源
  useEffect(() => {
    if (!appMirrorRunning) return
    const uiStore = useUiStore.getState()
    if (uiStore.activeRightTab === "app-mirror") return
    // 用户已经把「电脑镜像」拿到独立窗口里看着了（AppMirrorViewer 的「新窗口
    // 打开」按钮），面板这边的标签页和独立窗口是两块完全独立的画面，不需要
    // 再抢用户当前正看着的面板标签——真实反馈：agent 一操作镜像，面板就把
    // 用户手动切开的其它标签拽走，但用户其实一直在独立窗口里围观。
    if (activeSessionId && isAppMirrorPopupOpen(activeSessionId)) return
    if (!uiStore.rightPanelAutoJump) {
      uiStore.markRightPanelTabUnread("app-mirror")
      return
    }
    uiStore.clearRightPanelTabUnread("app-mirror")
    uiStore.setActiveRightTab("app-mirror")
    if (uiStore.rightPanelCollapsed) uiStore.setRightPanelCollapsed(false)
  }, [appMirrorRunning])
  // 「AI 正在使用电脑」这句文案只在智能体**此刻**真的在操作浏览器时才该出现——
  // agentUsedBrowser 只管页签存不存在（历史上用过、粘住不消失，理由见上面注释），
  // 这里另外算一个当下是否活跃的信号，跟它分开。判定复用 ToolCallInfo.status（流式
  // 增量与历史重放共用同一个 builder 产出，两条路径天然一致，不需要另起一套状态）：
  // 有一条浏览器相关的工具调用还处于 pending 且不是纯 chrome shutdown。额外挂
  // isStreaming 兜底——会话流已经结束（比如刷新前中断）时不该显示"正在使用"。
  const agentBrowserActive = useMemo(() => {
    if (!isStreaming) return false
    return messages.some((message) =>
      message.tool_calls?.some(
        (toolCall) =>
          toolCall.status === "pending" &&
          isAgentBrowserToolCall(toolCall.arguments) &&
          !isAgentBrowserShutdownToolCall(toolCall.arguments),
      ),
    )
  }, [isStreaming, messages])
  const shouldHideEmptyPreview =
    !hasPlan &&
    !hasSkillTest &&
    !isAppDev &&
    !hasExtraTabs &&
    !activeSessionId &&
    artifacts.length === 0
  // Refetch skill file status when streaming completes
  useEffect(() => {
    if (activationRef.current === rightTabActivationId) return
    activationRef.current = rightTabActivationId
    setLocalTab(null)
  }, [rightTabActivationId])

  useEffect(() => {
    if (!isStreaming) {
      void refetchSkillFile()
    }
  }, [isStreaming, refetchSkillFile])

  const prevShouldHide = useRef(shouldHideEmptyPreview)
  useEffect(() => {
    if (shouldHideEmptyPreview && !prevShouldHide.current) {
      setRightPanelCollapsed(true)
    }
    prevShouldHide.current = shouldHideEmptyPreview
  }, [setRightPanelCollapsed, shouldHideEmptyPreview])

  const revealAgentBoardFileOp = useCallback(async (event: AgentBoardFileOpEvent) => {
    const projectId = Number(event.project_id)
    const filePath = event.file_path?.trim()
    if (!projectId || !filePath) return

    const artifactKey = filePath
    const opKey = [
      event.session_id,
      event.tool_call_id ?? "",
      event.action,
    ].join(":")
    const isSameOp = projectFileLastOpRef.current.get(artifactKey) === opKey
    const previousContent = projectFileContentsRef.current.get(artifactKey) ?? ""
    let nextContent: string | null = null

    if (typeof event.final_content === "string") {
      nextContent = event.final_content
    } else if (typeof event.content_preview === "string" && event.content_preview) {
      const baseContent = event.content_delta && isSameOp ? previousContent : ""
      nextContent = baseContent + event.content_preview
    } else if (event.is_final) {
      try {
        nextContent = await fetchAgentBoardProjectFileContent(projectId, filePath)
      } catch {
        nextContent = previousContent || null
      }
    }

    if (nextContent == null) return
    projectFileContentsRef.current.set(artifactKey, nextContent)
    projectFileLastOpRef.current.set(artifactKey, opKey)

    const previewType =
      event.is_final !== false || event.action === "Write"
        ? undefined
        : "file"
    const target = buildProjectFileArtifact(filePath, nextContent, Date.now(), previewType)
    // App Dev 项目文件流式写入沿用原行为：面板折叠时也弹开。但同一次编辑操作
    // 按 STREAM_DELTA_FLUSH_INTERVAL 节流会多次触发这个事件（加上完成态再一
    // 次），不是第一片内容时只静默刷新，不重新抢页签——否则用户手动切走后，
    // 下一片流式内容一到又被强制拽回预览页。
    //
    // 用 event.content_delta 判断"是不是第一片"，不能用 isSameOp（同一个
    // tool_call_id 的客户端累积标记）：流式 provider 偶尔不给 tool_call_id，
    // host 会把它记成空串，同一 session 里后续每一次全新 Write 都会撞上同一个
    // opKey，isSameOp 永远为真且不会复位；content_delta 是服务端按 offset
    // 生命周期算的（一次操作完成就清空 offset），不受这个撞键影响（见
    // review：撞键场景下 isSameOp 会把用户切走的页签/关掉的文件误判成"续传"，
    // 该给的揭示提示和未读标记就丢了）。
    revealWorkspaceArtifact(target, artifactKey, {
      revealWhenCollapsed: true,
      silentUpdate: Boolean(event.content_delta),
    })
  }, [])

  useEffect(() => {
    const projectId = appDevBoardProject?.id
    if (!projectId) return
    const socket = getSocket()
    socket.subscribeAgentBoardProject(projectId)
    const offTaskChanged = socket.onAgentBoardTaskChanged((event) => {
      if (event.project_id !== projectId) return
      const uiStore = useUiStore.getState()
      const boardTabId = appDevBoardTabId ?? "vibe-board"
      if (uiStore.rightPanelAutoJump) {
        uiStore.clearRightPanelTabUnread(boardTabId)
        if (boardTabId === "vibe-board") {
          uiStore.setActiveRightTab("vibe-board")
        } else {
          setLocalTab(boardTabId)
        }
      } else {
        uiStore.markRightPanelTabUnread(boardTabId)
      }
    })
    const offFileOp = socket.onAgentBoardFileOp((event) => {
      if (event.project_id !== projectId) return
      void revealAgentBoardFileOp(event)
    })
    return () => {
      offTaskChanged()
      offFileOp()
      socket.unsubscribeAgentBoardProject(projectId)
    }
  }, [appDevBoardProject?.id, appDevBoardTabId, revealAgentBoardFileOp])

  const tabs = useMemo<[string, string][]>(() => {
    const result: [string, string][] = []
    if (hasPlan) result.push(["situation", "规划"])
    if (activeSessionId) {
      result.push(["files", "文件"])
    } else if (!hasExtraTabs) {
      result.push(["preview", "预览"])
    }
    if (extraTabs) {
      for (const t of extraTabs) {
        result.push([t.id, t.label])
      }
    }
    if (hasSkillTest) result.push(["skill-test", "测试 SKILL"])
    // blade elite-design show 触发后才出现「专业设计」原型页签（与 git 那种「初始化后才有」一致）。
    if (eliteDesignPreviewUri) result.push(["elite-design", "专业设计"])
    if (activeSessionId && hasBrowserMirror && !isAppDev) result.push(["browser", "浏览器"])
    // appmirrord 无条件注入，没有「功能开没开」这层要判断，标签出现只看用没用过。
    if (activeSessionId && agentUsedComputerMirror) {
      result.push(["app-mirror", "电脑镜像"])
    }
    if (isAppDev) {
      result.push(["vibe-preview", "预览"])
      // 智能体自己在用的那台浏览器：只有它真的开过浏览器才给入口，否则是一个
      // 点开永远空着的页签。入口存不存在仍然粘住（agentUsedBrowser），但文案改成
      // 实时的——只有此刻真的在操作时才说「AI 正在使用电脑」，闲置时是中性的
      // 「浏览器」，不能让用户以为智能体一直在动，其实只是在生成文字。
      if (activeSessionId && hasBrowserMirror && agentUsedBrowser) {
        result.push(["browser", agentBrowserActive ? "AI 正在使用电脑" : "浏览器"])
      }
      if (showAppDevBoard) {
        result.push(["vibe-board", "看板（任务进度）"])
      }
    } else if (showAppDevBoard && appDevBoardProject) {
      // 普通对话只有真的派过任务才有看板。软件工厂那边页签常驻（上面那支），
      // 这里不能给每个对话都挂一个点开永远空着的页签。
      result.push(["vibe-board", "看板（任务进度）"])
    }
    if (!workspaceMode) return result
    const byId = new Map(result)
    return ["vibe-preview", "elite-design", "browser", "app-mirror", "files", "board", "my-tasks", "git", "members"]
      .filter((id) => byId.has(id))
      .map((id) => [id, byId.get(id)!])
  }, [
    hasPlan,
    hasSkillTest,
    isAppDev,
    showAppDevBoard,
    extraTabs,
    activeSessionId,
    hasExtraTabs,
    hasBrowserMirror,
    agentUsedBrowser,
    agentUsedComputerMirror,
    workspaceMode,
    eliteDesignPreviewUri,
    appDevBoardProject,
  ])

  const effectiveTab = useMemo(
    () => resolveEffectiveTab(tab, tabs.map(([id]) => id), workspaceDefaultTab),
    [tab, tabs, workspaceDefaultTab],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: activation id intentionally retriggers the requested tab
  useEffect(() => {
    if (!workspaceInitialTab) return
    setTabState(workspaceInitialTab)
  }, [setTabState, workspaceInitialTab, workspaceTabActivationId])

  // 恢复用户上次选的页签，整个生命周期只做一次：再灌一次会把他当下的操作顶掉。
  // 路由明确指定页签时（深链接进 /p/:id/git 之类）让位给它，并且**不**记成已恢复——
  // 否则从这种深链接进来的用户，在本次页面里永远等不到自己的页签。
  // 记住的页签对这个会话可能无效，交给 resolveEffectiveTab 兜底。
  const restoredRightTabRef = useRef(false)
  useEffect(() => {
    if (restoredRightTabRef.current || workspaceInitialTab) return
    restoredRightTabRef.current = true
    const remembered = readStoredRightTab()
    if (remembered) setTabState(remembered)
  }, [setTabState, workspaceInitialTab])

  // 普通聊天会话用图标页签顶栏；软件工厂 / 技能测试保留原有动态页签。
  const isPlainChat = Boolean(activeSessionId) && !isAppDev && !hasSkillTest && !hasExtraTabs
  // 是否停在规划页签；预览/代码的区分只由 filePreviewMode 承担，避免双份状态。
  const [planTabActive, setPlanTabActive] = useState(false)
  const filePreviewMode = useUiStore((state) => state.filePreviewMode)
  const setFilePreviewMode = useUiStore((state) => state.setFilePreviewMode)
  const plainTabs = useMemo<FileAreaTab[]>(
    () =>
      buildPlainFileAreaTabs({
        hasPlan,
        hasBrowserMirror,
        hasComputerMirror: agentUsedComputerMirror,
        hasEliteDesignPreview: Boolean(eliteDesignPreviewUri),
        hasTaskBoard: Boolean(appDevBoardProject),
      }),
    [
      hasPlan,
      hasBrowserMirror,
      agentUsedComputerMirror,
      eliteDesignPreviewUri,
      appDevBoardProject,
    ],
  )
  // 「浏览器」「电脑镜像」「专业设计」页签选中态直接由 store 的 activeRightTab 驱动：
  // event-bridge 检测到 agent 操作浏览器/应用镜像/触发专业设计会 setActiveRightTab
  // 触发自动跳转，普通聊天路径据此切过去（否则 store 信号到不了本地 plain tab 态，
  // 自动跳转对普通聊天会话失效）。
  const activePlainTab = resolveActivePlainFileAreaTab({
    storeTab,
    hasBrowserMirror,
    hasComputerMirror: agentUsedComputerMirror,
    hasPlan,
    hasTaskBoard: Boolean(appDevBoardProject),
    planTabActive,
    filePreviewMode,
    hasEliteDesignPreview: Boolean(eliteDesignPreviewUri),
  })
  const handlePlainTabSelect = useCallback(
    (next: FileAreaTab) => {
      setPlanTabActive(next === "plan")
      // 写回 URL 的 right_panel，刷新和分享都回到同一个页签。
      onManualTabChange?.(next)
      if (next === "board") {
        clearRightPanelTabUnread("vibe-board")
        // 看板由 storeTab 决定选中态（同浏览器/镜像那几个），否则 activePlainTab
        // 会被 filePreviewMode 拉回预览。
        // store 里统一用 vibe-board（`knownTabs` 里的那个名字），普通对话页签
        // 内部叫 board，两边在 resolveActivePlainFileAreaTab 里对齐。
        setStoreTab("vibe-board")
        return
      }
      if (next === "browser" || next === "app-mirror" || next === "elite-design") {
        // 手动点浏览器/电脑镜像/专业设计 = 想查看对应实时面板，与 store 同步；清掉未读徽标。
        clearRightPanelTabUnread(next)
        if (next === "elite-design" && activeSessionId) {
          setActiveEliteDesignPreviewUri(activeSessionId, null)
        }
        setStoreTab(next)
      } else if (
        useUiStore.getState().activeRightTab === "browser" ||
        useUiStore.getState().activeRightTab === "app-mirror" ||
        useUiStore.getState().activeRightTab === "elite-design" ||
        useUiStore.getState().activeRightTab === "vibe-board"
      ) {
        if (activeSessionId) {
          setActiveEliteDesignPreviewUri(activeSessionId, null)
        }
        // 离开浏览器/电脑镜像/专业设计页签：把 store tab 切走，否则 activePlainTab 仍由
        // storeTab 拉回镜像页签。按目标页签映射：规划→situation，预览/代码→preview。
        // 不能一律切 preview——否则下面 plainActivationRef 那个 effect 会因
        // activeRightTab==="preview" 清掉 planTabActive，使「镜像→规划」被弹回
        // 预览、点不中规划。
        setStoreTab(next === "plan" ? "situation" : "preview")
      }
      if (next === "preview" || next === "code") {
        setFilePreviewMode(next === "code" ? "source" : "preview")
        // 与旧 TabBar 的 setTab 一致：进入文件区即消掉 files 未读，并激活最新未读产物。
        if (useUiStore.getState().rightPanelUnreadTabs.includes("files")) {
          clearRightPanelTabUnread("files")
          activateLatestUnreadArtifact()
        }
      }
    },
    [
      activateLatestUnreadArtifact,
      activeSessionId,
      clearRightPanelTabUnread,
      onManualTabChange,
      setActiveEliteDesignPreviewUri,
      setFilePreviewMode,
      setStoreTab,
    ],
  )
  // 切换会话：回到预览页签，清掉上个会话残留的 源码/规划 选择。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 是触发源而非读取值
  useEffect(() => {
    setPlanTabActive(false)
    setFilePreviewMode("preview")
  }, [activeSessionId, setFilePreviewMode])
  // 首次出现规划内容时自动展示（与旧 TabBar 的 situation 默认行为对齐）。
  useEffect(() => {
    if (hasPlan) setPlanTabActive(true)
  }, [hasPlan])
  // 文件交付卡片 / 新产物 reveal 会 bump rightTabActivationId 并把 store 页签切到
  // preview——plain 顶栏不读 activeRightTab，这里同步离开规划页签，否则点卡片没反应。
  const plainActivationRef = useRef(rightTabActivationId)
  useEffect(() => {
    if (plainActivationRef.current === rightTabActivationId) return
    plainActivationRef.current = rightTabActivationId
    if (useUiStore.getState().activeRightTab === "preview") {
      setPlanTabActive(false)
    }
  }, [rightTabActivationId])

  const actions = (
    <div className="right-panel-actions flex items-center gap-2">
      <label className="right-panel-auto-jump flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
        <input
          type="checkbox"
          checked={rightPanelAutoJump}
          onChange={(event) => setRightPanelAutoJump(event.target.checked)}
          className="sr-only"
        />
        <span
          className={
            rightPanelAutoJump
              ? "flex h-4 w-7 items-center rounded-full bg-[hsl(var(--swf-success))] px-0.5 transition-colors"
              : "flex h-4 w-7 items-center rounded-full bg-[hsl(var(--muted-foreground))]/30 px-0.5 transition-colors"
          }
        >
          <span
            className={
              rightPanelAutoJump
                ? "h-3 w-3 translate-x-3 rounded-full bg-white transition-transform"
                : "h-3 w-3 rounded-full bg-white transition-transform"
            }
          />
        </span>
        <span>自动跳转</span>
      </label>
      {isAppDev && activeSessionId ? (
        <button
          type="button"
          disabled={isStreaming}
          onClick={() => {
            // 明确带"应用市场"字样,不要再用"发布此应用"这类容易被当成"上线"的
            // 措辞——deploy skill 的触发词里也有"发布",两个 skill 靠这几个字
            // 区分意图,消息本身必须消歧,不能指望模型每次都猜对。
            getSocket().send(
              activeSessionId,
              buildMessageContent("把当前这个应用发布到应用市场，让其他用户也能发现和安装", []),
              "executing",
            )
          }}
          className={`right-panel-publish my-1.5 flex h-9 items-center gap-1 rounded-lg px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
            workspaceMode
              ? "bg-[#18181b] text-white hover:bg-black"
              : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20"
          }`}
        >
          <Upload size={14} />
          <span className="right-panel-publish-label">发布到应用市场</span>
        </button>
      ) : null}
    </div>
  )

  if (isPlainChat && activeSessionId) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
        <FileAreaTabBar
          tabs={plainTabs}
          activeTab={activePlainTab}
          onSelect={handlePlainTabSelect}
          // 旧 TabBar 的 files 未读徽标语义：面板折叠期间来了新文件 → 预览页签亮点；
          // 自动跳转关时 agent 操作浏览器 → 浏览器页签亮点。
          unreadTabs={[
            ...(unreadTabs.includes("files") ? (["preview"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("browser") ? (["browser"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("app-mirror") ? (["app-mirror"] as FileAreaTab[]) : []),
            ...(unreadTabs.includes("elite-design") ? (["elite-design"] as FileAreaTab[]) : []),
            // 自动跳转关掉时，看板事件把 vibe-board 标成未读；普通对话这套页签栏
            // 用的是 board 这个名字，不映射的话这个红点永远出不来、也永远消不掉。
            ...(unreadTabs.includes("vibe-board") ? (["board"] as FileAreaTab[]) : []),
          ]}
          runningTabs={eliteDesignRunning ? ["elite-design"] : []}
          actions={actions}
        />
        <div className="min-h-0 flex-1">
          {activePlainTab === "plan" ? (
            <PlanPanel sessionId={activeSessionId} />
          ) : activePlainTab === "board" ? (
            <Suspense fallback={<PanelLoading label="加载看板中..." />}>
              <AppDevBoardPanel sessionId={activeSessionId} taskId={boardTaskId} />
            </Suspense>
          ) : activePlainTab === "elite-design" && eliteDesignPreviewUri ? (
            <iframe
              key={eliteDesignPreviewUri}
              title="专业设计原型"
              src={eliteDesignPreviewUri}
              className="h-full w-full border-0 bg-white"
            />
          ) : activePlainTab === "browser" ? (
            <Suspense fallback={<PanelLoading label="加载浏览器面板中..." />}>
              <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
            </Suspense>
          ) : activePlainTab === "app-mirror" ? (
            <Suspense fallback={<PanelLoading label="加载电脑镜像面板中..." />}>
              <AppMirrorViewer key={activeSessionId} sessionId={activeSessionId} />
            </Suspense>
          ) : (
            <Suspense fallback={<PanelLoading label="加载文件面板中..." />}>
              <FilePreviewTab
                sessionId={activeSessionId}
                compactLayout={compactLayout}
                modeControlledByTabBar
              />
            </Suspense>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      {workspaceMode ? (
        <WorkspaceTabBar
          tabs={tabs}
          tab={effectiveTab}
          setTab={setTab}
          unreadTabs={unreadTabs}
          actions={actions}
        />
      ) : (
        <TabBar
          tabs={tabs}
          tab={effectiveTab}
          setTab={setTab}
          unreadTabs={unreadTabs}
          actions={actions}
        />
      )}
      <div className="min-h-0 flex-1">
        {effectiveTab === "preview" ? (
          <Suspense fallback={<PanelLoading label="加载预览面板中..." />}>
            <PreviewPanel
              artifacts={artifacts}
              activeIndex={activeIndex}
              compactLayout={compactLayout}
            />
          </Suspense>
        ) : effectiveTab === "vibe-preview" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载应用中..." />}>
            <AppDevPreviewPanel
              sessionId={activeSessionId}
              projectContext={projectMessageContext}
            />
          </Suspense>
        ) : effectiveTab === "skill-test" ? (
          <Suspense fallback={<PanelLoading label="加载测试面板中..." />}>
            <SkillTestPanel />
          </Suspense>
        ) : effectiveTab === "vibe-board" && showAppDevBoard && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载看板中..." />}>
            <AppDevBoardPanel sessionId={activeSessionId} taskId={boardTaskId} />
          </Suspense>
        ) : effectiveTab === "files" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载文件面板中..." />}>
            <FilePreviewTab sessionId={activeSessionId} compactLayout={compactLayout} />
          </Suspense>
        ) : effectiveTab === "browser" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载浏览器面板中..." />}>
            <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "app-mirror" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载电脑镜像面板中..." />}>
            <AppMirrorViewer key={activeSessionId} sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "elite-design" && eliteDesignPreviewUri ? (
          <iframe
            key={eliteDesignPreviewUri}
            title="专业设计原型"
            src={eliteDesignPreviewUri}
            className="h-full w-full border-0 bg-white"
          />
        ) : extraTabs?.find((t) => t.id === effectiveTab) ? (
          <Suspense fallback={<PanelLoading label="加载中..." />}>
            {extraTabs.find((t) => t.id === effectiveTab)!.render()}
          </Suspense>
        ) : activeSessionId ? (
          <PlanPanel sessionId={activeSessionId} />
        ) : (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="右侧会显示规划进度和文件预览。"
          />
        )}
      </div>
    </div>
  )
}

function PlanPanel({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const sessionStatus = useSessionStore(
    (state) => state.sessions.find((session) => session.id === sessionId)?.status,
  )
  const mode = useSessionStore((state) => state.modes[sessionId] ?? "planning")
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const { data: allSkills } = useSkills()

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames = useMemo(
    () => allSkills.map((skill) => ({ skillId: skill.skill_id, displayName: skill.display_name })),
    [allSkills],
  )
  const onAnswer = useCallback(
    (message: string, toolCallId: string, answerData: Record<string, unknown>) => {
      getSocket().send(sessionId, message, mode, { tool_call_id: toolCallId, ...answerData })
    },
    [mode, sessionId],
  )

  if (planMessages.length === 0) {
    return (
      <EmptyState
        icon={FileText}
        title="暂无规划内容"
        description="进入规划模式后，这里会显示技能探索和计划结构。"
      />
    )
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto p-3">
      <div className="mb-2 flex items-center justify-between px-1">
        <div className="text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          {mode === "planning" ? "技能探索" : "执行计划"}
        </div>
        <div className="text-[10px] text-[hsl(var(--muted-foreground))]">
          {mode === "planning" ? "嵌入式规划视图" : "最新计划"}
        </div>
      </div>
      <Suspense fallback={<PanelLoading label="加载规划视图中..." />}>
        <PlanVisualization
          messages={planMessages}
          allSkillNames={allSkillNames}
          onAnswer={onAnswer}
          sessionStatus={sessionStatus}
          isStreaming={isStreaming}
        />
      </Suspense>
    </div>
  )
}

function PanelLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
      <p>{label}</p>
    </div>
  )
}

function EmptyState({
  icon: Icon,
  title,
  description,
}: {
  icon: typeof PanelRightOpen
  title: string
  description: string
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <Icon size={18} />
      </div>
      <div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}
