import { ChevronDown, MessageSquare } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useSkills } from "../../hooks/use-skills"
import { getTextContent, groupMessagesByLoop } from "../../lib/chat"
import type { ChatMessage } from "../../schemas/message"
import { PlanVisualization } from "../plan/PlanVisualization"
import { parsePlanMessages } from "../plan/parse-plan-messages"
import { MessageBubble } from "./MessageBubble"

interface Props {
  messages: ChatMessage[]
  streamingText: string
  streamingReasoning?: string
  streamingLoopName?: string
  isStreaming: boolean
  onAnswer?: (answer: string) => void
  sessionStatus?: string
}

export function MessageList({
  messages,
  streamingText,
  streamingReasoning,
  streamingLoopName = "root",
  isStreaming,
  onAnswer,
  sessionStatus,
}: Props) {
  const bottomRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [showScrollBtn, setShowScrollBtn] = useState(false)
  const isNearBottomRef = useRef(true)

  const checkScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
    isNearBottomRef.current = nearBottom
    setShowScrollBtn(!nearBottom)
  }, [])

  // Reset scroll state when the message source changes (e.g. session switch)
  // so that a stale "scrolled-up" flag from another session doesn't suppress auto-scroll.
  const prevMsgsRef = useRef(messages)
  useEffect(() => {
    if (prevMsgsRef.current !== messages) {
      isNearBottomRef.current = true
      setShowScrollBtn(false)
      prevMsgsRef.current = messages
    }
  }, [messages])

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on content changes
  useEffect(() => {
    if (isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "instant" : "smooth" })
    }
  }, [messages, streamingText, isStreaming])

  const scrollToBottom = () => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" })
    setShowScrollBtn(false)
  }

  const visibleMessages = messages.filter((msg) => msg.role !== "tool")
  const groupedMessages = groupMessagesByLoop(visibleMessages)

  // Fetch all skill names for plan visualization word cloud
  const allSkills = useSkills()
  const allSkillNames = useMemo(() => allSkills.map((s) => s.name), [allSkills])

  // Only animate when we KNOW the session is actively running; default to no-animation
  const isSessionActive =
    sessionStatus === "running" ||
    sessionStatus === "waiting_for_input" ||
    sessionStatus === "created"

  return (
    <div
      ref={containerRef}
      onScroll={checkScroll}
      className="relative min-h-0 flex-1 overflow-y-auto px-4 py-6"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-8">
        {visibleMessages.length === 0 && !isStreaming ? (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))]">
            <MessageSquare size={40} strokeWidth={1.5} />
            <span className="text-base font-medium">开始对话</span>
            <span className="text-sm opacity-60">在下方输入消息开始聊天</span>
          </div>
        ) : (
          <>
            {groupedMessages.map((group, i) => {
              const plannerLoop = group.childLoops.find((l) => l.loopName === "planner")
              // Build scoped messages for PlanVisualization: root message + planner loop messages
              const planScopedMessages = plannerLoop
                ? group.root
                  ? [group.root, ...plannerLoop.messages]
                  : plannerLoop.messages
                : []
              // Check if parsed plan data has any content; if not, fallback to raw LoopGroup
              const planData = plannerLoop ? parsePlanMessages(planScopedMessages) : null
              const hasPlanData =
                planData != null &&
                (planData.searchResults.length > 0 ||
                  planData.selectedSkills.length > 0 ||
                  planData.variants.length > 0)

              return (
                <div key={`${group.root?.entry_id ?? i}`} className="msg-animate">
                  {group.root && (
                    <MessageBubble
                      message={group.root}
                      isStreaming={false}
                      onAnswer={onAnswer}
                      sessionStatus={sessionStatus}
                    />
                  )}
                  {/* Replace planner LoopGroup with PlanVisualization; fallback when parsing yields nothing */}
                  {plannerLoop &&
                    (hasPlanData ? (
                      <div className="ml-6 mt-3">
                        <PlanVisualization
                          messages={planScopedMessages}
                          autoPlay={isSessionActive}
                          allSkillNames={allSkillNames}
                        />
                      </div>
                    ) : (
                      <LoopGroup
                        loopName="planner"
                        messages={plannerLoop.messages}
                        onAnswer={onAnswer}
                        sessionStatus={sessionStatus}
                      />
                    ))}
                  {group.childLoops
                    .filter((loop) => loop.loopName !== "planner")
                    .map((loop) => (
                      <LoopGroup
                        key={`${group.root?.entry_id ?? i}-${loop.loopName}`}
                        loopName={loop.loopName}
                        messages={loop.messages}
                        onAnswer={onAnswer}
                        sessionStatus={sessionStatus}
                      />
                    ))}
                </div>
              )
            })}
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
          </>
        )}
        <div ref={bottomRef} />
      </div>
      {showScrollBtn && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <ChevronDown size={14} />
          <span>滚动到底部</span>
        </button>
      )}
    </div>
  )
}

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
        onClick={() => setOpen((value) => !value)}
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
