import {
  type ActiveRightTab,
  type ResourceBase,
  sendSessionMessage,
  useCheckSkillFile,
  useSessionDetail,
  useSessionState,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { extractLatestPlanMessages, PlanVisualization, type SkillCatalogItem } from "@/agent/components/plan"
import type { AskUserAnswerData } from "@blade-hq/agent-react/internal"
import { FileText, GitBranch, Loader2, PanelRightOpen, TestTube2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { SkillExistingResources } from "../skill-editor/SkillExistingResources"
import { DetailPanel } from "../skill-editor/DetailPanel"
import { FlowView as SkillVisualization } from "../skill-editor/FlowView"
import { TextEditor } from "../editor/TextEditor"
import { PanelTabBar } from "./PanelTabBar"
import { SkillTestPanel } from "./SkillTestPanel"
import { useSkillCreatorStore } from "@/stores/workbench-store"
import { useSkillInfo } from "../skill-editor/skill-info-query"
import { SkillFlowView, useSkillFlowNames } from "../skill-editor/SkillFlowView"


function TabBar(
  {
    tabs,
    tab,
    setTab,
  }: {
    tabs: [string, string][]
    tab: string
    setTab: (tab: ActiveRightTab) => void
  },
) {
  const tabIcons: Partial<Record<string, typeof FileText>> = {
    situation: GitBranch,
    "text-editor": FileText,
    visualization: GitBranch,
    "skill-test": TestTube2,
  }

  return (
    <PanelTabBar
      items={tabs.map(([id, label]) => ({ id, label, icon: tabIcons[id] ?? FileText }))}
      value={tab}
      onValueChange={(id) => setTab(id as ActiveRightTab)}
    />
  )
}

export function SkillCreatorPanel() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const tab = useUiStore((state) => state.activeRightTab)
  const setTab = useUiStore((state) => state.setActiveRightTab)
  const selectedResource = useSkillCreatorStore((state) => state.selectedResource)
  const detailPanelOpen = useSkillCreatorStore((state) => state.detailPanelOpen)
  const setSelectedResource = useSkillCreatorStore((state) => state.setSelectedResource)
  const setDetailPanelOpen = useSkillCreatorStore((state) => state.setDetailPanelOpen)
  const activeWorkspaceTab = useSkillCreatorStore((state) => state.activeWorkspaceTab)
  const { exists: hasSkillTest } = useCheckSkillFile(activeSessionId)

  // 复用左面板的 skill-info 查询缓存，拿到 SKILL 测试 session id。
  // 当左面板切到 "SKILL 测试" tab 时，TextEditor 也跟着切到测试 session
  // 的工作区，文件点击预览才能正确显示。
  const { data: skillInfo } = useSkillInfo(activeSessionId)
  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const workspaceSessionId =
    activeWorkspaceTab === "test" && skillTestSessionId ? skillTestSessionId : activeSessionId

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useSessionState(activeSessionId, (state) => state.messages)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0

  const tabs = useMemo<[string, string][]>(() => {
    const result: [string, string][] = []
    if (hasPlan) result.push(["situation", "规划"])
    result.push(["text-editor", "文本编辑"])
    result.push(["visualization", "可视化"])
    if (hasSkillTest) result.push(["skill-test", "SKILL 测试"])
    return result
  }, [hasPlan, hasSkillTest])
  const tabIds = useMemo(() => new Set(tabs.map(([id]) => id)), [tabs])

  useEffect(() => {
    if (!activeSessionId) return
    setTab("visualization" as ActiveRightTab)
  }, [activeSessionId, setTab])

  // Skill Editor owns its center panel. Global preview/file events may switch
  // activeRightTab to ordinary chat tabs; keep the editor on a valid tab.
  const effectiveTab =
    tab === "situation" && !hasPlan
      ? "visualization"
      : tab === "skill-test" && !hasSkillTest
        ? "visualization"
        : tabIds.has(tab as string)
          ? (tab as string)
          : "visualization"
  useEffect(() => {
    if (!activeSessionId) return
    if (effectiveTab !== tab) {
      setTab(effectiveTab as ActiveRightTab)
    }
  }, [activeSessionId, effectiveTab, setTab, tab])
  const handleSelectResource = useCallback((resource: ResourceBase) => {
    setSelectedResource(resource)
    setDetailPanelOpen(true)
  }, [setDetailPanelOpen, setSelectedResource])

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <TabBar tabs={tabs} tab={effectiveTab} setTab={setTab} />
      <div className="min-h-0 flex-1">
        {effectiveTab === "text-editor" ? workspaceSessionId ? (
          <TextEditor sessionId={workspaceSessionId} defaultFilePath="skill_data/SKILL.md" />
        ) : (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="选择左侧文件进行编辑。"
          />
        ) : effectiveTab === "visualization" ? activeSessionId ? (
          <VisualizationTab key={activeSessionId} sessionId={activeSessionId} onSelectResource={handleSelectResource} />
        ) : (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="选择左侧文件查看可视化视图。"
          />
        ) : effectiveTab === "skill-test" ? (
          <SkillTestPanel />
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
      {activeSessionId && effectiveTab !== "skill-test" ? <SkillExistingResources sessionId={activeSessionId} /> : null}
      {detailPanelOpen ? (
        <DetailPanel
          resource={selectedResource}
          onClose={() => {
            setDetailPanelOpen(false)
            setSelectedResource(null)
          }}
        />
      ) : null}
    </div>
  )
}

/**
 * 可视化页签：技能主体是固定流程（flows/main.yaml）时画流程；只有内部流程的混合型技能
 * 照旧画 SKILL.md，顶上列出内部流程，点开进流程图；没有流程时与原来一样。
 */
function VisualizationTab({
  sessionId,
  onSelectResource,
}: {
  sessionId: string
  onSelectResource: (resource: ResourceBase) => void
}) {
  const { names, loading, error, retry } = useSkillFlowNames(sessionId)
  const [openInternal, setOpenInternal] = useState<string | null>(null)
  // 有未完成的人工编辑就一直显示那条流程（文件没了也一样），直到完成或放弃；
  // 编辑的是内部流程时，完成后也停在它上面
  const pendingName = useSkillCreatorStore((state) =>
    state.flowEdit?.sessionId === sessionId ? state.flowEdit.name : null,
  )
  useEffect(() => {
    if (pendingName && pendingName !== "main") setOpenInternal(pendingName)
  }, [pendingName])
  if (pendingName) {
    return (
      <SkillFlowView
        sessionId={sessionId}
        names={names.includes(pendingName) ? names : [pendingName, ...names]}
        onBack={pendingName === "main" ? undefined : () => setOpenInternal(null)}
      />
    )
  }
  // 先知道有没有流程再画：否则固定流程技能会先闪一下 SKILL.md 视图
  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Loader2 size={16} className="animate-spin" />
      </div>
    )
  }
  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
        读不到技能的流程目录：{error.message}
        <button type="button" onClick={retry} className="rounded-md border border-border px-3 py-1 text-xs">
          重试
        </button>
      </div>
    )
  }
  if (names.includes("main")) return <SkillFlowView sessionId={sessionId} names={names} />
  if (openInternal && names.includes(openInternal)) {
    return (
      <SkillFlowView
        key={openInternal}
        sessionId={sessionId}
        names={[openInternal, ...names.filter((name) => name !== openInternal)]}
        onBack={() => setOpenInternal(null)}
      />
    )
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      {names.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
          <span className="text-muted-foreground">正文按需调用的内部流程（运行时不问人）：</span>
          {names.map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => setOpenInternal(name)}
              className="rounded-full border border-violet-300 bg-violet-500/10 px-2 py-0.5 font-medium text-violet-700"
            >
              ⚡ {name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="min-h-0 flex-1">
        <SkillVisualization sessionId={sessionId} onSelectResource={onSelectResource} />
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
  // 手选模式优先，其次服务端模式；都没有时这个规划面板按 planning 展示（保持旧默认值）。
  const modeOverride = useSessionStore((state) => state.modeOverrides[sessionId])
  const serverMode = useSessionState(sessionId, (state) => state.mode)
  const mode = modeOverride ?? serverMode ?? "planning"
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames: SkillCatalogItem[] = []
  const onAnswer = useCallback(
    (message: string, toolCallId: string, answerData: AskUserAnswerData) => {
      void sendSessionMessage(sessionId, message, mode, { tool_call_id: toolCallId, ...answerData })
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
        <div className="text-[10px] font-medium tracking-[0.18em] text-muted-foreground uppercase">
          {mode === "planning" ? "技能探索" : "执行计划"}
        </div>
        <div className="text-[10px] text-muted-foreground">
          {mode === "planning" ? "嵌入式规划视图" : "最新计划"}
        </div>
      </div>
      <PlanVisualization
        messages={planMessages}
        allSkillNames={allSkillNames}
        onAnswer={onAnswer}
        sessionStatus={sessionStatus}
        isStreaming={isStreaming}
      />
    </div>
  )
}

function EmptyState(
  {
    icon: Icon,
    title,
    description,
  }: {
    icon: typeof PanelRightOpen
    title: string
    description: string
  },
) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground">
        <Icon size={18} />
      </div>
      <div>
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
      </div>
    </div>
  )
}
