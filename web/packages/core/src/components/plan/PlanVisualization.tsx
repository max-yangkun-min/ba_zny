import { BookOpen, BrainCircuit, ChevronDown, FastForward, GitBranch, Search } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Streamdown } from "streamdown"
import { getTextContent } from "../../lib/chat"
import { cn } from "../../lib/utils"
import type { ChatMessage } from "../../schemas/message"
import { usePhaseTimeline } from "./hooks/use-phase-timeline"
import { parsePlanMessages } from "./parse-plan-messages"
import { PlanTree } from "./phases/PlanTree"
import { SkillAnalysis } from "./phases/SkillAnalysis"
import { SkillDiscovery } from "./phases/SkillDiscovery"
import type { Phase } from "./types"

interface Props {
  messages: ChatMessage[]
  autoPlay?: boolean
  /** All skill names from the registry, used as word cloud background in Phase 1 */
  allSkillNames?: string[]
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

export function PlanVisualization({ messages, autoPlay = true, allSkillNames = [] }: Props) {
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

  return (
    <div className="flex flex-col gap-4 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.4)] p-5">
      {/* Phase indicator bar */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1">
          {PHASE_LABELS.map((p, i) => {
            const Icon = p.icon
            const isViewing = viewIdx === i
            const isDone = currentIdx > i
            // Tab is reachable if animation has reached it, OR its data already exists
            const hasPhaseData =
              (i === 0 && data.searchResults.length > 0) ||
              (i === 1 && data.selectedSkills.length > 0) ||
              (i === 2 && data.variants.length > 0)
            const isReachable = i <= currentIdx || hasPhaseData
            return (
              <div key={p.key} className="flex items-center">
                {i > 0 && (
                  <div
                    className={cn(
                      "mx-1.5 h-px w-6 transition-colors duration-300",
                      isDone ? "bg-[hsl(var(--primary))]" : "bg-[hsl(var(--border))]",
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
                    isReachable && !isViewing && !isDone && "text-[hsl(var(--muted-foreground))]",
                  )}
                >
                  <Icon size={12} />
                  {p.label}
                  {currentIdx === i && !isComplete && viewOverride === null && (
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[hsl(var(--primary))]" />
                  )}
                </button>
              </div>
            )
          })}
        </div>

        {/* Controls */}
        <div className="flex items-center gap-1">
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
              isReviewingPast || isComplete ? data.selectedSkills.length : timeline.expandedSkills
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
      </div>

      {/* Assistant planning log */}
      {assistantTexts.length > 0 && <PlanningLog texts={assistantTexts} />}
    </div>
  )
}

function PlanningLog({ texts }: { texts: string[] }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const prevLenRef = useRef(0)
  const [expanded, setExpanded] = useState(true)
  // Per-message collapse state (default: last message open, rest closed)
  const [collapsedMap, setCollapsedMap] = useState<Record<number, boolean>>({})

  const isCollapsed = (i: number) => collapsedMap[i] ?? i < texts.length - 1
  const toggleMsg = (i: number) => setCollapsedMap((m) => ({ ...m, [i]: !isCollapsed(i) }))

  // Auto-scroll to bottom when new text arrives
  useEffect(() => {
    if (texts.length > prevLenRef.current) {
      // Collapse the previously-last message, open the new one
      setCollapsedMap((m) => ({ ...m, [texts.length - 2]: true, [texts.length - 1]: false }))
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight
      }
    }
    prevLenRef.current = texts.length
  }, [texts])

  return (
    <div className="flex flex-col gap-1.5 border-t border-[hsl(var(--border))] pt-3">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
      >
        <BrainCircuit size={12} />
        <span>思考过程</span>
        <span className="text-[10px] opacity-60">({texts.length})</span>
        <ChevronDown size={10} className={cn("transition-transform", !expanded && "-rotate-90")} />
      </button>
      {expanded && (
        <div
          ref={scrollRef}
          className="max-h-[200px] overflow-y-auto rounded-lg bg-[hsl(var(--background)/0.5)] px-3 py-2"
        >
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
