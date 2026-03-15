import { BookOpen, BrainCircuit, ChevronDown, FastForward, GitBranch, Search } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Streamdown } from "streamdown"
import { getTextContent } from "../../lib/chat"
import { cn } from "../../lib/utils"
import type { ChatMessage } from "../../schemas/message"
import { AskUserQuestionBlock } from "../chat/AskUserQuestionBlock"
import { usePhaseTimeline } from "./hooks/use-phase-timeline"
import { parsePlanMessages } from "./parse-plan-messages"
import { PlanTree } from "./phases/PlanTree"
import { SkillAnalysis } from "./phases/SkillAnalysis"
import { SkillDiscovery } from "./phases/SkillDiscovery"
import type { Phase, PlanData } from "./types"

interface Props {
  messages: ChatMessage[]
  autoPlay?: boolean
  /** All skill names from the registry, used as word cloud background in Phase 1 */
  allSkillNames?: string[]
  onAnswer?: (answer: string) => void
  sessionStatus?: string
  isStreaming?: boolean
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
}

const PHASE_LABELS: { key: Phase; label: string; icon: typeof Search }[] = [
  { key: "discovering", label: "技能发现", icon: Search },
  { key: "analyzing", label: "技能分析", icon: BookOpen },
  { key: "generating", label: "计划生成", icon: GitBranch },
]

function phaseIndex(phase: Phase): number {
  if (phase === "idle") return -1
  if (phase === "discovering") return 0
  if (phase === "analyzing") return 1
  if (phase === "generating" || phase === "complete") return 2
  return -1
}

