import {
  type ActiveRightTab,
  useCheckSolutionFile,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { extractLatestPlanMessages } from "@blade-hq/agent-kit/plan"
import { Database, FileText, Route, Share2, TestTube2 } from "lucide-react"
import type { ComponentType } from "react"
import { Suspense, lazy, useEffect, useMemo, useRef } from "react"

const EMPTY_MESSAGES: never[] = []

// Loose lazy helper: returns a component that accepts its own declared props.
// We cast the default export to `ComponentType<any>` so the call site can pass
// the right props without TypeScript widening every loadable to `unknown`.
type AnyComponent = ComponentType<Record<string, unknown>>

function lazyNamed<T extends object>(
  loader: () => Promise<T>,
  name: keyof T & string,
) {
  return lazy(async () => {
    const mod = await loader()
    const Component = mod[name] as unknown as AnyComponent
    return { default: Component }
  })
}

const PlanVisualization = lazyNamed(() => import("@blade-hq/agent-kit/plan"), "PlanVisualization")
const SkillTestPanel = lazyNamed(() => import("./SolutionGenerateTestPanel"), "SkillTestPanel")
const SolutionTextEditor = lazyNamed(() => import("../solution-generate/SolutionTextEditor"), "SolutionTextEditor")
const SolutionVisualization = lazyNamed(() => import("../solution-generate/SolutionVisualization"), "SolutionVisualization")
const FlowView = lazyNamed(() => import("../solution-generate/SolutionFlowView"), "SolutionFlowView")
const ResourceView = lazyNamed(() => import("../solution-generate/SolutionResourceView"), "SolutionResourceView")

type TabId = "text-editor" | "structure" | "resource" | "graph" | "solution-test" | "situation"

const TAB_CONFIG: Record<TabId, { icon: typeof FileText; label: string }> = {
  "text-editor": { icon: FileText, label: "文本编辑" },
  structure: { icon: FileText, label: "整体结构" },
  resource: { icon: Database, label: "技能管理" },
  graph: { icon: Share2, label: "关系图谱" },
  "solution-test": { icon: TestTube2, label: "Solution 测试" },
  situation: { icon: Route, label: "规划" },
}

function TabBar({
  tabs,
  tab,
  setTab,
}: {
  tabs: TabId[]
  tab: TabId
  setTab: (tab: ActiveRightTab) => void
}) {
  return (
    <div className="bg-[hsl(var(--muted))/0.7] px-4 py-3">
      <div className="mx-auto flex w-fit items-center gap-1 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))/0.92] p-1 shadow-lg">
        {tabs.map((id) => {
          const config = TAB_CONFIG[id]
          const Icon = config.icon
          const isActive = tab === id

          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id as ActiveRightTab)}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-all ${
                isActive
                  ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))] shadow-sm"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              <Icon
                size={14}
                className={
                  isActive
                    ? "text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))]"
                }
              />
              <span>{config.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function SolutionGeneratePanel({
  routeSessionId,
}: {
  routeSessionId?: string
}) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  // 用 ref 固定编辑会话 id:测试会话 auto-send 会改全局 activeSessionId,
  // 导致点"重新加载测试"时传的 source_session_id 变成测试会话 id,
  // reset 变成"测试复制到自己身上",500 或丢失编辑内容。
  const pinnedEditorId = useRef(routeSessionId ?? activeSessionId)
  const editorSessionId = routeSessionId ?? pinnedEditorId.current
  const tab = useUiStore((state) => state.activeRightTab)
  const setTab = useUiStore((state) => state.setActiveRightTab)
  const { exists: hasSolutionTest } = useCheckSolutionFile(activeSessionId)

  // Check if there are planning messages
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0

  const tabs = useMemo<TabId[]>(() => {
    const result: TabId[] = []
    if (hasPlan) result.push("situation")
    result.push("text-editor", "structure", "resource", "graph")
    if (hasSolutionTest) result.push("solution-test")
    return result
  }, [hasPlan, hasSolutionTest])

  const tabSet = useMemo(() => new Set(tabs), [tabs])

  // Compute effective tab: if current tab is valid, keep it; otherwise fall back to first
  const effectiveTab = tabSet.has(tab as TabId) ? (tab as TabId) : tabs[0] ?? "text-editor"

  // Sync effective tab back to store if it changed
  useEffect(() => {
    if (effectiveTab !== tab) {
      setTab(effectiveTab as ActiveRightTab)
    }
  }, [effectiveTab, tab, setTab])

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <TabBar tabs={tabs} tab={effectiveTab} setTab={setTab} />
      <div className="relative min-h-0 flex-1">
        {effectiveTab === "text-editor" ? (
          activeSessionId ? (
            <Suspense fallback={<PanelLoading label="加载编辑器中..." />}>
              <SolutionTextEditor
                sessionId={activeSessionId}
                defaultFilePath="solution_name/solution.yaml"
              />
            </Suspense>
          ) : (
            <EmptyState icon={FileText} title="选择一个会话" description="选择左侧文件进行编辑。" />
          )
        ) : effectiveTab === "structure" ? (
          activeSessionId ? (
            <Suspense fallback={<PanelLoading label="加载结构视图中..." />}>
              <SolutionVisualization sessionId={activeSessionId} />
            </Suspense>
          ) : (
            <EmptyState icon={FileText} title="选择一个会话" description="选择会话查看整体结构。" />
          )
        ) : effectiveTab === "resource" ? (
          activeSessionId ? (
            <Suspense fallback={<PanelLoading label="加载技能管理中..." />}>
              <ResourceView sessionId={activeSessionId} />
            </Suspense>
          ) : (
            <EmptyState icon={Database} title="选择一个会话" description="选择会话管理技能。" />
          )
        ) : effectiveTab === "graph" ? (
          activeSessionId ? (
            <Suspense fallback={<PanelLoading label="加载关系图中..." />}>
              <FlowView sessionId={activeSessionId} />
            </Suspense>
          ) : (
            <EmptyState icon={Share2} title="选择一个会话" description="选择会话查看关系图谱。" />
          )
        ) : effectiveTab === "solution-test" ? (
          <Suspense fallback={<PanelLoading label="加载测试面板中..." />}>
            <SkillTestPanel editorSessionId={editorSessionId} />
          </Suspense>
        ) : effectiveTab === "situation" && activeSessionId ? (
          <PlanPanel sessionId={activeSessionId} />
        ) : (
          <EmptyState icon={FileText} title="选择一个会话" description="右侧会显示规划进度和文件预览。" />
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
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])

  if (planMessages.length === 0) {
    return (
      <EmptyState icon={Route} title="暂无规划内容" description="进入规划模式后，这里会显示 Solution 探索和计划结构。" />
    )
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto p-3">
      <Suspense fallback={<PanelLoading label="加载规划视图中..." />}>
        <PlanVisualization
          messages={planMessages}
          allSkillNames={[]}
          onAnswer={() => {}}
          sessionStatus={sessionStatus}
          isStreaming={false}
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
  icon: typeof FileText
  title: string
  description: string
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <Icon size={18} />
      </div>
      <div>
        <div className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</div>
        <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{description}</div>
      </div>
    </div>
  )
}
