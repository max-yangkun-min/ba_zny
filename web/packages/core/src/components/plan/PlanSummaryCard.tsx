import { CheckCircle2, ChevronRight, PencilLine, Play, Sparkles } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { cn } from "../../lib/utils"
import type { ChatMessage } from "../../schemas/message"
import { useUiStore } from "../../stores/ui-store"
import { parsePlanMessages } from "./parse-plan-messages"

interface Props {
  messages: ChatMessage[]
  sessionStatus?: string
  isStreaming?: boolean
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
}

type SummaryState =
  | { kind: "complete"; label: string }
  | { kind: "failed"; label: string }
  | { kind: "interrupted"; label: string }
  | { kind: "progress"; label: string; dots: string }

export function PlanSummaryCard({
  messages,
  sessionStatus,
  isStreaming = false,
  onConfirmPlan,
}: Props) {
  const data = useMemo(() => parsePlanMessages(messages), [messages])
  const rightPanelCollapsed = useUiStore((state) => state.rightPanelCollapsed)
  const toggleRightPanel = useUiStore((state) => state.toggleRightPanel)
  const setActiveRightTab = useUiStore((state) => state.setActiveRightTab)
  const [isEditing, setIsEditing] = useState(false)
  const [revisionText, setRevisionText] = useState("")

  const summaryState = useMemo(() => getSummaryState(data, sessionStatus), [data, sessionStatus])
  const stepCount = useMemo(() => countPlanSteps(data.variants), [data.variants])
  const isWaitingForInput = sessionStatus === "waiting_for_input"
  const canConfirm =
    Boolean(onConfirmPlan) &&
    isWaitingForInput &&
    !isStreaming &&
    data.lastPauseTool === "ExitPlanMode"

  useEffect(() => {
    if (!canConfirm) {
      setIsEditing(false)
      setRevisionText("")
    }
  }, [canConfirm])

  const openPlanPanel = () => {
    if (rightPanelCollapsed) {
      toggleRightPanel()
    }
    setActiveRightTab("plan")
  }

  const submitRevision = () => {
    const trimmed = revisionText.trim()
    if (!canConfirm || !trimmed) return
    onConfirmPlan?.("revise", trimmed)
    setRevisionText("")
    setIsEditing(false)
  }

  return (
    <div className="flex w-full flex-col gap-4 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.55)] p-4">
      <button
        type="button"
        onClick={openPlanPanel}
        className="flex w-full flex-col gap-4 text-left transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-2">
            <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
              <Sparkles size={12} />
              <span>规划摘要</span>
            </div>
            <div className="truncate text-base font-medium text-[hsl(var(--foreground))]">
              {data.intent || "当前规划"}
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
                      "bg-emerald-500/12 text-emerald-300 dark:text-emerald-200",
                    summaryState.kind === "failed" &&
                      "bg-[hsl(var(--destructive)/0.12)] text-[hsl(var(--destructive))]",
                    summaryState.kind === "interrupted" && "bg-orange-500/12 text-orange-300",
                  )}
                >
                  {summaryState.label}
                </span>
              )}
            </div>
          </div>
          <ChevronRight
            size={16}
            className="mt-1 shrink-0 text-[hsl(var(--muted-foreground))]"
            aria-hidden="true"
          />
        </div>

        {summaryState.kind === "complete" && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
            <span className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1">
              {data.selectedSkills.length} 个技能
            </span>
            <span className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1">
              {stepCount} 个步骤
            </span>
            <span className="inline-flex items-center gap-1 text-[hsl(var(--muted-foreground))]">
              <CheckCircle2 size={12} />
              右侧查看详情
            </span>
          </div>
        )}
      </button>

      {canConfirm && (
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
  if (data.hasPlanContent || data.variants.length > 0) {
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

function countPlanSteps(variants: ReturnType<typeof parsePlanMessages>["variants"]): number {
  const variant = variants[0]
  if (!variant) return 0

  const countNode = (
    node: (typeof variant.root)["children"][number] | typeof variant.root,
  ): number => {
    return 1 + node.children.reduce((total, child) => total + countNode(child), 0)
  }

  if (variant.root.id === "plan-root") {
    return variant.root.children.reduce((total, child) => total + countNode(child), 0)
  }

  return countNode(variant.root)
}
