import { getSocket, useChatStore, useSessionStore, useSkills, type ChatMessage } from "@agent/core"
import { PlanVisualization, extractLatestPlanMessages } from "@agent/core/plan"
import { BrainCircuit, Layers, MessageSquare } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef } from "react"
import { useShipAttackStore } from "../store"
import { StageCard } from "./StageCard"

const EMPTY_MESSAGES: ChatMessage[] = []

export function CenterPanel() {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const mode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? "planning") : "planning"))

  if (!sessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <MessageSquare size={32} className="mb-2 opacity-40" />
        <span className="text-sm">选择或创建一个会话</span>
      </div>
    )
  }

  if (mode === "planning") {
    return <PlanningView sessionId={sessionId} />
  }

  return <StageSummaryView sessionId={sessionId} />
}

function PlanningView({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const sessionStatus = useSessionStore(
    (s) => s.sessions.find((ss) => ss.id === sessionId)?.status,
  )
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "planning")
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
      <div className="flex h-full flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <BrainCircuit size={32} className="mb-2 opacity-40" />
        <span className="text-sm">规划阶段</span>
        <span className="mt-1 text-xs">发送消息后将显示规划可视化</span>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto p-4">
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

function StageSummaryView({ sessionId }: { sessionId: string }) {
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)
  const cardRefs = useRef(new Map<number, HTMLDivElement>())

  // Auto-scroll to selected step's card
  useEffect(() => {
    if (selectedStepIndex == null) return
    const el = cardRefs.current.get(selectedStepIndex)
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" })
    }
  }, [selectedStepIndex])

  if (steps.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <Layers size={32} className="mb-2 opacity-40" />
        <span className="text-sm">等待执行阶段产出</span>
        <span className="mt-1 text-xs">执行开始后将显示阶段总结卡片</span>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto px-4 pt-6 pb-4">
      <div className="flex flex-col gap-4">
        {steps.map((step, idx) => (
          <div
            key={step.stepNumber}
            ref={(el) => {
              if (el) cardRefs.current.set(idx, el)
              else cardRefs.current.delete(idx)
            }}
            className={`rounded-xl transition-colors ${
              selectedStepIndex === idx
                ? "border-l-2 border-[hsl(var(--primary))] bg-[hsl(var(--accent)/0.3)]"
                : "border-l-2 border-transparent"
            }`}
          >
            <StageCard step={step} sessionId={sessionId} />
          </div>
        ))}
      </div>
    </div>
  )
}
