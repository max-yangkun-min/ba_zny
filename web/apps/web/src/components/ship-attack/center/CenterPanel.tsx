import { type ChatMessage, getSocket, useChatStore, useSessionStore, useSkills } from "@/agent"
import type { AskUserAnswerData } from "@/agent/components/chat/AskUserQuestionBlock"
import { PlanVisualization, extractLatestPlanMessages } from "@/agent/components/plan"
import { BrainCircuit, Layers, MessageSquare } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef } from "react"
import { StageStepBar } from "../stage-bar/StageStepBar"
import { useShipAttackStore } from "../store"
import { StageCard } from "./StageCard"

const EMPTY_MESSAGES: ChatMessage[] = []

export function CenterPanel() {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const mode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? "planning") : "planning"))

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))]">
        <div className="flex items-center gap-2 bg-background px-4 py-3">
          <h3 className="font-semibold text-sm">成果详情</h3>
        </div>
      </div>
      {/* Stage+step 进度条：仅在执行模式且 skill 声明了 stages 时显示
          （组件内部已对 stages 做 null-check，未声明时 return null） */}
      {sessionId && mode === "executing" && (
        <div className="flex-shrink-0">
          <StageStepBar />
        </div>
      )}
      <div className="min-h-0 flex-1">
        {!sessionId ? (
          <CenteredEmptyState
            icon={MessageSquare}
            title="选择或创建一个会话"
            description="新会话创建后，这里会显示规划可视化或执行阶段摘要。"
          />
        ) : mode === "planning" ? (
          <PlanningView sessionId={sessionId} />
        ) : (
          <StageSummaryView sessionId={sessionId} />
        )}
      </div>
    </div>
  )
}

function PlanningView({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const sessionStatus = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId)?.status)
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "planning")
  const { data: allSkills } = useSkills()

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames = useMemo(
    () => allSkills.map((skill) => ({ skillId: skill.skill_id, displayName: skill.display_name })),
    [allSkills],
  )

  const onAnswer = useCallback(
    (message: string, toolCallId: string, answerData: AskUserAnswerData) => {
      getSocket().send(sessionId, message, mode, { tool_call_id: toolCallId, ...answerData })
    },
    [mode, sessionId],
  )

  if (planMessages.length === 0) {
    return (
      <CenteredEmptyState
        icon={BrainCircuit}
        title="规划阶段"
        description="发送消息后会在这里生成规划动画，并持续展示最新的计划结果。"
      />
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
      <CenteredEmptyState
        icon={Layers}
        title="等待执行阶段产出"
        description="进入执行后，阶段总结卡片会按流程逐步出现在这里。"
      />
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
            className={`pl-1 transition-colors ${
              selectedStepIndex === idx
                ? "border-l-[3px] border-[hsl(var(--primary))]"
                : "border-l-[3px] border-transparent"
            }`}
          >
            <StageCard step={step} stepIndex={idx} sessionId={sessionId} />
          </div>
        ))}
      </div>
    </div>
  )
}

function CenteredEmptyState({
  icon: Icon,
  title,
  description,
}: {
  icon: typeof MessageSquare
  title: string
  description: string
}) {
  return (
    <div className="flex h-full items-center justify-center px-6">
      <div className="max-w-sm rounded-3xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-8 py-10 text-center">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
          <Icon size={24} />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}
