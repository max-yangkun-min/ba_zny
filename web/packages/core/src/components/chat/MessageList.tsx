import { ChevronDown, ChevronRight, Lightbulb, MessageSquare } from "lucide-react"
import { useMemo, useState } from "react"
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom"
import { useSkills } from "../../hooks/use-skills"
import { getTextContent, isHiddenInternalMessage } from "../../lib/chat"
import type { ChatMessage } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { PlanSummaryCard } from "../plan/PlanSummaryCard"
import { PlanVisualization } from "../plan/PlanVisualization"
import { parsePlanMessages } from "../plan/parse-plan-messages"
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
  | { type: "planning_phase"; messages: ChatMessage[]; key: string }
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
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId])
  const agentLoopNameSet = useMemo(() => new Set(Object.keys(agentLoops ?? {})), [agentLoops])

  const renderBlocks = useMemo(() => {
    const visible = messages.filter((message) => {
      const loopName = message.loop_name ?? "root"
      if (loopName !== "root") return false
      if (agentLoopNameSet.has(loopName)) return false
      if (isHiddenInternalMessage(message)) return false
      return (
        message.role !== "tool" ||
        message.kind === "planning_enter" ||
        message.kind === "planning_exit"
      )
    })

    if (isStreaming && streamingLoopName === "root") {
      visible.push({
        role: "assistant",
        content: streamingText,
        ...(streamingReasoning ? { reasoning: streamingReasoning } : {}),
        loop_name: "root",
      })
    }

    const blocks: RenderBlock[] = []
    let assistantBuffer: ChatMessage[] = []
    let planningBuffer: ChatMessage[] | null = null

    const flushAssistant = (streaming = false) => {
      if (assistantBuffer.length === 0) return
      const last = assistantBuffer[assistantBuffer.length - 1]
      blocks.push({
        type: "assistant_turn",
        messages: assistantBuffer,
        key: last.entry_id ?? `assistant-${blocks.length}`,
        isStreaming: streaming,
      })
      assistantBuffer = []
    }

    for (const message of visible) {
      if (message.kind === "planning_enter") {
        flushAssistant(false)
        blocks.push({
          type: "planning_divider",
          kind: "planning_enter",
          key: message.entry_id ?? `planning-enter-${blocks.length}`,
        })
        planningBuffer = []
        continue
      }

      if (message.kind === "planning_exit") {
        flushAssistant(false)
        if (planningBuffer && planningBuffer.length > 0) {
          blocks.push({
            type: "planning_phase",
            messages: planningBuffer,
            key: `planning-phase-${blocks.length}`,
          })
        }
        planningBuffer = null
        blocks.push({
          type: "planning_divider",
          kind: "planning_exit",
          key: message.entry_id ?? `planning-exit-${blocks.length}`,
        })
        continue
      }

      if (planningBuffer !== null) {
        planningBuffer.push(message)
        continue
      }

      if (message.role === "assistant") {
        assistantBuffer.push(message)
        continue
      }

      flushAssistant(false)
      blocks.push({
        type: "message",
        message,
        key: message.entry_id ?? `${message.role}-${blocks.length}`,
      })
    }

    if (planningBuffer && planningBuffer.length > 0) {
      blocks.push({
        type: "planning_phase",
        messages: planningBuffer,
        key: `planning-phase-${blocks.length}`,
      })
    }

    flushAssistant(isStreaming && streamingLoopName === "root")

    return blocks
  }, [
    agentLoopNameSet,
    isStreaming,
    messages,
    streamingLoopName,
    streamingReasoning,
    streamingText,
  ])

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
            renderBlocks.map((block) => {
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
                return (
                  <div key={block.key} className="msg-animate">
                    <AssistantTurnBlock
                      sessionId={sessionId}
                      messages={block.messages}
                      isStreaming={block.isStreaming}
                      onAnswer={onAnswer}
                      sessionStatus={sessionStatus}
                    />
                  </div>
                )
              }

              if (block.type === "planning_divider") {
                return <PlanningDivider key={block.key} kind={block.kind} />
              }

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
                  <PlanningPhaseBlock
                    messages={block.messages}
                    sessionStatus={sessionStatus}
                    isStreaming={isStreaming}
                    onAnswer={onAnswer}
                    onConfirmPlan={onConfirmPlan}
                  />
                </div>
              ) : (
                <div key={block.key} className="msg-animate flex flex-col gap-3">
                  {block.messages.map((message, index) => (
                    <div key={message.entry_id ?? `planning-message-${index}`}>
                      {message.role === "assistant" ? (
                        <AssistantTurnBlock
                          sessionId={sessionId}
                          messages={[message]}
                          isStreaming={false}
                          onAnswer={onAnswer}
                          sessionStatus={sessionStatus}
                        />
                      ) : isUserMessage(message) ? (
                        <UserMessageBubble message={message} />
                      ) : isErrorMessage(message) ? (
                        <ErrorMessageBlock message={message} />
                      ) : null}
                    </div>
                  ))}
                </div>
              )
            })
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

