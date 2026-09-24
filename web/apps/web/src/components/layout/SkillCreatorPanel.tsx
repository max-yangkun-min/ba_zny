import {
  type ActiveRightTab,
  apiFetch,
  getSocket,
  type ResourceBase,
  useCheckSkillFile,
  useChatStore,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { extractLatestPlanMessages, PlanVisualization, type SkillCatalogItem } from "@/agent/components/plan"
import type { AskUserAnswerData } from "@/agent/components/chat/AskUserQuestionBlock"
import { useQuery } from "@tanstack/react-query"
import { FileText, GitBranch, PanelRightOpen, TestTube2 } from "lucide-react"
import { useCallback, useEffect, useMemo } from "react"
import { SkillExistingResources } from "../skill-editor/SkillExistingResources"
import { DetailPanel } from "../skill-editor/DetailPanel"
import { FlowView as SkillVisualization } from "../skill-editor/FlowView"
import { TextEditor } from "../editor/TextEditor"
import { SkillTestPanel } from "./SkillTestPanel"
import { useSkillCreatorStore } from "../../stores/skill-creator-store"
import { queryKeys } from "@/lib/query-keys"

const EMPTY_MESSAGES: never[] = []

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
    <div className="bg-[hsl(var(--muted))/0.7] px-4 py-3">
      <div className="mx-auto flex w-fit items-center gap-1 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))/0.92] p-1 shadow-[var(--swf-shadow-overlay)]">
      {tabs.map(([id, label]) => (
        (() => {
          const Icon = tabIcons[id] ?? FileText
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
              <Icon size={14} className={isActive ? "text-[hsl(var(--foreground))]" : "text-[hsl(var(--muted-foreground))]"} />
              <span>{label}</span>
            </button>
          )
        })()
      ))}
      </div>
    </div>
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
  const { data: skillInfo } = useQuery({
    queryKey: queryKeys.sessions.skillInfo(activeSessionId),
    queryFn: async () => {
      const response = await apiFetch(
        `/api/sessions/${encodeURIComponent(activeSessionId!)}/skill-info`,
      )
      return response as { skill_test_session_id?: string | null } | null
    },
    enabled: !!activeSessionId,
  })
  const skillTestSessionId = skillInfo?.skill_test_session_id ?? null
  const workspaceSessionId =
    activeWorkspaceTab === "test" && skillTestSessionId ? skillTestSessionId : activeSessionId

  // Check if there are planning messages to decide whether to show the "规划" tab
  const messages = useChatStore(
    (state) => (activeSessionId ? state.messages[activeSessionId] : null) ?? EMPTY_MESSAGES,
  )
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
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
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
          <SkillVisualization sessionId={activeSessionId} onSelectResource={handleSelectResource} />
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

function PlanPanel({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const sessionStatus = useSessionStore(
    (state) => state.sessions.find((session) => session.id === sessionId)?.status,
  )
  const mode = useSessionStore((state) => state.modes[sessionId] ?? "planning")
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames: SkillCatalogItem[] = []
  const onAnswer = useCallback(
    (message: string, toolCallId: string, answerData: AskUserAnswerData) => {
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
