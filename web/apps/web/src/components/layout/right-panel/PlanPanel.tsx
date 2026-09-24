import { sendSessionMessage, useSessionDetail, useSessionState, useSessionStore, useSkills } from "@/agent"
import type { AskUserAnswerData } from "@/agent/components/chat/AskUserQuestionBlock"
import { extractLatestPlanMessages, PlanVisualization } from "@/agent/components/plan"
import { FileText } from "lucide-react"
import { useCallback, useMemo } from "react"
import { EmptyState } from "./panel-states"

export function PlanPanel({ sessionId }: { sessionId: string }) {
  const messages = useSessionState(sessionId, (state) => state.messages)
  // 运行状态以会话实例为准，实例还没收到状态时退回详情缓存里的值。
  const liveStatus = useSessionState(sessionId, (state) => state.status)
  const detailStatus = useSessionDetail(sessionId)?.status
  const sessionStatus = liveStatus ?? detailStatus
  // 规划面板在没有任何模式信息时按「规划」展示，所以不用 useSessionMode（它默认 executing）。
  const modeOverride = useSessionStore((state) => state.modeOverrides[sessionId])
  const serverMode = useSessionState(sessionId, (state) => state.mode)
  const mode = modeOverride ?? serverMode ?? "planning"
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const { data: allSkills } = useSkills()

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames = useMemo(
    () => allSkills.map((skill) => ({ skillId: skill.skill_id, displayName: skill.display_name })),
    [allSkills],
  )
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
