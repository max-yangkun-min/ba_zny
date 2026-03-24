import { ChevronDown, Lightbulb, MessageSquare } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { getTextContent, groupMessagesByLoop } from "../../lib/chat"
import type { ChatMessage } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { useUiStore } from "../../stores/ui-store"
import { PlanSummaryCard } from "../plan/PlanSummaryCard"
import { parsePlanMessages } from "../plan/parse-plan-messages"
import { MessageBubble } from "./MessageBubble"

/** A rendered block — either a regular message group or a planning phase. */
type RenderBlock =
  | { type: "group"; group: ReturnType<typeof groupMessagesByLoop>[number]; key: string }
  | { type: "planning_phase"; messages: ChatMessage[]; key: string; closed: boolean }
  | { type: "planning_divider"; kind: "planning_enter" | "planning_exit"; key: string }

interface Props {
  sessionId: string
  messages: ChatMessage[]
  streamingText: string
  streamingReasoning?: string
  streamingLoopName?: string
  isStreaming: boolean
  onAnswer?: (answer: string) => void
  sessionStatus?: string
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
}

export function MessageList({
  sessionId,
  messages,
  streamingText,
  streamingReasoning,
  streamingLoopName = "root",
  isStreaming,
  onAnswer,
  sessionStatus,
  onConfirmPlan,
}: Props) {
  const bottomRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [showScrollBtn, setShowScrollBtn] = useState(false)
  const isNearBottomRef = useRef(true)
  const prevHasLivePlanningBlockRef = useRef(false)
  const isMountRef = useRef(true)
  const rightPanelCollapsed = useUiStore((state) => state.rightPanelCollapsed)
  const toggleRightPanel = useUiStore((state) => state.toggleRightPanel)
  const setActiveRightTab = useUiStore((state) => state.setActiveRightTab)

  const checkScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
    isNearBottomRef.current = nearBottom
    setShowScrollBtn(!nearBottom)
  }, [])

  // Reset scroll state only on session switch,
  // so that a stale "scrolled-up" flag from another session doesn't suppress auto-scroll.
  const prevSessionRef = useRef(sessionId)
  useEffect(() => {
    if (prevSessionRef.current !== sessionId) {
      isNearBottomRef.current = true
      setShowScrollBtn(false)
      prevHasLivePlanningBlockRef.current = false
      isMountRef.current = true
      prevSessionRef.current = sessionId
    }
  }, [sessionId])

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

  // Only animate when we KNOW the session is actively running; default to no-animation
  const isSessionActive =
    sessionStatus === "running" ||
    sessionStatus === "waiting_for_input" ||
    sessionStatus === "created"

  // Agent loop names to filter out child messages (they render inside AgentLoopBlock)
  const agentLoops = useChatStore((s) => s.agentLoops[sessionId])
  const agentLoopNameSet = useMemo(() => new Set(Object.keys(agentLoops ?? {})), [agentLoops])

  // Build render blocks: filter visible messages and split into planning phases and regular groups.
  // Depends on `messages` (stable reference from store) rather than a derived array.
  const renderBlocks = useMemo(() => {
    const visible = messages.filter(
      (msg) =>
        (msg.role !== "tool" || msg.kind === "planning_enter" || msg.kind === "planning_exit") &&
        !agentLoopNameSet.has(msg.loop_name ?? "root"),
    )
    const blocks: RenderBlock[] = []
    let buffer: ChatMessage[] = []
    let planningBuffer: ChatMessage[] | null = null // non-null = inside planning phase

    const flushRegularBuffer = () => {
      if (buffer.length === 0) return
      const groups = groupMessagesByLoop(buffer)
      for (const group of groups) {
        blocks.push({ type: "group", group, key: group.root?.entry_id ?? `g-${blocks.length}` })
      }
      buffer = []
    }

    for (const msg of visible) {
      if (msg.kind === "planning_enter") {
        flushRegularBuffer()
        blocks.push({
          type: "planning_divider",
          kind: "planning_enter",
          key: msg.entry_id ?? `pe-${blocks.length}`,
        })
        planningBuffer = []
        continue
      }
      if (msg.kind === "planning_exit") {
        if (planningBuffer && planningBuffer.length > 0) {
          blocks.push({
            type: "planning_phase",
            messages: planningBuffer,
            key: `pp-${blocks.length}`,
            closed: true,
          })
        }
        planningBuffer = null
        blocks.push({
          type: "planning_divider",
          kind: "planning_exit",
          key: msg.entry_id ?? `px-${blocks.length}`,
        })
        continue
      }
      if (planningBuffer !== null) {
        planningBuffer.push(msg)
      } else {
        buffer.push(msg)
      }
    }

    // Flush remaining: if still in planning phase (no exit yet), show as planning
    if (planningBuffer && planningBuffer.length > 0) {
      blocks.push({
        type: "planning_phase",
        messages: planningBuffer,
        key: `pp-${blocks.length}`,
        closed: false,
      })
    }
    flushRegularBuffer()

    return blocks
  }, [messages, agentLoopNameSet])

  const hasLivePlanningBlock = useMemo(
    () => renderBlocks.some((block) => block.type === "planning_phase" && !block.closed),
    [renderBlocks],
  )
  useEffect(() => {
    // Skip auto-open on initial render / session switch to avoid forcing tab switch on history hydration
    if (isMountRef.current) {
      isMountRef.current = false
      prevHasLivePlanningBlockRef.current = hasLivePlanningBlock
      return
    }
    const shouldAutoOpen =
      hasLivePlanningBlock && isSessionActive && !prevHasLivePlanningBlockRef.current
    prevHasLivePlanningBlockRef.current = hasLivePlanningBlock

    if (!shouldAutoOpen) return

    if (rightPanelCollapsed) {
      toggleRightPanel()
    }
    setActiveRightTab("plan")
  }, [
    hasLivePlanningBlock,
    isSessionActive,
    rightPanelCollapsed,
    setActiveRightTab,
    toggleRightPanel,
  ])

  return (
    <div
      ref={containerRef}
      onScroll={checkScroll}
      className="relative min-h-0 flex-1 overflow-y-auto px-4 py-6"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-8">
        {messages.length === 0 && !isStreaming ? (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))]">
            <MessageSquare size={40} strokeWidth={1.5} />
            <span className="text-base font-medium">开始对话</span>
            <span className="text-sm opacity-60">在下方输入消息开始聊天</span>
          </div>
        ) : (
          <>
            {renderBlocks.map((block) => {
              if (block.type === "planning_divider") {
                return <PlanningDivider key={block.key} kind={block.kind} />
              }
              if (block.type === "planning_phase") {
                const planData = parsePlanMessages(block.messages)
                const hasPlanData =
                  planData.searchResults.length > 0 ||
                  planData.selectedSkills.length > 0 ||
                  planData.plan != null ||
                  planData.askQuestions.length > 0 ||
                  planData.readFiles.length > 0 ||
                  planData.lastPauseTool != null
                return hasPlanData ? (
                  <div key={block.key} className="msg-animate">
                    <PlanSummaryCard
                      messages={block.messages}
                      sessionStatus={sessionStatus}
                      isStreaming={isStreaming}
                      onConfirmPlan={onConfirmPlan}
                    />
                  </div>
                ) : (
                  <div key={block.key} className="msg-animate flex flex-col gap-3">
                    {block.messages.map((msg, idx) => (
                      <MessageBubble
                        key={msg.entry_id ?? `plan-msg-${idx}`}
                        message={msg}
                        isStreaming={false}
                        onAnswer={onAnswer}
                        sessionStatus={sessionStatus}
                      />
                    ))}
                  </div>
                )
              }
              // Regular message group
              const { group } = block
              return (
                <div key={block.key} className="msg-animate">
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
                      key={`${block.key}-${loop.loopName}`}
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
              !agentLoopNameSet.has(streamingLoopName) &&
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
          className="absolute bottom-4 right-4 flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <ChevronDown size={14} />
          <span>滚动到底部</span>
        </button>
      )}
    </div>
  )
}

function PlanningDivider({ kind }: { kind: "planning_enter" | "planning_exit" }) {
  const isEnter = kind === "planning_enter"
  return (
    <div className="flex items-center gap-3 py-1">
      <div className="h-px flex-1 bg-amber-500/20" />
      <div className="flex items-center gap-1.5 text-[11px] text-amber-400/70">
        <Lightbulb size={12} />
        <span>{isEnter ? "进入规划模式" : "退出规划模式"}</span>
      </div>
      <div className="h-px flex-1 bg-amber-500/20" />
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
