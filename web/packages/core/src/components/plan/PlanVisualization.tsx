import { BookOpen, BrainCircuit, ChevronDown, GitBranch, Search } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { StickToBottom } from "use-stick-to-bottom"
import { getTextContent } from "../../lib/chat"
import { cn } from "../../lib/utils"
import type { ChatMessage } from "../../schemas/message"
import { AskUserQuestionBlock } from "../chat/AskUserQuestionBlock"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { parsePlanMessages } from "./parse-plan-messages"
import { PlanTree } from "./phases/PlanTree"
import { SkillAnalysis } from "./phases/SkillAnalysis"
import { SkillDiscovery } from "./phases/SkillDiscovery"
import type { Phase, PlanData } from "./types"

interface Props {
  messages: ChatMessage[]
  /** All skill names from the registry, used as word cloud background in Phase 1 */
  allSkillNames?: string[]
  onAnswer?: (answer: string) => void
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
  messages,
  allSkillNames = [],
  onAnswer,
  sessionStatus,
  isStreaming = false,
}: Props) {
  // Extract assistant text content for the scrollable log
  const assistantTexts = useMemo(() => {
    return messages
      .filter((m) => m.role === "assistant")
      .map((m) => getTextContent(m.content ?? ""))
      .filter((t) => t.trim())
  }, [messages])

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
    !isStreaming &&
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

  // Filter out cancelled reads; show done, pending, and error
  const visibleReads = data.readFiles.filter((r) => r.status !== "cancelled")

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.4)] p-5">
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
                      onClick={() => isReachable && setSelectedTab(i === latestIdx ? null : i)}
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
                      {latestIdx === i && isSessionActive && activeSelectedTab === null && (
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
                      {isStatusPhase && latestIdx !== i && (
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
            </div>
          </div>

          {/* Phase content */}
          <div className="relative flex-1 min-h-0">
            {/* Phase 1: Skill Discovery */}
            <div className={cn("absolute inset-0 overflow-y-auto", viewIdx !== 0 && "hidden")}>
              <SkillDiscovery
                intent={data.intent}
                searchResults={data.searchResults}
                selectedSkills={data.selectedSkills}
                allSkillNames={allSkillNames}
                active={viewIdx === 0}
              />
            </div>

            {/* Phase 2: Skill Analysis */}
            <div className={cn("absolute inset-0 overflow-y-auto", viewIdx !== 1 && "hidden")}>
              <SkillAnalysis skills={data.selectedSkills} active={viewIdx === 1} />
            </div>

            {/* Phase 3: Plan Tree */}
            <div className={cn("absolute inset-0 overflow-y-auto", viewIdx !== 2 && "hidden")}>
              {data.plan != null ? (
                <PlanTree root={data.plan.root} notes={data.plan.notes} active={viewIdx === 2} />
              ) : data.hasPlanContent ? (
                <div className="flex h-full min-h-[240px] items-center justify-center rounded-xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card)/0.3)] px-6 text-sm text-[hsl(var(--muted-foreground))]">
                  计划解析中...
                </div>
              ) : null}
            </div>
          </div>
        </>
      )}

      {/* AskUserQuestion standalone card (when no phase data) */}
      {!hasPhaseData && showAskQuestion && (
        <AskUserQuestionBlock data={latestAskQuestion.data} answered={false} onAnswer={onAnswer} />
      )}

      {hasPhaseData && showAskQuestion && (
        <AskUserQuestionBlock data={latestAskQuestion.data} answered={false} onAnswer={onAnswer} />
      )}

      {/* Assistant planning log */}
      {(assistantTexts.length > 0 || visibleReads.length > 0) && (
        <PlanningLog
          texts={assistantTexts}
          readFiles={visibleReads}
          defaultExpanded={sessionStatus === "running" || sessionStatus === "waiting_for_input"}
        />
      )}
    </div>
  )
}

function PlanningLog({
  texts,
  readFiles,
  defaultExpanded,
}: {
  texts: string[]
  readFiles: PlanData["readFiles"]
  defaultExpanded: boolean
}) {
  const prevLenRef = useRef(0)
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null)
  // Per-message collapse state (default: last message open, rest closed)
  const [collapsedMap, setCollapsedMap] = useState<Record<number, boolean>>({})
  const totalItems = texts.length + readFiles.length
  const expanded = manualExpanded ?? defaultExpanded

  const isCollapsed = (i: number) => collapsedMap[i] ?? i < texts.length - 1
  const toggleMsg = (i: number) => setCollapsedMap((m) => ({ ...m, [i]: !isCollapsed(i) }))

  // Auto-collapse previous message and open new one when items arrive (render-time)
  if (totalItems > prevLenRef.current) {
    if (texts.length > 0) {
      setCollapsedMap((m) => ({ ...m, [texts.length - 2]: true, [texts.length - 1]: false }))
    }
  }
  prevLenRef.current = totalItems

  return (
    <div className="flex flex-col gap-1.5 border-t border-[hsl(var(--border))] pt-3">
      <button
        type="button"
        onClick={() => setManualExpanded((value) => (value == null ? !defaultExpanded : !value))}
        className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
      >
        <BrainCircuit size={12} />
        <span>思考过程</span>
        <span className="text-[10px] opacity-60">({totalItems})</span>
        <ChevronDown size={10} className={cn("transition-transform", !expanded && "-rotate-90")} />
      </button>
      {expanded && (
        <StickToBottom
          className="max-h-[200px] overflow-y-hidden rounded-lg bg-[hsl(var(--background)/0.5)]"
          resize="smooth"
        >
          <StickToBottom.Content className="px-3 py-2">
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
                    <MarkdownContent
                      className="prose prose-xs prose-invert max-w-none [&_*]:text-[hsl(var(--muted-foreground))]"
                      controls={{ code: true }}
                    >
                      {text}
                    </MarkdownContent>
                  </div>
                )}
              </div>
            ))}
          </StickToBottom.Content>
        </StickToBottom>
      )}
    </div>
  )
}
