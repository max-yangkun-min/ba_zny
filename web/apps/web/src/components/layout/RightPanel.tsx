import {
  type ActiveRightTab,
  buildMessageContent,
  getSocket,
  publishedAppsApi,
  useChatStore,
  useCheckSkillFile,
  useSessionStore,
  useSkills,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { extractLatestPlanMessages } from "@blade-hq/agent-kit/plan"
import {
  FileText,
  PanelRightOpen,
  Upload,
  Trash2,
} from "lucide-react"
import type { ComponentType, ReactNode } from "react"
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"

export interface ExtraTab {
  id: string
  label: string
  render: () => ReactNode
}

const EMPTY_MESSAGES: never[] = []

function lazyNamed<TName extends string>(
  // biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
  loader: () => Promise<Record<TName, ComponentType<any>>>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const PlanVisualization = lazyNamed(() => import("@blade-hq/agent-kit/plan"), "PlanVisualization")
const PreviewPanel = lazyNamed(() => import("../preview/PreviewPanel"), "PreviewPanel")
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

function TabBar({
  tabs,
  tab,
  setTab,
  actions,
}: {
  tabs: [string, string][]
  tab: string
  setTab: (tab: string) => void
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
            className={`relative shrink-0 whitespace-nowrap px-3 py-2.5 text-xs font-medium transition-colors ${
              tab === id
                ? "text-[hsl(var(--foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            {label}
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

export function RightPanel({
  extraTabs,
  showAppDevBoard = true,
  sessionId,
}: { extraTabs?: ExtraTab[]; showAppDevBoard?: boolean; sessionId?: string | null } = {}) {
  const globalActiveSessionId = useSessionStore((state) => state.activeSessionId)
  const activeSessionId = sessionId === undefined ? globalActiveSessionId : sessionId
  const solutionId = useSessionStore(
    (state) => state.sessions.find((s) => s.id === activeSessionId)?.solution_id,
  )
  const isAppDev = solutionId === "app-dev"

  const storeTab = useUiStore((state) => state.activeRightTab)
  const rightTabActivationId = useUiStore((state) => state.rightTabActivationId)
  const setStoreTab = useUiStore((state) => state.setActiveRightTab)
  const [localTab, setLocalTab] = useState<string | null>(null)
  const activationRef = useRef(rightTabActivationId)
  const routedStoreTab = storeTab === "preview" && activeSessionId ? "files" : storeTab
  const tab = localTab ?? routedStoreTab
  const setTab = useCallback(
    (next: string) => {
      const knownTabs: string[] = ["situation", "preview", "skill-test", "vibe-service", "vibe-preview", "vibe-access", "vibe-board"]
      if (knownTabs.includes(next)) {
        setLocalTab(null)
        setStoreTab(next as ActiveRightTab)
      } else {
        setLocalTab(next)
      }
    },
    [setStoreTab],
  )
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const setRightPanelCollapsed = useUiStore((state) => state.setRightPanelCollapsed)
  const { exists: hasSkillTest, refetch: refetchSkillFile } = useCheckSkillFile(activeSessionId)
  const isStreaming = useChatStore(
    (state) => (activeSessionId ? state.isStreaming[activeSessionId] : false) ?? false,
  )
  const { data: publishedApps } = useQuery({
    queryKey: ["published-apps"],
    queryFn: () => publishedAppsApi.listPublishedApps(),
    enabled: Boolean(isAppDev && activeSessionId),
    refetchInterval: isAppDev ? 8_000 : false,
  })
  const isAppDevPublished = useMemo(
    () => Boolean(publishedApps?.some((app) => app.session_id === activeSessionId)),
    [activeSessionId, publishedApps],
  )

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0
  const hasExtraTabs = (extraTabs?.length ?? 0) > 0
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
    if (isAppDev) {
      result.push(["vibe-preview", "预览"])
      result.push(["vibe-access", "访问地址"])
      if (showAppDevBoard) {
        result.push(["vibe-board", "看板"])
      }
    }
    return result
  }, [hasPlan, hasSkillTest, isAppDev, showAppDevBoard, extraTabs, activeSessionId, hasExtraTabs])

  // Fall back to "preview" if current tab is no longer valid
  const effectiveTab = useMemo(() => {
    const validTabs = tabs.map(([id]) => id)
    if (validTabs.includes(tab)) return tab
    return validTabs[0] ?? "preview"
  }, [tab, tabs])

  const deployAction = isAppDev && activeSessionId ? (
    <button
      type="button"
      disabled={isStreaming}
      onClick={() => {
        const text = isAppDevPublished ? "下线此应用" : "发布此应用"
        if (isAppDevPublished && !window.confirm("确认下线此应用？")) {
          return
        }
        getSocket().send(activeSessionId, buildMessageContent(text, []), "executing")
      }}
      className={`my-1.5 flex items-center gap-1 rounded-lg px-3 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 ${
        isAppDevPublished
          ? "bg-[hsl(var(--destructive))]/10 text-[hsl(var(--destructive))] hover:bg-[hsl(var(--destructive))]/15"
          : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20"
      }`}
    >
      {isAppDevPublished ? <Trash2 size={13} /> : <Upload size={13} />}
      {isAppDevPublished ? "下线" : "发布"}
    </button>
  ) : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <TabBar tabs={tabs} tab={effectiveTab} setTab={setTab} actions={deployAction} />
      <div className="min-h-0 flex-1">
        {effectiveTab === "preview" ? (
          <Suspense fallback={<PanelLoading label="加载预览面板中..." />}>
            <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
          </Suspense>
        ) : effectiveTab === "vibe-preview" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载预览面板中..." />}>
            <AppDevPreviewPanel sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "skill-test" ? (
          <Suspense fallback={<PanelLoading label="加载测试面板中..." />}>
            <SkillTestPanel />
          </Suspense>
        ) : effectiveTab === "vibe-access" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载访问地址中..." />}>
            <AccessUrlPanel sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "vibe-board" && showAppDevBoard && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载看板中..." />}>
            <AppDevBoardPanel sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "files" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载文件面板中..." />}>
            <FilePreviewTab />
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
