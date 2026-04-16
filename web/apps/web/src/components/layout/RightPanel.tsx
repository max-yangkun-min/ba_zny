import { useConfigStore } from "@/stores/config-store"
import {
  type PreviewTarget,
  type ActiveRightTab,
  getSocket,
  useChatStore,
  useCheckSkillFile,
  useSessionStore,
  useSkills,
  useUiStore,
} from "@agent/core"
import { extractLatestPlanMessages } from "@agent/core/plan"
import { FileText, PanelRightOpen } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy, useCallback, useEffect, useMemo } from "react"

const EMPTY_MESSAGES: never[] = []
const FIXED_BROWSER_PREVIEW_KEY = "__fixed_browser_preview__"

function lazyNamed<TName extends string>(
  // biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
  loader: () => Promise<Record<TName, ComponentType<any>>>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const PlanVisualization = lazyNamed(() => import("@agent/core/plan"), "PlanVisualization")
const PreviewPanel = lazyNamed(() => import("../preview/PreviewPanel"), "PreviewPanel")
const SkillTestPanel = lazyNamed(() => import("./SkillTestPanel"), "SkillTestPanel")
const VibeCodingServicePanel = lazyNamed(
  () => import("./VibeCodingServicePanel"),
  "VibeCodingServicePanel",
)
const VibeCodingPreviewPanel = lazyNamed(
  () => import("./VibeCodingPreviewPanel"),
  "VibeCodingPreviewPanel",
)

function TabBar({
  tabs,
  tab,
  setTab,
}: {
  tabs: [ActiveRightTab, string][]
  tab: ActiveRightTab
  setTab: (tab: ActiveRightTab) => void
}) {
  return (
    <div className="flex border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3">
      {tabs.map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => setTab(id)}
          className={`relative px-3 py-2.5 text-xs font-medium transition-colors ${
            tab === id
              ? "text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          {label}
          {tab === id && <span className="absolute inset-x-2 bottom-0 h-px bg-[hsl(var(--primary))]" />}
        </button>
      ))}
    </div>
  )
}

function buildFixedBrowserPreviewTarget(browserUrl: string): PreviewTarget | null {
  const trimmed = browserUrl.trim()
  if (!trimmed) return null

  try {
    const parsed = new URL(trimmed)
    const host = parsed.host || parsed.hostname || "网页"
    return {
      type: "url",
      content: parsed.toString(),
      title: `网页 · ${host}`,
      key: FIXED_BROWSER_PREVIEW_KEY,
    }
  } catch {
    return null
  }
}

export function RightPanel() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const templateId = useSessionStore(
    (state) => state.sessions.find((s) => s.id === activeSessionId)?.template_id,
  )
  const isVibeCoding = templateId === "vibe_coding"

  const tab = useUiStore((state) => state.activeRightTab)
  const setTab = useUiStore((state) => state.setActiveRightTab)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const upsertArtifact = useUiStore((state) => state.upsertArtifact)
  const removeArtifactByKey = useUiStore((state) => state.removeArtifactByKey)
  const browserUrl = useConfigStore((state) => state.browserUrl)
  const { exists: hasSkillTest, refetch: refetchSkillFile } = useCheckSkillFile(activeSessionId)
  const isStreaming = useChatStore(
    (state) => (activeSessionId ? state.isStreaming[activeSessionId] : false) ?? false,
  )

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0
  const fixedBrowserPreview = useMemo(
    () => buildFixedBrowserPreviewTarget(browserUrl),
    [browserUrl],
  )
  const currentFixedBrowserArtifact = useMemo(
    () => artifacts.find((artifact) => artifact.key === FIXED_BROWSER_PREVIEW_KEY) ?? null,
    [artifacts],
  )

  // Refetch skill file status when streaming completes
  useEffect(() => {
    if (!isStreaming) {
      void refetchSkillFile()
    }
  }, [isStreaming, refetchSkillFile])

  useEffect(() => {
    if (!activeSessionId || messages.length === 0 || fixedBrowserPreview == null) {
      removeArtifactByKey(FIXED_BROWSER_PREVIEW_KEY)
      return
    }

    if (
      currentFixedBrowserArtifact?.content === fixedBrowserPreview.content &&
      currentFixedBrowserArtifact?.title === fixedBrowserPreview.title
    ) {
      return
    }

    upsertArtifact(fixedBrowserPreview, { reveal: false, activate: false })
  }, [
    activeSessionId,
    currentFixedBrowserArtifact,
    fixedBrowserPreview,
    messages.length,
    removeArtifactByKey,
    upsertArtifact,
  ])

  const tabs = useMemo<[ActiveRightTab, string][]>(() => {
    const result: [ActiveRightTab, string][] = []
    if (hasPlan) result.push(["situation", "规划"])
    result.push(["preview", "预览"])
    if (hasSkillTest) result.push(["skill-test", "测试 SKILL"])
    if (isVibeCoding) {
      result.push(["vibe-service", "服务管理"])
      result.push(["vibe-preview", "测试预览"])
    }
    return result
  }, [hasPlan, hasSkillTest, isVibeCoding])

  // Fall back to "preview" if current tab is no longer valid
  const effectiveTab = useMemo(() => {
    const validTabs = tabs.map(([id]) => id)
    if (validTabs.includes(tab)) return tab
    return "preview" as ActiveRightTab
  }, [tab, tabs])

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <TabBar tabs={tabs} tab={effectiveTab} setTab={setTab} />
      <div className="min-h-0 flex-1">
        {effectiveTab === "preview" ? (
          <Suspense fallback={<PanelLoading label="加载预览面板中..." />}>
            <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
          </Suspense>
        ) : effectiveTab === "skill-test" ? (
          <Suspense fallback={<PanelLoading label="加载测试面板中..." />}>
            <SkillTestPanel />
          </Suspense>
        ) : effectiveTab === "vibe-service" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载服务管理中..." />}>
            <VibeCodingServicePanel sessionId={activeSessionId} />
          </Suspense>
        ) : effectiveTab === "vibe-preview" && activeSessionId ? (
          <Suspense fallback={<PanelLoading label="加载测试预览中..." />}>
            <VibeCodingPreviewPanel sessionId={activeSessionId} />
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
    () => allSkills.map((skill) => skill.skill_id),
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
