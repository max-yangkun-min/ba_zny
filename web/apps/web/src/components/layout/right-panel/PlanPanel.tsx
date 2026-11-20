import { useSessionState } from "@/agent"
import {
  CurrentPlanPanel,
  extractLatestPlanMessages,
  isPlanUpdateTool,
  PlanSummaryCard,
  SessionPlan,
} from "@blade-hq/agent-react/internal"
import { FileText } from "lucide-react"
import { useMemo } from "react"
import { EmptyState } from "./panel-states"

export function PlanPanel({ sessionId }: { sessionId: string }) {
  const plan = useSessionState(sessionId, (state) => state.activePlan)
  const messages = useSessionState(sessionId, (state) => state.messages)
  const legacy = useMemo(() => plan ? [] : messages.filter((message) =>
    message.kind === "plan_status" || message.tool_calls?.some((call) => call.name.endsWith("ExitPlanMode")),
  ), [plan, messages])
  const legacyPhase = legacy.length ? extractLatestPlanMessages(messages) : []
  const hasLegacyProgress = !plan && messages.some((message) => message.tool_calls?.some(isPlanUpdateTool))

  return (
    <div className="h-full min-h-0 overflow-y-auto p-3">
      {plan ? <SessionPlan sessionId={sessionId} sidebar /> : legacy.length > 0 ? (
        <PlanSummaryCard messages={legacyPhase.length ? legacyPhase : legacy} isHistorical />
      ) : hasLegacyProgress ? (
        <CurrentPlanPanel sessionId={sessionId} />
      ) : (
        <EmptyState icon={FileText} title="暂无计划" description="计划和执行进度会显示在这里。" />
      )}
    </div>
  )
}
