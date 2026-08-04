import {
  type ActiveRightTab,
  type AppWorkspaceMode,
  apiFetch,
  buildMessageContent,
  getSocket,
  useChatStore,
  useCheckSkillFile,
  useSessionStore,
  useSkills,
  useUiStore,
} from "@/agent"
import { extractLatestPlanMessages } from "@/agent/components/plan"
import { FileAreaTabBar, type FileAreaTab } from "./FileAreaTabBar"
import {
  Clock3,
  FileText,
  GitPullRequest,
  History,
  Globe,
  Link2,
  Monitor,
  PanelRightOpen,
  Upload,
  UserCheck,
  Users,
} from "lucide-react"
import type { ComponentType, ReactNode } from "react"
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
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
const FilePreviewTab = lazyNamed(() => import("./FilePreviewTab"), "FilePreviewTab")
const SkillTestPanel = lazyNamed(() => import("./SkillTestPanel"), "SkillTestPanel")
const AppDevPreviewPanel = lazyNamed(
  () => import("./AppDevPreviewPanel"),
  "AppDevPreviewPanel",
)
const AccessUrlPanel = lazyNamed(
  () => import("../studio/app-dev/AccessUrlPanel"),
  "AccessUrlPanel",
)
const AppDevBoardPanel = lazyNamed(
  () => import("./AppDevBoardPanel"),
  "AppDevBoardPanel",
)

function AppWorkspacePanel({
  sessionId,
  mode,
  setMode,
  hasBrowserMirror,
  browserUnread,
  projectMessageContext,
}: {
  sessionId: string
  mode: AppWorkspaceMode
  setMode: (mode: AppWorkspaceMode) => void
  hasBrowserMirror: boolean
  browserUnread: boolean
  projectMessageContext?: ProjectMessageContext | null
}) {
  const options: [AppWorkspaceMode, string, ComponentType<{ size?: number }>][] = [
    ["experience", "应用体验", Monitor],
    ["access", "访问地址", Link2],
  ]
  if (hasBrowserMirror) {
    // 「应用体验」是用户自己上手用，这一栏是智能体在操作的那台浏览器的实时画面——
    // 名字必须把这层「谁在用」的区别说清楚，原来叫「测试过程」看不出是什么。
    options.splice(1, 0, ["test", "智能体操作", Globe])
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 gap-1 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
        {options.map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              setMode(id)
              if (id === "test") {
                useUiStore.getState().clearRightPanelTabUnread("browser")
              }
            }}
            className={`relative inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors ${
              mode === id
                ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            <Icon size={14} />
            {label}
            {id === "test" && browserUnread ? (
              <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-violet-500" />
            ) : null}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {mode === "experience" ? (
          <Suspense fallback={<PanelLoading label="加载应用中..." />}>
            <AppDevPreviewPanel
              sessionId={sessionId}
              projectContext={projectMessageContext}
            />
          </Suspense>
        ) : mode === "test" ? (
          hasBrowserMirror ? (
            <Suspense fallback={<PanelLoading label="加载智能体操作画面..." />}>
              <BrowserMirror key={sessionId} sessionId={sessionId} />
            </Suspense>
          ) : (
            <EmptyState
              icon={Globe}
              title="智能体操作画面暂不可用"
              description="当前运行环境没有浏览器镜像，应用体验仍可正常使用。"
            />
          )
        ) : (
          <Suspense fallback={<PanelLoading label="加载访问地址中..." />}>
            <AccessUrlPanel sessionId={sessionId} />
          </Suspense>
        )}
      </div>
    </div>
  )
}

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
              <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-violet-500 shadow-[0_0_0_3px_rgba(139,92,246,0.18)]" />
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
  "vibe-preview": Monitor,
  board: Clock3,
  "my-tasks": UserCheck,
  git: GitPullRequest,
  "git-history": History,
  browser: Globe,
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
              className={`workspace-tab-button relative inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border text-xs transition-all ${
                active
                  ? "border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 font-medium text-[hsl(var(--foreground))] shadow-sm"
                  : "w-9 border-transparent text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              }`}
              title={label}
              aria-label={label}
            >
              <Icon size={16} />
              {active ? <span className="workspace-tab-label">{label}</span> : null}
              {unreadTabs?.includes(id) ? (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-violet-500" />
              ) : null}
            </button>
          )
        })}
      </div>
      {actions ? <div className="flex shrink-0 items-center">{actions}</div> : null}
    </div>
  )
}