function PlanningPhaseBlock({
  messages,
  sessionStatus,
  isStreaming,
  onAnswer,
  onConfirmPlan,
}: {
  messages: ChatMessage[]
  sessionStatus?: string
  isStreaming: boolean
  onAnswer?: (answer: string) => void
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
}) {
  const { data: allSkills } = useSkills()
  const planData = useMemo(() => parsePlanMessages(messages), [messages])
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null)
  const expanded = manualExpanded ?? isStreaming
  const summaryLabel = useMemo(() => {
    if (planData.plan != null || planData.hasPlanContent) {
      return `${countPlanSteps(planData.plan)} 个步骤`
    }
    if (planData.selectedSkills.length > 0) {
      return `${planData.selectedSkills.length} 个技能`
    }
    if (planData.searchResults.length > 0) {
      return `${planData.searchResults.length} 个结果`
    }
    return "规划进行中"
  }, [planData])
  const phaseLabel =
    planData.plan != null || planData.hasPlanContent
      ? "计划生成"
      : planData.selectedSkills.length > 0
        ? "技能分析"
        : "技能发现"
  const latestAssistantText = useMemo(() => {
    for (const message of [...messages].reverse()) {
      if (message.role !== "assistant") continue
      const text = getTextContent(message.content).trim()
      if (text) return text
    }
    return ""
  }, [messages])

  if (!expanded) {
    return (
      <div className="flex flex-col gap-3">
        {latestAssistantText && (
          <div className="text-[15px] leading-8 text-[hsl(var(--foreground))]">
            {latestAssistantText}
          </div>
        )}
        <button
          type="button"
          onClick={() => setManualExpanded(true)}
          className="flex w-full flex-wrap items-center gap-2 border-l-[3px] border-l-amber-400 px-4 py-2 text-left text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-white/3"
        >
          <ChevronRight size={11} />
          <span className="font-medium text-amber-200">{phaseLabel}</span>
          <span>{summaryLabel}</span>
        </button>
      </div>
    )
  }

  return (
    <div className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.42)] p-3">
      {!isStreaming && (
        <button
          type="button"
          onClick={() => setManualExpanded(false)}
          className="mb-3 inline-flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
        >
          <ChevronDown size={11} />
          收起规划阶段
        </button>
      )}
      <div className="mb-3 flex items-center justify-between px-1">
        <div className="text-[11px] font-medium text-amber-300">技能探索图谱</div>
        <div className="text-[10px] text-[hsl(var(--muted-foreground))]">规划工具调用已聚合</div>
      </div>
      <PlanVisualization
        messages={messages}
        allSkillNames={allSkills.map((skill) => skill.name)}
        sessionStatus={sessionStatus}
        isStreaming={isStreaming}
        onAnswer={onAnswer}
      />
      {onConfirmPlan && sessionStatus === "waiting_for_input" && (
        <div className="mt-3">
          <PlanSummaryCard
            messages={messages}
            sessionStatus={sessionStatus}
            isStreaming={isStreaming}
            onConfirmPlan={onConfirmPlan}
          />
        </div>
      )}
    </div>
  )
}

function countPlanSteps(plan: ReturnType<typeof parsePlanMessages>["plan"]): number {
  if (!plan) return 0

  const countNode = (node: (typeof plan.root)["children"][number] | typeof plan.root): number =>
    1 + node.children.reduce((total, child) => total + countNode(child), 0)

  if (plan.root.id === "plan-root") {
    return plan.root.children.reduce((total, child) => total + countNode(child), 0)
  }

  return countNode(plan.root)
}
