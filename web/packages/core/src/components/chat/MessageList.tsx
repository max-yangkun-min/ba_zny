import { ChevronDown, Lightbulb, MessageSquare } from "lucide-react"
import { useMemo } from "react"
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom"
import { isHiddenInternalMessage } from "../../lib/chat"
import type { ChatMessage } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { PlanSummaryCard } from "../plan/PlanSummaryCard"
import { extractLatestPlanMessages } from "../plan/extract-plan-messages"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { AssistantTurnBlock } from "./AssistantTurnBlock"
import {
  ErrorMessageBlock,
  UserMessageBubble,
  isErrorMessage,
  isUserMessage,
} from "./UserMessageBubble"

type RenderBlock =
  | { type: "message"; message: ChatMessage; key: string }
  | { type: "assistant_turn"; messages: ChatMessage[]; key: string; isStreaming: boolean }
  | { type: "planning_divider"; kind: "planning_enter" | "planning_exit"; key: string }

function parseModeChange(message: ChatMessage): { from: string; to: string } | null {
  if (message.kind !== "mode_change" || typeof message.content !== "string") {
    return null
  }
  try {
    const parsed = JSON.parse(message.content) as { from?: unknown; to?: unknown }
    if (typeof parsed.from === "string" && typeof parsed.to === "string") {
      return { from: parsed.from, to: parsed.to }
    }
  } catch {}
  return null
}

function getPlanningDividerKind(message: ChatMessage): "planning_enter" | "planning_exit" | null {
  if (message.kind === "planning_enter" || message.kind === "planning_exit") {
    return message.kind
  }
  const modeChange = parseModeChange(message)
  if (modeChange?.to === "planning") {
    return "planning_enter"
  }
  if (modeChange?.from === "planning") {
    return "planning_exit"
  }
  return null
}

interface Props {
  sessionId: string
  messages: ChatMessage[]
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
}

export function MessageList({
  sessionId,
  messages,
  onAnswer,
  sessionStatus,
  onConfirmPlan,
}: Props) {
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId])
  const askAnswers = useChatStore((state) => state.askAnswers[sessionId])
  const agentLoopNameSet = useMemo(() => new Set(Object.keys(agentLoops ?? {})), [agentLoops])

  const renderBlocks = useMemo(() => {
    const visible = messages.filter((message) => {
      const loopName = message.loop_name ?? "root"
      if (loopName !== "root") return false
      if (agentLoopNameSet.has(loopName)) return false
      if (isHiddenInternalMessage(message)) return false
      return message.role !== "tool" || getPlanningDividerKind(message) !== null
    })

    const blocks: RenderBlock[] = []
    let assistantBuffer: ChatMessage[] = []

    const flushAssistant = () => {
      if (assistantBuffer.length === 0) return
      const last = assistantBuffer[assistantBuffer.length - 1]
      blocks.push({
        type: "assistant_turn",
        messages: assistantBuffer,
        key: last.entry_id ?? `assistant-${blocks.length}`,
        isStreaming: assistantBuffer.some((message) => message.status === "streaming"),
      })
      assistantBuffer = []
    }

    for (const message of visible) {
      // Planning dividers: keep the visual separator lines, but let messages flow normally
      const dividerKind = getPlanningDividerKind(message)
      if (dividerKind) {
        flushAssistant()
        blocks.push({
          type: "planning_divider",
          kind: dividerKind,
          key: message.entry_id ?? `${dividerKind}-${blocks.length}`,
        })
        continue
      }

      if (message.role === "assistant") {
        assistantBuffer.push(message)
        continue
      }

      flushAssistant()
      blocks.push({
        type: "message",
        message,
        key: message.entry_id ?? `${message.role}-${blocks.length}`,
      })
    }

    flushAssistant()

    return blocks
  }, [agentLoopNameSet, messages])

  const hasInterruptedTurn = useMemo(
    () =>
      renderBlocks.some(
        (block) =>
          block.type === "assistant_turn" &&
          block.messages.some((message) => message.status === "interrupted"),
      ),
    [renderBlocks],
  )

  const lastTurnKey = useMemo(() => {
    for (let i = renderBlocks.length - 1; i >= 0; i--) {
      const block = renderBlocks[i]
      if (block.type === "assistant_turn") return block.key
      if (block.type === "message" && isUserMessage(block.message)) return null
    }
    return null
  }, [renderBlocks])

  return (
    <StickToBottom className="relative min-h-0 flex-1 overflow-y-hidden" resize="smooth">
      <StickToBottom.Content className="px-5 py-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-8">
          {renderBlocks.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))]">
              <MessageSquare size={40} strokeWidth={1.5} />
              <span className="text-base font-medium">开始对话</span>
              <span className="text-sm opacity-60">在下方输入消息开始聊天</span>
            </div>
          ) : (
            renderBlocks.map((block, blockIndex) => {
              if (block.type === "message") {
                return (
                  <div key={block.key} className="msg-animate">
                    {isUserMessage(block.message) ? (
                      <UserMessageBubble message={block.message} />
                    ) : isErrorMessage(block.message) ? (
                      <ErrorMessageBlock message={block.message} />
                    ) : null}
                  </div>
                )
              }

              if (block.type === "assistant_turn") {
                const nextBlock = renderBlocks[blockIndex + 1]
                const hasExitPlan = block.messages.some((m) =>
                  m.tool_calls?.some(
                    (tc) => tc.name === "ExitPlanMode" && tc.status !== "error" && tc.status !== "cancelled",
                  ),
                )
                const isFollowedByPlanningExit =
                  nextBlock?.type === "planning_divider" &&
                  nextBlock.kind === "planning_exit"
                const showPlanCard =
                  (hasExitPlan || isFollowedByPlanningExit) &&
                  onConfirmPlan &&
                  sessionStatus === "waiting_for_input"
                return (
                  <div key={block.key} className="msg-animate flex flex-col gap-4">
                    <AssistantTurnBlock
                      sessionId={sessionId}
                      messages={block.messages}
                      isStreaming={block.isStreaming}
                      isLastTurn={block.key === lastTurnKey}
                      askAnswers={askAnswers}
                      onAnswer={onAnswer}
                      sessionStatus={sessionStatus}
                    />
                    {showPlanCard && (
                      <PlanSummaryCard
                        messages={extractLatestPlanMessages(messages)}
                        sessionStatus={sessionStatus}
                        onConfirmPlan={onConfirmPlan}
                      />
                    )}
                  </div>
                )
              }

              // block.type === "planning_divider"
              return <PlanningDivider key={block.key} kind={block.kind} />
            })
          )}
          {sessionStatus === "interrupted" && !hasInterruptedTurn && (
            <div className="flex">
              <div className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
                已中断
              </div>
            </div>
          )}
        </div>
      </StickToBottom.Content>
      <ScrollToBottomButton />
    </StickToBottom>
  )
}

function ScrollToBottomButton() {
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

function PlanningDivider({ kind }: { kind: "planning_enter" | "planning_exit" }) {
  const isEnter = kind === "planning_enter"
  return (
    <div className="flex items-center gap-3 py-1">
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-amber-400/40 to-transparent" />
      <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-300">
        <Lightbulb size={12} />
        <span>{isEnter ? "进入规划模式" : "规划完成"}</span>
      </div>
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-amber-400/40 to-transparent" />
    </div>
  )
}