export function PlanVisualization({
  messages,
  autoPlay = true,
  allSkillNames = [],
  onAnswer,
  sessionStatus,
  isStreaming = false,
  onConfirmPlan,
}: Props) {
  // Extract assistant text content for the scrollable log
  const assistantTexts = useMemo(() => {
    return messages
      .filter((m) => m.role === "assistant")
      .map((m) => getTextContent(m.content ?? ""))
      .filter((t) => t.trim())
  }, [messages])

  const rawData = useMemo(() => parsePlanMessages(messages), [messages])
  // Stabilize data identity to avoid resetting animation on every streaming message update
  const dataJsonRef = useRef("")
  const stableDataRef = useRef(rawData)
  const dataJson = JSON.stringify(rawData)
  if (dataJson !== dataJsonRef.current) {
    dataJsonRef.current = dataJson
    stableDataRef.current = rawData
  }
  const data = stableDataRef.current
  const timeline = usePhaseTimeline(data, autoPlay)

  const currentIdx = phaseIndex(timeline.phase)
  const isComplete = timeline.phase === "complete"
  const isWaitingForInput = sessionStatus === "waiting_for_input"
  const hasError = sessionStatus === "failed"
  const isInterrupted = sessionStatus === "interrupted"
  const activeStatusIdx = currentIdx >= 0 ? currentIdx : 0
  const latestAskQuestion = data.askQuestions[data.askQuestions.length - 1]
  const hasPhaseData =
    data.searchResults.length > 0 || data.selectedSkills.length > 0 || data.variants.length > 0

  // Determine which interactive surface to show based on the last pause tool
  const showAskQuestion =
    latestAskQuestion && isWaitingForInput && data.lastPauseTool === "AskUserQuestion" && onAnswer
  const showConfirmPlan =
    isWaitingForInput && !isStreaming && data.lastPauseTool === "ExitPlanMode" && onConfirmPlan

  // Which phase tab the user is viewing (null = follow the animation)
  const [viewOverride, setViewOverride] = useState<number | null>(null)

  // Only auto-follow when user hasn't manually selected a different tab.
  // Clear override when user was viewing the "current" tab and animation advances.
  const prevCurrentIdx = useRef(currentIdx)
  useEffect(() => {
    if (prevCurrentIdx.current !== currentIdx) {
      // Animation advanced — only reset if user was viewing the previous "current" phase
      if (viewOverride === prevCurrentIdx.current) {
        setViewOverride(null)
      }
      prevCurrentIdx.current = currentIdx
    }
  }, [currentIdx, viewOverride])

  const viewIdx = viewOverride ?? currentIdx
  // When viewing a completed phase (review mode), show full data
  const isReviewingPast = viewOverride !== null && viewOverride < currentIdx

  // Filter out cancelled reads; show done, pending, and error
  const visibleReads = data.readFiles.filter((r) => r.status !== "cancelled")

  return (
    <div className="flex flex-col gap-4 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.4)] p-5">
      {hasPhaseData && (
        <>
          {/* Phase indicator bar */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1">
              {PHASE_LABELS.map((p, i) => {
                const Icon = p.icon
                const isViewing = viewIdx === i
                const isDone = currentIdx > i
                const isStatusPhase = i === activeStatusIdx && (hasError || isInterrupted)
                const tabHasData =
                  (i === 0 && data.searchResults.length > 0) ||
                  (i === 1 && data.selectedSkills.length > 0) ||
                  (i === 2 && (data.variants.length > 0 || data.hasPlanContent))
                const isReachable = i <= currentIdx || tabHasData
                return (
                  <div key={p.key} className="flex items-center">
                    {i > 0 && (
                      <div
                        className={cn(
                          "mx-1.5 h-px w-6 transition-colors duration-300",
                          isDone && !isStatusPhase
                            ? "bg-[hsl(var(--primary))]"
                            : "bg-[hsl(var(--border))]",
                        )}
                      />
                    )}
                    <button
                      type="button"
                      disabled={!isReachable}
                      onClick={() => isReachable && setViewOverride(i === currentIdx ? null : i)}
                      className={cn(
                        "flex items-center gap-2 rounded-full px-3.5 py-2 text-sm font-medium transition-all duration-300",
                        isViewing && "bg-[hsl(var(--primary)/0.15)] text-[hsl(var(--primary))]",
                        !isViewing &&
                          isDone &&
                          "text-[hsl(var(--primary)/0.6)] hover:bg-[hsl(var(--primary)/0.08)]",
                        !isReachable && "cursor-default text-[hsl(var(--muted-foreground))]",
                        isReachable &&
                          !isViewing &&
                          !isDone &&
                          tabHasData &&
                          "text-[hsl(var(--primary)/0.5)] hover:bg-[hsl(var(--primary)/0.08)]",
                        isReachable &&
                          !isViewing &&
                          !isDone &&
                          !tabHasData &&
                          "text-[hsl(var(--muted-foreground))]",
                      )}
                    >
                      <Icon size={12} />
                      {p.label}
                      {currentIdx === i && !isComplete && viewOverride === null && (
                        <span
                          className={cn(
                            "h-1.5 w-1.5 animate-pulse rounded-full",
                            hasError
                              ? "bg-[hsl(var(--destructive))]"
                              : isInterrupted
                                ? "bg-orange-400"
                                : "bg-[hsl(var(--primary))]",
                          )}
                        />
                      )}
                      {isStatusPhase && currentIdx !== i && (
                        <span
                          className={cn(
                            "h-1.5 w-1.5 rounded-full",
                            hasError ? "bg-[hsl(var(--destructive))]" : "bg-orange-400",
                          )}
                        />
                      )}
                    </button>
                  </div>
                )
              })}
            </div>

            {/* Controls */}
            <div className="flex items-center gap-1">
              {hasError && (
                <span className="rounded-full bg-[hsl(var(--destructive)/0.12)] px-2.5 py-1 text-xs font-medium text-[hsl(var(--destructive))]">
                  出错
                </span>
              )}
              {isInterrupted && (
                <span className="rounded-full bg-orange-500/10 px-2.5 py-1 text-xs font-medium text-orange-300">
                  已中断
                </span>
              )}
              {!isComplete && timeline.phase !== "idle" && (
                <button
                  type="button"
                  onClick={timeline.jumpToComplete}
                  className="rounded-lg p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  title="跳过动画"
                >
                  <FastForward size={14} />
                </button>
              )}
            </div>
          </div>

          {/* Phase content */}
          <div className="relative min-h-[360px]">
            {/* Phase 1: Skill Discovery */}
            <div className={cn("absolute inset-0 overflow-y-auto", viewIdx !== 0 && "hidden")}>
              <SkillDiscovery
                intent={data.intent}
                searchResults={data.searchResults}
                selectedSkills={data.selectedSkills}
                allSkillNames={allSkillNames}
                discoverStep={isReviewingPast || isComplete ? "select" : timeline.discoverStep}
                visibleSearchResults={
                  isReviewingPast || isComplete
                    ? data.searchResults.length
                    : timeline.visibleSearchResults
                }
                visibleSelections={
                  isReviewingPast || isComplete
                    ? data.selectedSkills.length
                    : timeline.visibleSelections
                }
                active={viewIdx === 0}
              />
            </div>

            {/* Phase 2: Skill Analysis */}
            <div className={cn("absolute inset-0 overflow-y-auto", viewIdx !== 1 && "hidden")}>
              <SkillAnalysis
                skills={data.selectedSkills}
                expandedCount={
                  isReviewingPast || isComplete
                    ? data.selectedSkills.length
                    : timeline.expandedSkills
                }
                active={viewIdx === 1}
              />
            </div>

            {/* Phase 3: Plan Tree */}
            <div className={cn(viewIdx !== 2 && "hidden")}>
              <PlanTree
                variants={data.variants}
                visibleDepth={
                  isReviewingPast || isComplete ? Number.POSITIVE_INFINITY : timeline.visibleDepth
                }
                active={viewIdx === 2}
              />
            </div>

            {showAskQuestion && (
              <div className="absolute inset-0 z-20 flex items-start justify-center overflow-y-auto overscroll-y-contain rounded-2xl bg-[hsl(var(--background)/0.55)] p-6 backdrop-blur-sm">
                <AskUserQuestionBlock
                  data={latestAskQuestion.data}
                  answered={false}
                  onAnswer={onAnswer}
                />
              </div>
            )}
          </div>
        </>
      )}

      {/* AskUserQuestion standalone card (when no phase data) */}
      {!hasPhaseData && showAskQuestion && (
        <AskUserQuestionBlock data={latestAskQuestion.data} answered={false} onAnswer={onAnswer} />
      )}

      {showConfirmPlan &&
        createPortal(
          <ConfirmPlanPanel waiting={true} onConfirmPlan={onConfirmPlan} />,
          document.body,
        )}

      {/* Assistant planning log */}
      {(assistantTexts.length > 0 || visibleReads.length > 0) && (
        <PlanningLog texts={assistantTexts} readFiles={visibleReads} />
      )}
    </div>
  )
}

function PlanningLog({
  texts,
  readFiles,
}: {
  texts: string[]
  readFiles: PlanData["readFiles"]
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const prevLenRef = useRef(0)
  const [expanded, setExpanded] = useState(true)
  // Per-message collapse state (default: last message open, rest closed)
  const [collapsedMap, setCollapsedMap] = useState<Record<number, boolean>>({})
  const totalItems = texts.length + readFiles.length

  const isCollapsed = (i: number) => collapsedMap[i] ?? i < texts.length - 1
  const toggleMsg = (i: number) => setCollapsedMap((m) => ({ ...m, [i]: !isCollapsed(i) }))

  // Auto-scroll to bottom when new text arrives
  useEffect(() => {
    if (totalItems > prevLenRef.current) {
      // Collapse the previously-last message, open the new one
      if (texts.length > 0) {
        setCollapsedMap((m) => ({ ...m, [texts.length - 2]: true, [texts.length - 1]: false }))
      }
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight
      }
    }
    prevLenRef.current = totalItems
  }, [texts, totalItems])

  return (
    <div className="flex flex-col gap-1.5 border-t border-[hsl(var(--border))] pt-3">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
      >
        <BrainCircuit size={12} />
        <span>思考过程</span>
        <span className="text-[10px] opacity-60">({totalItems})</span>
        <ChevronDown size={10} className={cn("transition-transform", !expanded && "-rotate-90")} />
      </button>
      {expanded && (
        <div
          ref={scrollRef}
          className="max-h-[200px] overflow-y-auto rounded-lg bg-[hsl(var(--background)/0.5)] px-3 py-2"
        >
          {readFiles.map((file, i) => {
            const fileName = file.path.split("/").pop() ?? file.path
            return (
              <div
                key={`plan-read-${file.path}-${i}`}
                className={cn(
                  "text-[11px] text-[hsl(var(--muted-foreground))]",
                  i > 0 && "mt-1",
                  texts.length > 0 &&
                    i === readFiles.length - 1 &&
                    "mb-2 border-b border-[hsl(var(--border))] pb-2",
                )}
              >
                {file.status === "pending"
                  ? "正在读取"
                  : file.status === "error"
                    ? "读取失败"
                    : "读取了"}{" "}
                {fileName}
              </div>
            )
          })}
          {texts.map((text, i) => (
            <div
              key={`plan-log-${i}`}
              className={cn(i > 0 && "border-t border-[hsl(var(--border))] mt-2 pt-2")}
            >
              <button
                type="button"
                onClick={() => toggleMsg(i)}
                className="flex w-full items-center gap-1 text-left text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
              >
                <ChevronDown
                  size={10}
                  className={cn("shrink-0 transition-transform", isCollapsed(i) && "-rotate-90")}
                />
                <span className="truncate">
                  {text.split("\n")[0].slice(0, 60) || `第 ${i + 1} 轮`}
                </span>
              </button>
              {!isCollapsed(i) && (
                <div className="mt-1 pl-3.5 text-xs text-[hsl(var(--muted-foreground))]">
                  <Streamdown className="prose prose-xs prose-invert max-w-none [&_*]:text-[hsl(var(--muted-foreground))]">
                    {text}
                  </Streamdown>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ConfirmPlanPanel({
  waiting,
  onConfirmPlan,
}: {
  waiting: boolean
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
}) {
  const [text, setText] = useState("")
  const trimmed = text.trim()

  // Reset text when panel becomes active again (e.g., after a revise round)
  const prevWaiting = useRef(waiting)
  useEffect(() => {
    if (waiting && !prevWaiting.current) {
      setText("")
    }
    prevWaiting.current = waiting
  }, [waiting])

  const submitRevise = () => {
    if (!waiting || !trimmed) return
    onConfirmPlan?.("revise", trimmed)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-md">
      <div className="w-full max-w-md rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 shadow-2xl">
        <div className="mb-4">
          <div className="text-base font-medium text-[hsl(var(--foreground))]">计划已生成</div>
        </div>
        <div className="space-y-3">
          <button
            type="button"
            disabled={!waiting}
            onClick={() => waiting && onConfirmPlan?.("execute")}
            className={cn(
              "w-full rounded-lg border px-3 py-2.5 text-left text-sm font-medium transition-all",
              waiting
                ? "border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.08)] text-[hsl(var(--foreground))] hover:border-[hsl(var(--primary)/0.7)] hover:bg-[hsl(var(--primary)/0.12)]"
                : "cursor-default border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] opacity-60",
            )}
          >
            开始执行
          </button>
          <div
            className={cn(
              "rounded-lg border px-3 py-2.5",
              waiting ? "border-[hsl(var(--border))]" : "border-[hsl(var(--border))] opacity-60",
            )}
          >
            <div className="mb-2 text-xs text-[hsl(var(--muted-foreground))]">
              有不同意见？请输入修改建议
            </div>
            <textarea
              value={text}
              disabled={!waiting}
              onChange={(event) => setText(event.target.value)}
              placeholder="输入修改建议..."
              className="min-h-20 w-full resize-y bg-transparent text-sm text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground)/0.6)]"
            />
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                disabled={!waiting || !trimmed}
                onClick={submitRevise}
                className="rounded-lg bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-semibold text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-25"
              >
                提交修改意见
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
