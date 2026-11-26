import {
  type ActiveRightTab,
  sendSessionMessage,
  useSessionDetail,
  useSessionState,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { extractLatestPlanMessages, PlanVisualization, type SkillCatalogItem } from "@/agent/components/plan"
import type { AskUserAnswerData } from "@blade-hq/agent-react/internal"
import { FileText, FlaskConical, GitBranch, Loader2, PanelRightOpen } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { SkillExistingResources } from "../skill-editor/SkillExistingResources"
import { DetailPanel } from "../skill-editor/DetailPanel"
import { TextEditor } from "../editor/TextEditor"
import { PanelTabBar } from "./PanelTabBar"
import { SkillTestPanel } from "./SkillTestPanel"
import { useSkillCreatorStore } from "@/stores/workbench-store"
import { useSkillInfo } from "../skill-editor/skill-info-query"
import { SkillFlowView, useSkillFlowNames } from "../skill-editor/SkillFlowView"
import { SkillFlowRefsContext, SkillVisualization } from "../editor/SkillVisualization"
import { countChanges } from "../skill-editor/flow-draft"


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
  const setTab = useUiStore((state) => state.revealRightTab)
  const selectedResource = useSkillCreatorStore((state) => state.selectedResource)
  const detailPanelOpen = useSkillCreatorStore((state) => state.detailPanelOpen)
  const setSelectedResource = useSkillCreatorStore((state) => state.setSelectedResource)
  const setDetailPanelOpen = useSkillCreatorStore((state) => state.setDetailPanelOpen)
  const activeWorkspaceTab = useSkillCreatorStore((state) => state.activeWorkspaceTab)
  const setActiveWorkspaceTab = useSkillCreatorStore((state) => state.setActiveWorkspaceTab)
  // 测试是个动作(左上「▶ 测试」进入),不和「文本编辑 / 可视化」两个视图并排
  const testing = activeWorkspaceTab === "test"
  // 进入测试先落到测试对话(测试会话也是对话面板挂载时才建),要看文件再用横幅里的按钮切
  useEffect(() => {
    if (testing) setTab("visualization" as ActiveRightTab)
  }, [testing, setTab])

  const { data: skillInfo } = useSkillInfo(activeSessionId)
  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const workspaceSessionId =
    activeWorkspaceTab === "test" && skillTestSessionId ? skillTestSessionId : activeSessionId

  const messages = useSessionState(activeSessionId, (state) => state.messages)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const hasPlan = planMessages.length > 0

  const tabs = useMemo<[string, string][]>(() => {
    const result: [string, string][] = []
    if (hasPlan) result.push(["situation", "规划"])
    result.push(["text-editor", "文本编辑"])
    result.push(["visualization", "可视化"])
    return result
  }, [hasPlan])
  const tabIds = useMemo(() => new Set(tabs.map(([id]) => id)), [tabs])

  useEffect(() => {
    if (!activeSessionId) return
    setTab("visualization" as ActiveRightTab)
  }, [activeSessionId, setTab])

  const effectiveTab =
    tab === "situation" && !hasPlan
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

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {testing ? (
        <div className="flex items-center gap-2 border-b border-border bg-amber-500/10 px-4 py-2 text-xs text-amber-700">
          <FlaskConical size={13} />
          <span>测试中 · 用的是当前草稿，这里的对话不会改动技能文件；草稿里的固定流程要发布后才能跑</span>
          {/* 左侧文件树此时是测试工作区：点文件会切到 text-editor，这里能切回对话 */}
          <button
            type="button"
            onClick={() => setTab((effectiveTab === "text-editor" ? "visualization" : "text-editor") as ActiveRightTab)}
            className="ml-auto rounded-md border border-border bg-background px-2.5 py-1 text-foreground hover:bg-accent"
          >
            {effectiveTab === "text-editor" ? "回到测试对话" : "看测试文件"}
          </button>
          <button
            type="button"
            onClick={() => setActiveWorkspaceTab("definition")}
            className=" rounded-md border border-border bg-background px-2.5 py-1 text-foreground hover:bg-accent"
          >
            结束测试，回到编辑
          </button>
        </div>
      ) : (
        <TabBar tabs={tabs} tab={effectiveTab} setTab={setTab} />
      )}
      <div className="min-h-0 flex-1">
        {testing && effectiveTab === "text-editor" && skillTestSessionId ? (
          <TextEditor key={skillTestSessionId} sessionId={skillTestSessionId} />
        ) : testing ? (
          <SkillTestPanel />
        ) : effectiveTab === "text-editor" ? workspaceSessionId ? (
          <TextEditor sessionId={workspaceSessionId} defaultFilePath="skill_data/SKILL.md" />
        ) : (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="选择左侧文件进行编辑。"
          />
        ) : effectiveTab === "visualization" ? activeSessionId ? (
          <VisualizationTab key={activeSessionId} sessionId={activeSessionId} />
        ) : (
          <EmptyState
            icon={PanelRightOpen}
            title="选择一个会话"
            description="选择左侧文件查看可视化视图。"
          />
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
      {activeSessionId && !testing ? <SkillExistingResources sessionId={activeSessionId} /> : null}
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

function VisualizationTab({
  sessionId,
}: {
  sessionId: string
}) {
  const { names, loading, error, retry } = useSkillFlowNames(sessionId)
  const [openInternal, setOpenInternal] = useState<string | null>(null)
  const pendingName = useSkillCreatorStore((state) =>
    state.flowEdit?.sessionId === sessionId ? state.flowEdit.name : null,
  )
  const setFlowEdit = useSkillCreatorStore((state) => state.setFlowEdit)
  const streaming = useSessionState(sessionId, (state) => state.isStreaming)
  // 空流程进人工编辑，点「完成」才写 flows/main.yaml，并把 SKILL.md 的执行流程改成调用 workflow:run
  const startNewFlow = () => {
    const pending = useSkillCreatorStore.getState().flowEdit
    if (
      pending &&
      countChanges(pending.baseSteps, pending.flow.steps) > 0 &&
      !window.confirm(`flows/${pending.name}.yaml 还有没保存的人工编辑改动，放弃它们？`)
    ) {
      return
    }
    setFlowEdit({ sessionId, name: "main", flow: { name: "main", steps: [] }, baseText: "", baseSteps: [], selectedId: null })
  }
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
      {names.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
          <span className="text-muted-foreground">想每次按固定步骤自动跑（工作流）：跟右边助手说，或</span>
          <button
            type="button"
            onClick={startNewFlow}
            disabled={streaming}
            title={streaming ? "助手这一轮还在跑，结束后再人工编辑" : undefined}
            className="rounded-full border border-violet-300 bg-violet-500/10 px-2 py-0.5 font-medium text-violet-700 disabled:opacity-50"
          >
            ⚡ 自己画固定流程
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
          <span className="text-muted-foreground">虚线步骤可灵活处理，会按需问你；⚡ 步骤每次按固定步骤自动完成，点开查看：</span>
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
      )}
      <div className="min-h-0 flex-1">
        <SkillFlowRefsContext.Provider value={{ names, open: setOpenInternal }}>
          <SkillVisualization sessionId={sessionId} />
        </SkillFlowRefsContext.Provider>
      </div>
    </div>
  )
}

function PlanPanel({ sessionId }: { sessionId: string }) {
  const messages = useSessionState(sessionId, (state) => state.messages)
  const liveStatus = useSessionState(sessionId, (state) => state.status)
  const sessionDetail = useSessionDetail(sessionId)
  const sessionStatus = liveStatus ?? sessionDetail?.status
  const modeOverride = useSessionStore((state) => state.modeOverrides[sessionId])
  const serverMode = useSessionState(sessionId, (state) => state.mode)
  const mode = modeOverride ?? serverMode ?? "planning"
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames: SkillCatalogItem[] = []
  const onAnswer = useCallback(
    (message: string, toolCallId: string, answerData: AskUserAnswerData, signal?: AbortSignal) =>
      sendSessionMessage(sessionId, message, mode, { tool_call_id: toolCallId, ...answerData }, { signal }),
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
