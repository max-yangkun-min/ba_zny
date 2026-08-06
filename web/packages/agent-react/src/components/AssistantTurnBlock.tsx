import type { AskUserAnswerData, ChatMessage } from "@blade-hq/agent-client"
import { getTextContent, normalizeMessageContent } from "@blade-hq/agent-client"
import { Brain, ChevronDown } from "lucide-react"
import { useState } from "react"
import { cn } from "../lib/utils"
import { AgentLoopBlock } from "./AgentLoopBlock"
import { MarkdownContent } from "./MarkdownContent"
import { Shimmer } from "./Shimmer"
import { ToolCallBlock, type ToolCallRenderer } from "./ToolCallBlock"
import { formatToolName } from "./display-utils"

interface Props {
  messages: ChatMessage[]
  isStreaming?: boolean
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  toolCallRenderer?: ToolCallRenderer
  /** 传给 Markdown 渲染，用于把 MEDIA 行折叠成文件下载卡片。 */
  sessionId?: string
}

/** 思考折叠块：折叠状态归组件自身，不依赖全局 store。 */
function ThinkingBlock({ reasoning, isStreaming }: { reasoning: string; isStreaming: boolean }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="blade-chat-thinking ml-4 text-sm">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <Brain size={12} className="shrink-0" />
        {isStreaming ? <Shimmer className="text-xs">正在思考</Shimmer> : <span>思考过程</span>}
        <span className="text-[hsl(var(--muted-foreground))]/70">
          · {new Intl.NumberFormat("zh-CN").format(reasoning.length)} 字
        </span>
        <ChevronDown
          size={12}
          className={cn("shrink-0 transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="mt-1.5 whitespace-pre-wrap border-l-2 border-[hsl(var(--border))] pl-3 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
          {reasoning}
        </div>
      )}
    </div>
  )
}

function getMessageText(message: ChatMessage): string {
  return getTextContent(normalizeMessageContent(message.content)).trim()
}

function findLatestReasoningMessageIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].reasoning) return index
  }
  return -1
}

/**
 * 一轮助手回复：按消息顺序渲染 thinking 折叠块、正文 Markdown 与工具调用。
 * 相比第一方版本去掉了紧凑/详细模式切换、文件交付卡片与内联资源 iframe。
 */
export function AssistantTurnBlock({
  messages,
  isStreaming = false,
  askAnswers,
  onAnswer,
  sessionStatus,
  toolCallRenderer,
  sessionId,
}: Props) {
  const hasInterrupted = messages.some((message) => message.status === "interrupted")
  const hasAnyContent = messages.some(
    (message) =>
      getMessageText(message) || message.reasoning || (message.tool_calls?.length ?? 0) > 0,
  )
  const latestReasoningIndex = isStreaming
    ? findLatestReasoningMessageIndex(messages)
    : -1

  return (
    <div className="blade-chat-assistant-turn flex flex-col gap-3">
      {hasInterrupted && (
        <div className="ml-4 w-fit rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
          已中断
        </div>
      )}
      {messages.map((message, index) => {
        const isLast = index === messages.length - 1
        const streamingThis = isStreaming && isLast
        const text = getMessageText(message)
        const toolCalls = message.tool_calls ?? []
        const showReasoning =
          !!message.reasoning && (!isStreaming || index === latestReasoningIndex)

        return (
          <div
            key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
            className="flex flex-col gap-3"
          >
            {showReasoning && message.reasoning && (
              <ThinkingBlock reasoning={message.reasoning} isStreaming={streamingThis && !text} />
            )}
            {text && (
              <div className="blade-chat-assistant-text text-[15px] leading-8 text-[hsl(var(--foreground))]">
                <MarkdownContent
                  mode={streamingThis ? "streaming" : "static"}
                  className="blade-chat-prose"
                  sessionId={sessionId}
                >
                  {text}
                </MarkdownContent>
              </div>
            )}
            {toolCalls.length > 0 && (
              <div className="flex flex-col gap-2">
                {toolCalls.map((toolCall) =>
                  formatToolName(toolCall.name) === "Agent" ? (
                    <AgentLoopBlock key={toolCall.id} toolCall={toolCall} />
                  ) : (
                    <ToolCallBlock
                      key={toolCall.id}
                      toolCall={toolCall}
                      answerData={askAnswers?.[toolCall.id]}
                      onAnswer={onAnswer}
                      answered={sessionStatus !== "waiting_for_input"}
                      sessionStatus={sessionStatus}
                      renderer={toolCallRenderer}
                    />
                  ),
                )}
              </div>
            )}
          </div>
        )
      })}
      {isStreaming && !hasAnyContent && <Shimmer className="ml-4">正在生成...</Shimmer>}
    </div>
  )
}
