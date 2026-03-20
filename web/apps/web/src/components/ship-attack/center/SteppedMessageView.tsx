import { getTextContent, groupMessagesByLoop, type ChatMessage } from "@agent/core"
import { MessageBubble } from "@agent/core/chat"
import { ChevronDown } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { StepMessageRange } from "../hooks/use-message-step-map"
import type { StepInfo } from "../store"
import { useShipAttackStore } from "../store"

interface Props {
  messages: ChatMessage[]
  stepRanges: StepMessageRange[]
  steps: StepInfo[]
  streamingText: string
  streamingReasoning?: string
  streamingLoopName?: string
  isStreaming: boolean
  onAnswer?: (answer: string) => void
  sessionStatus?: string
}

interface Section {
  stepIndex: number | null
  stepNumber: number | null
  messages: ChatMessage[]
}

export function SteppedMessageView({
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
  const containerRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const sectionRefs = useRef(new Map<number, HTMLElement>())
  const isScrollingRef = useRef(false)
  const isNearBottomRef = useRef(true)
  const [showScrollBtn, setShowScrollBtn] = useState(false)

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

  // Scroll checking
  const checkScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
    isNearBottomRef.current = nearBottom
    setShowScrollBtn(!nearBottom)
  }, [])

  // Auto-scroll to bottom on new content
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on content changes
  useEffect(() => {
    if (isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "instant" : "smooth" })
    }
  }, [messages, streamingText, isStreaming])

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

  // IntersectionObserver: scroll → highlight step
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-create observer when sections change
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    // Suppress the initial observation callback (fires immediately on observe())
    // to avoid overriding a previously selected step.
    let initialized = false
    requestAnimationFrame(() => {
      initialized = true
    })

    const observer = new IntersectionObserver(
      (entries) => {
        if (!initialized || isScrollingRef.current) return
        let topmost: IntersectionObserverEntry | null = null
        for (const entry of entries) {
          if (entry.isIntersecting) {
            if (!topmost || entry.boundingClientRect.top < topmost.boundingClientRect.top) {
              topmost = entry
            }
          }
        }
        if (topmost) {
          const stepIdx = Number(topmost.target.getAttribute("data-step-index"))
          if (!Number.isNaN(stepIdx)) {
            selectStep(stepIdx)
          }
        }
      },
      { root: container, rootMargin: "-10% 0px -80% 0px" },
    )

    for (const el of sectionRefs.current.values()) {
      observer.observe(el)
    }

    return () => observer.disconnect()
  }, [sections, selectStep])

  const scrollToBottom = () => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" })
    setShowScrollBtn(false)
  }

  return (
    <div
      ref={containerRef}
      onScroll={checkScroll}
      className="relative min-h-0 flex-1 overflow-y-auto px-4 py-6"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-8">
        {renderedSections.map((section, sIdx) => (
          <section
            key={section.stepNumber != null ? `step-${section.stepNumber}` : `pre-${sIdx}`}
            ref={(el) => {
              if (section.stepIndex != null) {
                if (el) sectionRefs.current.set(section.stepIndex, el)
                else sectionRefs.current.delete(section.stepIndex)
              }
            }}
            data-step-index={section.stepIndex ?? undefined}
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
                  {group.root && (
                    <MessageBubble
                      message={group.root}
                      isStreaming={false}
                      onAnswer={onAnswer}
                      sessionStatus={sessionStatus}
                    />
                  )}
                  {group.childLoops.map((loop) => (
                    <LoopGroup
                      key={loop.loopName}
                      loopName={loop.loopName}
                      messages={loop.messages}
                      onAnswer={onAnswer}
                      sessionStatus={sessionStatus}
                    />
                  ))}
                </div>
              ))}
            </div>
          </section>
        ))}

        {isStreaming &&
          (streamingLoopName === "root" ? (
            <MessageBubble
              message={{
                role: "assistant",
                content: streamingText,
                ...(streamingReasoning ? { reasoning: streamingReasoning } : {}),
                loop_name: "root",
              }}
              isStreaming={true}
            />
          ) : (
            <LoopGroup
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

        <div ref={bottomRef} />
      </div>

      {showScrollBtn && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-4 right-4 flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <ChevronDown size={14} />
          <span>滚动到底部</span>
        </button>
      )}
    </div>
  )
}

/** Inline LoopGroup — simplified copy of the one in MessageList (not exported). */
function LoopGroup({
  loopName,
  messages,
  isStreaming = false,
  onAnswer,
  sessionStatus,
}: {
  loopName: string
  messages: ChatMessage[]
  isStreaming?: boolean
  onAnswer?: (answer: string) => void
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
              <MessageBubble
                key={message.entry_id ?? `${loopName}-${message.timestamp}`}
                message={message}
                isStreaming={isStreaming && idx === messages.length - 1}
                onAnswer={onAnswer}
                sessionStatus={sessionStatus}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
