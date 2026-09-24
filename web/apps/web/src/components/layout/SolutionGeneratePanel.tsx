import {
  type ActiveRightTab,
  useCheckSolutionFile,
  useSessionDetail,
  useSessionState,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { extractLatestPlanMessages, PlanVisualization } from "@/agent/components/plan"
import { Database, Eye, FileText, Route, Share2 } from "lucide-react"
import { useEffect, useMemo, useRef } from "react"
import { SolutionTextEditor } from "../solution-generate/SolutionTextEditor"
import { SolutionVisualization } from "../solution-generate/SolutionVisualization"
import { SolutionFlowView as FlowView } from "../solution-generate/SolutionFlowView"
import { SolutionResourceView as ResourceView } from "../solution-generate/SolutionResourceView"
import { SkillTestPanel } from "./SolutionGenerateTestPanel"

type TabId =
  | "text-editor"
  | "structure"
  | "resource"
  | "graph"
  | "solution-test"
  | "situation"

const TAB_CONFIG: Record<TabId, { icon: typeof FileText; label: string }> = {
  "text-editor": { icon: FileText, label: "文本编辑" },
  structure: { icon: FileText, label: "整体结构" },
  resource: { icon: Database, label: "技能管理" },
  graph: { icon: Share2, label: "关系图谱" },
  "solution-test": { icon: Eye, label: "预览测试" },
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
      <div className="mx-auto flex w-fit items-center gap-1 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))/0.92] p-1 shadow-[var(--swf-shadow-overlay)]">
        {tabs.map((id) => {
          const config = TAB_CONFIG[id]
          const Icon = config.icon
          const isActive = tab === id

          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id as ActiveRightTab)}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                isActive
                  ? "bg-[hsl(var(--card))] text-[hsl(var(--foreground))]"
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
  const { exists: hasSolutionTest } = useCheckSolutionFile(editorSessionId)

  // Check if there are planning messages
  const messages = useSessionState(editorSessionId, (state) => state.messages)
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
          editorSessionId ? (
            <SolutionTextEditor
              sessionId={editorSessionId}
              defaultFilePath="solution_name/solution.yaml"
            />
          ) : (
            <EmptyState icon={FileText} title="选择一个会话" description="选择左侧文件进行编辑。" />
          )
        ) : effectiveTab === "structure" ? (
          editorSessionId ? (
            <SolutionVisualization sessionId={editorSessionId} />
          ) : (
            <EmptyState icon={FileText} title="选择一个会话" description="选择会话查看整体结构。" />
          )
        ) : effectiveTab === "resource" ? (
          editorSessionId ? (
            <ResourceView sessionId={editorSessionId} />
          ) : (
            <EmptyState icon={Database} title="选择一个会话" description="选择会话管理技能。" />
          )
        ) : effectiveTab === "graph" ? (
          editorSessionId ? (
            <FlowView sessionId={editorSessionId} />
          ) : (
            <EmptyState icon={Share2} title="选择一个会话" description="选择会话查看关系图谱。" />
          )
        ) : effectiveTab === "solution-test" ? (
          <SkillTestPanel editorSessionId={editorSessionId ?? undefined} />
        ) : effectiveTab === "situation" && editorSessionId ? (
          <PlanPanel sessionId={editorSessionId} />
        ) : (
          <EmptyState icon={FileText} title="选择一个会话" description="右侧会显示规划进度和文件预览。" />
        )}
      </div>
    </div>
  )
}

function PlanPanel({ sessionId }: { sessionId: string }) {
  const messages = useSessionState(sessionId, (state) => state.messages)
  // 与 ChatView 一致：实时状态优先，没有会话实例时退回详情缓存里的状态。
  const liveStatus = useSessionState(sessionId, (state) => state.status)
  const sessionDetail = useSessionDetail(sessionId)
  const sessionStatus = liveStatus ?? sessionDetail?.status
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])

  if (planMessages.length === 0) {
    return (
      <EmptyState icon={Route} title="暂无规划内容" description="进入规划模式后，这里会显示 Solution 探索和计划结构。" />
    )
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto p-3">
      <PlanVisualization
        messages={planMessages}
        allSkillNames={[]}
        onAnswer={() => {}}
        sessionStatus={sessionStatus}
        isStreaming={false}
      />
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
