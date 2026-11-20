import { CheckCircle2, ChevronRight, PencilLine, Play, Sparkles } from "lucide-react"
import { useMemo, useState } from "react"
import { cn } from "../../lib/utils"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import { useChatEnvironment } from "../runtime/environment"
import { planStatusLabels } from "./presentation"
import type { PlanNode } from "./types"
import { parsePlanMessages } from "./parse-plan-messages"

interface Props {
  messages: ChatMessage[]
  sessionStatus?: string
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
  isHistorical?: boolean
  sessionId?: string
}

type SummaryState =
  | { kind: "complete"; label: string }
  | { kind: "failed"; label: string }
  | { kind: "interrupted"; label: string }
  | { kind: "progress"; label: string; dots: string }

export function PlanSummaryCard({
  messages,
  sessionStatus,
  onConfirmPlan,
  isHistorical = false,
  sessionId,
}: Props) {
  const data = useMemo(() => parsePlanMessages(messages), [messages])
  const openPlanPanelAction = useChatEnvironment().openPlanPanel
  const summaryState = useMemo(() => getSummaryState(data, sessionStatus), [data, sessionStatus])
  const stepCount = useMemo(() => countPlanSteps(data.plan), [data.plan])
  const isWaitingForInput = sessionStatus === "waiting_for_input"
  const canConfirm =
    Boolean(onConfirmPlan) &&
    isWaitingForInput &&
    data.lastPauseTool === "ExitPlanMode"

  const openPlanPanel = openPlanPanelAction && sessionId ? () => openPlanPanelAction(sessionId) : undefined

  return (
    <div className="flex w-full flex-col gap-4 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.55)] p-4">
      <button
        type="button"
        onClick={isHistorical ? undefined : openPlanPanel}
        disabled={isHistorical || !openPlanPanel}
        className="flex w-full flex-col gap-4 text-left transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-2">
            <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
              <Sparkles size={12} />
              <span>规划摘要</span>
            </div>
            <div className="truncate text-base font-medium text-[hsl(var(--foreground))]">
              {data.intent || data.plan?.root.label || "当前规划"}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {summaryState.kind === "progress" ? (
                <>
                  <span className="rounded-full bg-[hsl(var(--accent))] px-2.5 py-1 text-[hsl(var(--foreground))]">
                    {summaryState.label}
                  </span>
                  <span className="font-mono tracking-[0.25em] text-[hsl(var(--muted-foreground))]">
                    {summaryState.dots}
                  </span>
                </>
              ) : (
                <span
                  className={cn(
                    "rounded-full px-2.5 py-1",
                    summaryState.kind === "complete" &&
                      "bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))]",
                    summaryState.kind === "failed" &&
                      "bg-[hsl(var(--destructive)/0.12)] text-[hsl(var(--destructive))]",
                    summaryState.kind === "interrupted" &&
                      "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
                  )}
                >
                  {summaryState.label}
                </span>
              )}
            </div>
          </div>
          {!isHistorical && <ChevronRight
            size={16}
            className="mt-1 shrink-0 text-[hsl(var(--muted-foreground))]"
            aria-hidden="true"
          />}
        </div>

        {summaryState.kind === "complete" && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
            <span className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1">
              {data.selectedSkills.length} 个技能
            </span>
            <span className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1">
              {stepCount} 个步骤
            </span>
            {!isHistorical && <span className="inline-flex items-center gap-1 text-[hsl(var(--muted-foreground))]">
              <CheckCircle2 size={12} />
              右侧查看详情
            </span>}
          </div>
        )}
      </button>

      {data.plan ? (
        <details className="text-sm">
          <summary className="cursor-pointer">查看计划步骤</summary>
          <LegacyPlanSteps nodes={data.plan.root.id === "plan-root" ? data.plan.root.children : [data.plan.root]} />
          {data.plan.notes.map((note) => <p key={note}>{note}</p>)}
        </details>
      ) : !data.hasPlanContent ? (
        <p className="text-xs text-[hsl(var(--muted-foreground))]">旧版工作区计划无历史快照</p>
      ) : null}
      {canConfirm && <PlanConfirmationPanel onConfirmPlan={onConfirmPlan} />}
    </div>
  )
}

function LegacyPlanSteps({ nodes }: { nodes: PlanNode[] }) {
  return (
    <ul className="list-disc space-y-1 pl-5 pt-1">
      {nodes.map((node) => (
        <li key={node.id}>
          {node.label} <span className="text-xs text-[hsl(var(--muted-foreground))]">{planStatusLabels[node.status]}</span>
          {node.children.length > 0 && <LegacyPlanSteps nodes={node.children} />}
        </li>
      ))}
    </ul>
  )
}

function PlanConfirmationPanel({
  onConfirmPlan,
}: {
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
}) {
  const [isEditing, setIsEditing] = useState(false)
  const [revisionText, setRevisionText] = useState("")

  const submitRevision = () => {
    const trimmed = revisionText.trim()
    if (!trimmed) return
    onConfirmPlan?.("revise", trimmed)
    setRevisionText("")
    setIsEditing(false)
  }

  return (
    <div className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background)/0.45)] p-3">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => onConfirmPlan?.("execute")}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[hsl(var(--primary))] px-3 py-2 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
        >
          <Play size={14} />
          开始执行
        </button>
        <button
          type="button"
          onClick={() => setIsEditing((value) => !value)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <PencilLine size={14} />
          修改
        </button>
      </div>

      {isEditing && (
        <div className="space-y-2">
          <textarea
            value={revisionText}
            onChange={(event) => setRevisionText(event.target.value)}
            placeholder="输入修改建议..."
            className="min-h-24 w-full resize-y rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={!revisionText.trim()}
              onClick={submitRevision}
              className="rounded-lg bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-30"
            >
              提交修改意见
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function getSummaryState(
  data: ReturnType<typeof parsePlanMessages>,
  sessionStatus?: string,
): SummaryState {
  if (sessionStatus === "failed") {
    return { kind: "failed", label: "出错" }
  }
  if (sessionStatus === "interrupted") {
    return { kind: "interrupted", label: "已中断" }
  }
  if (data.parseError) {
    return { kind: "failed", label: "解析失败" }
  }
  if (data.hasPlanContent || data.plan != null) {
    return { kind: "complete", label: "已生成" }
  }
  if (data.selectedSkills.length > 0) {
    return { kind: "progress", label: "技能分析中", dots: "●●○" }
  }
  if (data.searchResults.length > 0) {
    return { kind: "progress", label: "技能发现中", dots: "●○○" }
  }
  return { kind: "progress", label: "规划准备中", dots: "○○○" }
}

function countPlanSteps(plan: ReturnType<typeof parsePlanMessages>["plan"]): number {
  if (!plan) return 0

  const countNode = (node: (typeof plan.root)["children"][number] | typeof plan.root): number => {
    const children = Array.isArray(node.children) ? node.children : []
    return 1 + children.reduce((total, child) => total + countNode(child), 0)
  }

  if (plan.root.id === "plan-root") {
    const children = Array.isArray(plan.root.children) ? plan.root.children : []
    return children.reduce((total, child) => total + countNode(child), 0)
  }

  return countNode(plan.root)
}
