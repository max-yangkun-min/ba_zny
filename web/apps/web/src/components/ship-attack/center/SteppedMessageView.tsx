import { type ChatMessage, getTextContent, groupMessagesByLoop } from "@agent/core"
import {
  AssistantTurnBlock,
  ErrorMessageBlock,
  UserMessageBubble,
  isErrorMessage,
  isUserMessage,
} from "@agent/core/chat"
import { ChevronDown } from "lucide-react"
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom"
import type { StepMessageRange } from "../hooks/use-message-step-map"
import type { StepInfo } from "../store"
import { useShipAttackStore } from "../store"

interface Props {
  sessionId?: string
  messages: ChatMessage[]
  stepRanges: StepMessageRange[]
  steps: StepInfo[]
  streamingText: string
  streamingReasoning?: string
  streamingLoopName?: string
  isStreaming: boolean
  onAnswer?: (answer: string, toolCallId: string, answerData: Record<string, unknown>) => void
  sessionStatus?: string
}

interface Section {
  stepIndex: number | null
  stepNumber: number | null
  messages: ChatMessage[]
}

export function SteppedMessageView({
  sessionId,
  messages,
  stepRanges,
  steps,
  streamingText,
  streamingReasoning,
  streamingLoopName = "root",
  isStreaming,
  onAnswer,
  sessionStatus,
}: Props) {
  const sectionRefs = useRef(new Map<number, HTMLElement>())
  const isScrollingRef = useRef(false)

  const scrollToStep = useShipAttackStore((s) => s.scrollToStep)
  const clearScrollRequest = useShipAttackStore((s) => s.clearScrollRequest)
  const selectStep = useShipAttackStore((s) => s.selectStep)

  // Split messages into sections by step ranges
  const sections = useMemo<Section[]>(() => {
    if (stepRanges.length === 0) {
      if (messages.length === 0) return []
      return [{ stepIndex: null, stepNumber: null, messages }]
    }

    const sorted = [...stepRanges].sort((a, b) => a.startIndex - b.startIndex)
    const result: Section[] = []

    if (sorted[0].startIndex > 0) {
      result.push({
        stepIndex: null,
        stepNumber: null,
        messages: messages.slice(0, sorted[0].startIndex),
      })
    }

    for (let i = 0; i < sorted.length; i++) {
      const start = sorted[i].startIndex
      const end = i + 1 < sorted.length ? sorted[i + 1].startIndex : messages.length
      const stepIdx = steps.findIndex((s) => s.stepNumber === sorted[i].stepNumber)
      result.push({
        stepIndex: stepIdx >= 0 ? stepIdx : null,
        stepNumber: sorted[i].stepNumber,
        messages: messages.slice(start, end),
      })
    }

    return result
  }, [messages, stepRanges, steps])

  // Compute grouped render data for each section
  const renderedSections = useMemo(() => {
    return sections.map((section) => {
      const visible = section.messages.filter((msg) => msg.role !== "tool")
      const groups = groupMessagesByLoop(visible)
      const step = section.stepIndex != null ? steps[section.stepIndex] : null
      return { ...section, groups, step }
    })
  }, [sections, steps])

  // Click step → scroll to section
  useEffect(() => {
    if (scrollToStep == null) return
    const el = sectionRefs.current.get(scrollToStep)
    if (el) {
      isScrollingRef.current = true
      el.scrollIntoView({ behavior: "smooth", block: "start" })
      setTimeout(() => {
        isScrollingRef.current = false
      }, 500)
    }
    clearScrollRequest()
  }, [scrollToStep, clearScrollRequest])

  // Scroll-based step tracking: listen for scroll events on StickToBottom's internal
  // scroll container to determine which step section is at the top of the visible area.
  // IntersectionObserver with root=null (viewport) doesn't work here because the content
  // scrolls inside a nested container, not the viewport.
  const contentRef = useRef<HTMLDivElement>(null)

  const onScroll = useEffectEvent(() => {
    if (isScrollingRef.current) return
    const container = scrollContainerRef.current
    if (!container) return
    const containerRect = container.getBoundingClientRect()
    const targetY = containerRect.top + containerRect.height * 0.15
    let bestStep: number | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const [stepIndex, el] of sectionRefs.current) {
      const rect = el.getBoundingClientRect()
      if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) continue
      const distance = Math.abs(rect.top - targetY)
      if (distance < bestDistance) {
        bestDistance = distance
        bestStep = stepIndex
      }
    }
    if (bestStep != null) {
      selectStep(bestStep)
    }
  })

  // Find the scroll container (StickToBottom.Content renders a scroll wrapper div)
  const scrollContainerRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    let el: HTMLElement | null = contentRef.current
    while (el) {
      const overflow = getComputedStyle(el).overflowY
      if (overflow === "auto" || overflow === "scroll") {
        scrollContainerRef.current = el
        break
      }
      el = el.parentElement
    }
    const scrollEl = scrollContainerRef.current
    if (!scrollEl) return
    scrollEl.addEventListener("scroll", onScroll, { passive: true })
    return () => scrollEl.removeEventListener("scroll", onScroll)
  }, [onScroll])

  return (
    <StickToBottom className="relative min-h-0 flex-1 overflow-y-hidden" resize="smooth">
      <StickToBottom.Content className="px-4 py-6">
        <div ref={contentRef} className="mx-auto flex max-w-3xl flex-col gap-8">
          {renderedSections.map((section, sIdx) => (
            <SectionBlock
              key={section.stepNumber != null ? `step-${section.stepNumber}` : `pre-${sIdx}`}
              stepIndex={section.stepIndex}
              sectionRefs={sectionRefs}
            >
              {section.step && (
                <div className="mb-4 flex items-center gap-2">
                  <div className="h-px flex-1 bg-[hsl(var(--border))]" />
                  <span className="shrink-0 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                    步骤 {section.step.stepNumber} · {section.step.stepTitle}
                  </span>
                  <div className="h-px flex-1 bg-[hsl(var(--border))]" />
                </div>
              )}
              <div className="flex flex-col gap-8">
                {section.groups.map((group, gIdx) => (
                  <div key={group.root?.entry_id ?? `g-${gIdx}`} className="msg-animate">
                    {group.root &&
                      (group.root.role === "assistant" ? (
                        <AssistantTurnBlock
                          sessionId={sessionId ?? "ship-attack"}
                          messages={[group.root]}
                          isStreaming={false}
                          onAnswer={onAnswer}
                          sessionStatus={sessionStatus}
                        />
                      ) : isUserMessage(group.root) ? (
                        <UserMessageBubble message={group.root} />
                      ) : isErrorMessage(group.root) ? (
                        <ErrorMessageBlock message={group.root} />
                      ) : null)}
                    {group.childLoops.map((loop) => (
                      <LoopGroup
                        key={loop.loopName}
                        sessionId={sessionId}
                        loopName={loop.loopName}
                        messages={loop.messages}
                        onAnswer={onAnswer}
                        sessionStatus={sessionStatus}
                      />
                    ))}
                  </div>
                ))}
              </div>
            </SectionBlock>
          ))}

          {isStreaming &&
            (streamingLoopName === "root" ? (
              <AssistantTurnBlock
                sessionId={sessionId ?? "ship-attack"}
                messages={[
                  {
                    role: "assistant",
                    content: streamingText,
                    ...(streamingReasoning ? { reasoning: streamingReasoning } : {}),
                    loop_name: "root",
                  },
                ]}
                isStreaming={true}
                onAnswer={onAnswer}
                sessionStatus={sessionStatus}
                forceExpanded
              />
            ) : (
              <LoopGroup
                sessionId={sessionId}
                loopName={streamingLoopName}
                messages={[
                  {
                    role: "assistant",
                    content: streamingText,
                    ...(streamingReasoning ? { reasoning: streamingReasoning } : {}),
                    loop_name: streamingLoopName,
                  },
                ]}
                isStreaming={true}
                onAnswer={onAnswer}
                sessionStatus={sessionStatus}
              />
            ))}
        </div>
      </StickToBottom.Content>
      <SteppedScrollButton />
    </StickToBottom>
  )
}

