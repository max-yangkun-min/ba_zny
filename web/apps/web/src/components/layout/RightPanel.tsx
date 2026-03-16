import {
  type ActiveRightTab,
  getSocket,
  useChatStore,
  useSessionStore,
  useSkills,
  useUiStore,
} from "@agent/core"
import { extractLatestPlanMessages, PlanVisualization } from "@agent/core/plan"
import { useCallback, useMemo } from "react"
import { PreviewPanel } from "../preview/PreviewPanel"
import { BackgroundTaskPanel } from "../runtime/BackgroundTaskPanel"
import { SkillBrowser } from "../skill/SkillBrowser"

const TABS: [ActiveRightTab, string][] = [
  ["background", "后台任务"],
  ["skills", "技能"],
  ["plan", "规划"],
  ["preview", "预览"],
]

function TabBar({ tab, setTab }: { tab: ActiveRightTab; setTab: (tab: ActiveRightTab) => void }) {
  return (
    <div className="grid grid-cols-4 border-b border-[hsl(var(--border))]">
      {TABS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => setTab(id)}
          className={`px-2 py-2 text-xs font-medium transition-colors ${
            tab === id
              ? "border-b-2 border-[hsl(var(--primary))] text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

export function RightPanel() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const tab = useUiStore((s) => s.activeRightTab)
  const setTab = useUiStore((s) => s.setActiveRightTab)
  const artifacts = useUiStore((s) => s.artifacts)
  const activeIndex = useUiStore((s) => s.activeArtifactIndex)
  const target = artifacts[activeIndex] ?? null

  const needsSession = tab !== "skills" && tab !== "preview" && !activeSessionId

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <TabBar tab={tab} setTab={setTab} />
      <div className="min-h-0 flex-1">
        {needsSession ? (
          <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
            <p>选择一个会话以查看详情</p>
          </div>
        ) : (
          <>
            {tab === "background" && activeSessionId && (
              <BackgroundTaskPanel sessionId={activeSessionId} />
            )}
            {tab === "skills" && <SkillBrowser />}
            {tab === "plan" && activeSessionId && <PlanTab sessionId={activeSessionId} />}
            {tab === "preview" &&
              (target ? (
                <PreviewPanel artifacts={artifacts} activeIndex={activeIndex} />
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
                  <p>暂无预览</p>
                </div>
              ))}
          </>
        )}
      </div>
    </div>
  )
}

function PlanTab({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((state) => state.messages[sessionId] ?? [])
  const sessionStatus = useSessionStore(
    (state) => state.sessions.find((session) => session.id === sessionId)?.status,
  )
  const mode = useSessionStore((state) => state.modes[sessionId] ?? "planning")
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const allSkills = useSkills()

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames = useMemo(() => allSkills.map((skill) => skill.name), [allSkills])

  const onAnswer = useCallback(
    (message: string) => {
      getSocket().send(sessionId, message, mode)
    },
    [mode, sessionId],
  )

  if (planMessages.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
        <p>当前会话暂无规划内容</p>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto p-4">
      <PlanVisualization
        messages={planMessages}
        autoPlay={
          sessionStatus === "created" ||
          sessionStatus === "running" ||
          sessionStatus === "waiting_for_input"
        }
        allSkillNames={allSkillNames}
        onAnswer={onAnswer}
        sessionStatus={sessionStatus}
        isStreaming={isStreaming}
      />
    </div>
  )
}