export function RightPanel({
  extraTabs,
  showAppDevBoard = true,
  sessionId,
  compactLayout = false,
  workspaceMode = false,
  workspaceInitialTab,
  workspaceTabActivationId = 0,
  projectMessageContext,
  onManualTabChange,
}: {
  extraTabs?: ExtraTab[]
  showAppDevBoard?: boolean
  sessionId?: string | null
  compactLayout?: boolean
  workspaceMode?: boolean
  workspaceInitialTab?: string
  workspaceTabActivationId?: number
  projectMessageContext?: ProjectMessageContext | null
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
  const rightTabActivationId = useUiStore((state) => state.rightTabActivationId)
  const rightPanelAutoJump = useUiStore((state) => state.rightPanelAutoJump)
  const unreadTabs = useUiStore((state) => state.rightPanelUnreadTabs)
  const setStoreTab = useUiStore((state) => state.setActiveRightTab)
  const setRightPanelAutoJump = useUiStore((state) => state.setRightPanelAutoJump)
  const clearRightPanelTabUnread = useUiStore((state) => state.clearRightPanelTabUnread)
  const activateLatestUnreadArtifact = useUiStore((state) => state.activateLatestUnreadArtifact)
  const [localTab, setLocalTab] = useState<string | null>(null)
  const appWorkspaceMode = useUiStore((state) => state.appWorkspaceMode)
  const setAppWorkspaceMode = useUiStore((state) => state.setAppWorkspaceMode)
  const handleAppWorkspaceModeChange = useCallback(
    (mode: AppWorkspaceMode) => {
      setAppWorkspaceMode(mode)
      if (mode !== "test") {
        setRightPanelAutoJump(false)
      }
    },
    [setAppWorkspaceMode, setRightPanelAutoJump],
  )
  const activationRef = useRef(rightTabActivationId)
  const projectFileContentsRef = useRef<Map<string, string>>(new Map())
  const projectFileLastOpRef = useRef<Map<string, string>>(new Map())
  const routedStoreTab = isAppDev && storeTab === "browser"
    ? "vibe-preview"
    : storeTab === "preview" && activeSessionId
      ? "files"
      : storeTab
  const tab = localTab ?? routedStoreTab
  const setTabState = useCallback(
    (next: string) => {
      const knownTabs: string[] = ["situation", "preview", "browser", "skill-test", "vibe-service", "vibe-preview", "vibe-board"]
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
      const hasUnreadBrowserActivity =
        isAppDev && next === "vibe-preview" && currentUnreadTabs.includes("browser")
      const hasUnread = currentUnreadTabs.includes(next) || hasUnreadBrowserActivity
      // 「浏览器」标签不改写自动跳转：这个开关同时承担浏览器镜像的标签跟随，
      // 点开浏览器面板恰恰是想围观 agent 操作，不能把跟随悄悄关掉。
      // 其余标签保持原语义：手动切换视为用户接管，只在有未读时保持开启。
      if (next !== "browser") {
        setRightPanelAutoJump(hasUnread)
      }
      if (hasUnread) {
        clearRightPanelTabUnread(next)
        if (next === "files") {
          activateLatestUnreadArtifact()
        }
      }
      if (isAppDev && next === "vibe-preview") {
        clearRightPanelTabUnread("browser")
        if (hasUnreadBrowserActivity) {
          setAppWorkspaceMode("test")
        } else if (currentUnreadTabs.includes("vibe-preview")) {
          setAppWorkspaceMode("experience")
        }
      }
      setTabState(next)
      onManualTabChange?.(next)
    },
    [
      activateLatestUnreadArtifact,
      clearRightPanelTabUnread,
      setRightPanelAutoJump,
      setTabState,
      onManualTabChange,
      isAppDev,
      setAppWorkspaceMode,
    ],
  )
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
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
    enabled: Boolean(activeSessionId && isAppDev && appDevBoardTabId),
    staleTime: 60_000,
  })

  // 浏览器镜像是否对本会话可用：探测 /browser/health。功能开关关闭时后端返回 404 → 不显示「浏览器」标签。
  const { data: hasBrowserMirror = false } = useQuery({
    queryKey: ["browser-mirror-available", activeSessionId],
    queryFn: async () => {
      const resp = await apiFetch<unknown>(`/api/sessions/${activeSessionId}/browser/health`, {
        method: "GET",
      }).then(
        () => true,
        (err: unknown) => {
          // 404 = 功能关闭；其它错误（如 503 未就绪）仍视为可用
          const status = (err as { status?: number })?.status
          return status !== undefined && status !== 404
        },
      )
      return resp
    },
    enabled: Boolean(activeSessionId),
    staleTime: 60_000,
  })

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0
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
    const uiStore = useUiStore.getState()
    if (uiStore.rightPanelAutoJump) {
      uiStore.clearRightPanelTabUnread("files")
      uiStore.clearPreviewArtifactUnread(artifactKey)
      uiStore.setActiveRightTab("preview")
      uiStore.upsertArtifact(target)
    } else {
      uiStore.upsertArtifact(target, { reveal: false, activate: false })
      uiStore.markRightPanelTabUnread("files")
      uiStore.markPreviewArtifactUnread(artifactKey)
    }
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
    if (activeSessionId && hasBrowserMirror && !isAppDev) result.push(["browser", "浏览器"])
    if (isAppDev) {
      result.push(["vibe-preview", "应用"])
      if (showAppDevBoard) {
        result.push(["vibe-board", "看板（任务进度）"])
      }
    }
    if (!workspaceMode) return result
    const byId = new Map(result)
    return ["vibe-preview", "files", "board", "my-tasks", "git", "git-history", "members"]
      .filter((id) => byId.has(id))
      .map((id) => [id, byId.get(id)!])
  }, [hasPlan, hasSkillTest, isAppDev, showAppDevBoard, extraTabs, activeSessionId, hasExtraTabs, hasBrowserMirror, workspaceMode])

  // Fall back to "preview" if current tab is no longer valid
  const effectiveTab = useMemo(() => {
    const validTabs = tabs.map(([id]) => id)
    if (validTabs.includes(tab)) return tab
    return validTabs[0] ?? "preview"
  }, [tab, tabs])

  // biome-ignore lint/correctness/useExhaustiveDependencies: activation id intentionally retriggers the requested tab
  useEffect(() => {
    if (!workspaceInitialTab) return
    if (workspaceInitialTab === "vibe-access") {
      setAppWorkspaceMode("access")
      setTabState("vibe-preview")
      return
    }
    setTabState(workspaceInitialTab)
  }, [setTabState, workspaceInitialTab, workspaceTabActivationId])

  // 普通聊天会话用图标页签顶栏；软件工厂 / 技能测试保留原有动态页签。
  const isPlainChat = Boolean(activeSessionId) && !isAppDev && !hasSkillTest && !hasExtraTabs
  // 是否停在规划页签；预览/代码的区分只由 filePreviewMode 承担，避免双份状态。
  const [planTabActive, setPlanTabActive] = useState(false)
  const filePreviewMode = useUiStore((state) => state.filePreviewMode)
  const setFilePreviewMode = useUiStore((state) => state.setFilePreviewMode)
  const plainTabs = useMemo<FileAreaTab[]>(
    () => [
      // 规划不属于文件区页签，但普通聊天进过规划模式后仍需要入口，否则是功能回退。
      ...(hasPlan ? (["plan"] as FileAreaTab[]) : []),
      "preview",
      "code",
      // 浏览器镜像：普通聊天会话也要能围观 agent 操作沙盒浏览器（health 可用时才显示）。
      ...(hasBrowserMirror ? (["browser"] as FileAreaTab[]) : []),
      // 仪表盘/数据库/文件存储/设置 尚未实现，先隐藏；实现后再加回（FileAreaTabBar 已支持）。
    ],
    [hasPlan, hasBrowserMirror],
  )
  // 「浏览器」页签选中态直接由 store 的 activeRightTab 驱动：event-bridge 检测到 agent
  // 操作浏览器会 setActiveRightTab("browser") 触发自动跳转，普通聊天路径据此切过去
  // （否则 store 信号到不了本地 plain tab 态，自动跳转对普通聊天会话失效）。
  const activePlainTab: FileAreaTab = storeTab === "browser" && hasBrowserMirror
    ? "browser"
    : hasPlan && planTabActive
      ? "plan"
      : filePreviewMode === "source"
        ? "code"
        : "preview"
  const handlePlainTabSelect = useCallback(
    (next: FileAreaTab) => {
      setPlanTabActive(next === "plan")
      if (next === "browser") {
        // 手动点浏览器 = 想围观，与 store 同步；清掉未读徽标。
        clearRightPanelTabUnread("browser")
        setStoreTab("browser")
      } else if (useUiStore.getState().activeRightTab === "browser") {
        // 离开浏览器页签：把 store tab 切走，否则 activePlainTab 仍由 storeTab==="browser" 拉回浏览器。
        // 按目标页签映射：规划→situation，预览/代码→preview。不能一律切 preview——
        // 否则下面 plainActivationRef 那个 effect 会因 activeRightTab==="preview" 清掉 planTabActive，
        // 使「浏览器→规划」被弹回预览、点不中规划。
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
    [activateLatestUnreadArtifact, clearRightPanelTabUnread, setFilePreviewMode, setStoreTab],
  )
  // 切换会话：回到预览页签，清掉上个会话残留的 源码/规划 选择。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 是触发源而非读取值
  useEffect(() => {
    setPlanTabActive(false)
    setFilePreviewMode("preview")
    setAppWorkspaceMode("experience")
  }, [activeSessionId, setFilePreviewMode])
  // biome-ignore lint/correctness/useExhaustiveDependencies: activation id retriggers repeated browser activity even when the tab id is unchanged
  useEffect(() => {
    if (isAppDev && storeTab === "browser") {
      setAppWorkspaceMode("test")
    }
  }, [isAppDev, rightTabActivationId, storeTab])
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
              ? "flex h-4 w-7 items-center rounded-full bg-emerald-500 px-0.5 transition-colors"
              : "flex h-4 w-7 items-center rounded-full bg-[hsl(var(--muted-foreground))]/30 px-0.5 transition-colors"
          }
        >
          <span
            className={
              rightPanelAutoJump
                ? "h-3 w-3 translate-x-3 rounded-full bg-white shadow-sm transition-transform"
                : "h-3 w-3 rounded-full bg-white shadow-sm transition-transform"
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
          <Upload size={13} />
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
          ]}
          actions={actions}
        />
        <div className="min-h-0 flex-1">
          {activePlainTab === "plan" ? (
            <PlanPanel sessionId={activeSessionId} />
          ) : activePlainTab === "browser" ? (
            <Suspense fallback={<PanelLoading label="加载浏览器面板中..." />}>
              <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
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
          unreadTabs={
            isAppDev && unreadTabs.includes("browser")
              ? [...unreadTabs, "vibe-preview"]
              : unreadTabs
          }
          actions={actions}
        />
      ) : (
        <TabBar
          tabs={tabs}
          tab={effectiveTab}
          setTab={setTab}
          unreadTabs={
            isAppDev && unreadTabs.includes("browser")
              ? [...unreadTabs, "vibe-preview"]
              : unreadTabs
          }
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
          <AppWorkspacePanel
            sessionId={activeSessionId}
            mode={appWorkspaceMode}
            setMode={handleAppWorkspaceModeChange}
            hasBrowserMirror={hasBrowserMirror}
            browserUnread={unreadTabs.includes("browser")}
            projectMessageContext={projectMessageContext}
          />
        ) : effectiveTab === "skill-test" ? (
          <Suspense fallback={<PanelLoading label="加载测试面板中..." />}>
            <SkillTestPanel />
          </Suspense>
        ) : effectiveTab === "vibe-board" && showAppDevBoard && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载看板中..." />}>
            <AppDevBoardPanel sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "files" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载文件面板中..." />}>
            <FilePreviewTab sessionId={activeSessionId} compactLayout={compactLayout} />
          </Suspense>
        ) : effectiveTab === "browser" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载浏览器面板中..." />}>
            <BrowserMirror key={activeSessionId} sessionId={activeSessionId} />
          </Suspense>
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