function SectionBlock({
  stepIndex,
  sectionRefs,
  children,
}: {
  stepIndex: number | null
  sectionRefs: React.MutableRefObject<Map<number, HTMLElement>>
  children: React.ReactNode
}) {
  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (stepIndex != null) {
        if (el) sectionRefs.current.set(stepIndex, el)
        else sectionRefs.current.delete(stepIndex)
      }
    },
    [stepIndex, sectionRefs],
  )

  return <section ref={ref}>{children}</section>
}

function SteppedScrollButton() {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext()
  if (isAtBottom) return null
  return (
    <button
      type="button"
      onClick={() => scrollToBottom()}
      className="absolute bottom-4 right-4 flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
    >
      <ChevronDown size={14} />
      <span>滚动到底部</span>
    </button>
  )
}

/** Inline LoopGroup — simplified copy of the one in MessageList (not exported). */
function LoopGroup({
  sessionId,
  loopName,
  messages,
  isStreaming = false,
  onAnswer,
  sessionStatus,
}: {
  sessionId?: string
  loopName: string
  messages: ChatMessage[]
  isStreaming?: boolean
  onAnswer?: (answer: string, toolCallId: string, answerData: Record<string, unknown>) => void
  sessionStatus?: string
}) {
  const [open, setOpen] = useState(
    !(sessionStatus === "completed" || sessionStatus === "interrupted"),
  )
  const summary = getTextContent(messages[messages.length - 1]?.content ?? "").trim()
  const shortSummary = summary ? summary.slice(0, 80) : `${messages.length} 条消息`

  return (
    <div className="ml-6 mt-3 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.65)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <ChevronDown size={12} className={`transition-transform ${open ? "" : "-rotate-90"}`} />
        <span className="font-medium text-[hsl(var(--foreground))]">{loopName}</span>
        <span className="truncate">{shortSummary}</span>
      </button>
      {open && (
        <div className="border-t border-[hsl(var(--border))] px-3 py-3">
          <div className="flex flex-col gap-3">
            {messages.map((message, idx) => (
              <div key={message.entry_id ?? `${loopName}-${message.timestamp}`}>
                {message.role === "assistant" ? (
                  <AssistantTurnBlock
                    sessionId={sessionId ?? loopName}
                    messages={[message]}
                    isStreaming={isStreaming && idx === messages.length - 1}
                    onAnswer={onAnswer}
                    sessionStatus={sessionStatus}
                    forceExpanded={isStreaming && idx === messages.length - 1}
                  />
                ) : isUserMessage(message) ? (
                  <UserMessageBubble message={message} />
                ) : isErrorMessage(message) ? (
                  <ErrorMessageBlock message={message} />
                ) : null}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
