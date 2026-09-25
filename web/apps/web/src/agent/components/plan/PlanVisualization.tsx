import { BookOpen, GitBranch, Search } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { cn } from "@/lib/utils"
import type { ChatMessage } from "../../schemas/message"
import { AskUserQuestionBlock, type AskUserAnswerData } from "@blade-hq/agent-react/internal"
import { parsePlanMessages } from "@blade-hq/agent-react/internal"
import { PlanTree } from "./phases/PlanTree"
import { SkillAnalysis } from "./phases/SkillAnalysis"
import { SkillDiscovery } from "./phases/SkillDiscovery"
import type { Phase, PlanData, SkillCatalogItem } from "@blade-hq/agent-react/internal"

interface Props {
  messages: ChatMessage[]
  /** All skill names from the registry, used as word cloud background in Phase 1 */
  allSkillNames?: SkillCatalogItem[]
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  isStreaming?: boolean
}

const PHASE_LABELS: { key: Phase; label: string; icon: typeof Search }[] = [
  { key: "discovering", label: "技能发现", icon: Search },
  { key: "analyzing", label: "技能分析", icon: BookOpen },
  { key: "generating", label: "计划生成", icon: GitBranch },
]

function getLatestPhaseIndex(data: PlanData): number {
  if (data.plan != null || data.hasPlanContent) return 2
  if (data.selectedSkills.length > 0) return 1
  if (data.searchResults.length > 0) return 0
  return -1
}

export function PlanVisualization({
  messages: rawMessages,
  allSkillNames: rawAllSkillNames = [],
  onAnswer,
  sessionStatus,
  isStreaming = false,
}: Props) {
  const messages = Array.isArray(rawMessages) ? rawMessages : []
  const allSkillNames = Array.isArray(rawAllSkillNames) ? rawAllSkillNames : []
  const data = useMemo(() => parsePlanMessages(messages), [messages])
  const latestIdx = getLatestPhaseIndex(data)
  const isWaitingForInput = sessionStatus === "waiting_for_input"
  const hasError = sessionStatus === "failed"
  const isInterrupted = sessionStatus === "interrupted"
  const isSessionActive =
    isStreaming ||
    sessionStatus === "created" ||
    sessionStatus === "running" ||
    sessionStatus === "waiting_for_input"
  const activeStatusIdx = latestIdx >= 0 ? latestIdx : 0
  const latestAskQuestion = data.askQuestions[data.askQuestions.length - 1]
  const hasPhaseData = latestIdx >= 0

  // Determine which interactive surface to show based on the last pause tool
  const showAskQuestion =
    latestAskQuestion &&
    isWaitingForInput &&
    data.lastPauseTool === "AskUserQuestion" &&
    onAnswer

  const [selectedTab, setSelectedTab] = useState<number | null>(null)
  // Reset manual selection when a new planning cycle starts (latestIdx drops backward)
  const prevLatestRef = useRef(latestIdx)
  if (latestIdx < prevLatestRef.current) {
    setSelectedTab(null)
  }
  prevLatestRef.current = latestIdx
  const activeSelectedTab = selectedTab != null && selectedTab <= latestIdx ? selectedTab : null
  const viewIdx = activeSelectedTab ?? latestIdx

  return (
    <div className="flex flex-col gap-4 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.4)] p-5">
      {hasPhaseData && (
        <>
          {/* Phase indicator bar */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1">
              {PHASE_LABELS.map((p, i) => {
                const Icon = p.icon
                const isViewing = viewIdx === i
                const isDone = latestIdx > i
                const isStatusPhase = i === activeStatusIdx && (hasError || isInterrupted)
                const tabHasData =
                  (i === 0 && data.searchResults.length > 0) ||
                  (i === 1 && data.selectedSkills.length > 0) ||
                  (i === 2 && (data.plan != null || data.hasPlanContent))
                const isReachable = i <= latestIdx || tabHasData
                return (
                  <div key={p.key} className="flex items-center">
                    {i > 0 && (
                      <div
                        style={{ transitionDuration: "var(--motion-duration-base)" }}
                        className={cn(
                          "mx-1.5 h-px w-6 transition-colors",
                          isDone && !isStatusPhase
                            ? "bg-[hsl(var(--primary))]"
                            : "bg-[hsl(var(--border))]",
                        )}
                      />
                    )}
                    <button
                      type="button"
                      disabled={!isReachable}
                      onClick={() => isReachable && setSelectedTab(i === latestIdx ? null : i)}
                      style={{ transitionDuration: "var(--motion-duration-base)" }}
                      className={cn(
                        "flex items-center gap-2 rounded-full px-3.5 py-2 text-sm font-medium transition-all",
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
                      {latestIdx === i && isSessionActive && activeSelectedTab === null && (
                        <span
                          className={cn(
                            "h-1.5 w-1.5 animate-pulse rounded-full",
                            hasError
                              ? "bg-[hsl(var(--destructive))]"
                              : isInterrupted
                                ? "bg-[hsl(var(--swf-warning))]"
                                : "bg-[hsl(var(--primary))]",
                          )}
                        />
                      )}
                      {isStatusPhase && latestIdx !== i && (
                        <span
                          className={cn(
                            "h-1.5 w-1.5 rounded-full",
                            hasError ? "bg-[hsl(var(--destructive))]" : "bg-[hsl(var(--swf-warning))]",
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
                <span className="rounded-full bg-[hsl(var(--swf-warning-soft))] px-2.5 py-1 text-xs font-medium text-[hsl(var(--swf-warning))]">
                  已中断
                </span>
              )}
            </div>
          </div>

          {/* Phase content — conditional rendering instead of absolute overlay */}
          <div className="min-h-0">
            {viewIdx === 0 && (
              <SkillDiscovery
                intent={data.intent}
                searchResults={data.searchResults}
                selectedSkills={data.selectedSkills}
                allSkillNames={allSkillNames}
                active
              />
            )}
            {viewIdx === 1 && (
              <SkillAnalysis skills={data.selectedSkills} active />
            )}
            {viewIdx === 2 &&
              (data.plan != null ? (
                <PlanTree root={data.plan.root} notes={data.plan.notes} active />
              ) : data.parseError ? (
                <div className="flex min-h-[240px] items-center justify-center rounded-xl border border-[hsl(var(--destructive)/0.35)] bg-[hsl(var(--destructive)/0.08)] px-6 text-sm text-[hsl(var(--destructive))]">
                  {data.parseError}
                </div>
              ) : data.hasPlanContent ? (
                <div className="flex min-h-[240px] items-center justify-center rounded-xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card)/0.3)] px-6 text-sm text-[hsl(var(--muted-foreground))]">
                  计划解析中...
                </div>
              ) : null)}
          </div>
        </>
      )}

      {/* AskUserQuestion standalone card (when no phase data) */}
      {!hasPhaseData && showAskQuestion && (
        <AskUserQuestionBlock data={latestAskQuestion.data} answered={false} toolCallId={latestAskQuestion.toolCallId} sessionStatus={sessionStatus ?? ""} onAnswer={onAnswer} />
      )}

      {hasPhaseData && showAskQuestion && (
        <AskUserQuestionBlock data={latestAskQuestion.data} answered={false} toolCallId={latestAskQuestion.toolCallId} sessionStatus={sessionStatus ?? ""} onAnswer={onAnswer} />
      )}

    </div>
  )
}
