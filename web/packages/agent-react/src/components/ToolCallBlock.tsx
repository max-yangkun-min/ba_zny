import type { AskUserAnswerData, ToolCallInfo } from "@blade-hq/agent-client"
import { Check, ChevronRight, Loader2, MessageSquareMore, X } from "lucide-react"
import { useState, type ReactNode } from "react"
import { cn } from "../lib/utils"
import { AskUserQuestionBlock, parseAskUserQuestion } from "./AskUserQuestionBlock"
import {
  formatToolArgs,
  formatToolDuration,
  formatToolName,
  formatToolResult,
  getToolDisplayLabel,
  getToolStatusLabel,
  getToolTone,
} from "./display-utils"

/** 接入方自定义渲染器：返回 null 时回落到默认渲染。 */
export type ToolCallRenderer = (info: ToolCallInfo) => ReactNode | null

interface Props {
  toolCall: ToolCallInfo
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  answered?: boolean
  answerData?: AskUserAnswerData
  sessionStatus?: string
  renderer?: ToolCallRenderer
}

/**
 * 极简工具调用块：状态 + 展示名一行，点开后是参数/结果的 <pre> 折叠展示。
 * AskUserQuestion 特殊处理为提问选项卡片。
 */
export function ToolCallBlock({
  toolCall,
  onAnswer,
  answered,
  answerData,
  sessionStatus,
  renderer,
}: Props) {
  const [expanded, setExpanded] = useState(false)
  const normalizedName = formatToolName(toolCall.name)

  if (renderer) {
    const custom = renderer(toolCall)
    if (custom !== null && custom !== undefined) {
      return <>{custom}</>
    }
  }

  // AskUserQuestion：渲染成可作答的提问卡片
  if (normalizedName === "AskUserQuestion") {
    const askData =
      parseAskUserQuestion(typeof toolCall.result === "string" ? toolCall.result : null) ??
      parseAskUserQuestion(buildAskUserPayload(toolCall.arguments))
    const canAnswer =
      toolCall.status === "awaiting_answer" &&
      Boolean(onAnswer)
    if (askData) {
      return (
        <AskUserQuestionBlock
          data={askData}
          answered={
            toolCall.status === "awaiting_answer"
              ? false
              : Boolean(answered) || toolCall.status === "done"
          }
          toolCallId={toolCall.id}
          sessionStatus={sessionStatus ?? ""}
          answerData={answerData}
          onAnswer={canAnswer ? onAnswer : undefined}
        />
      )
    }
    if (toolCall.status === "pending") {
      return (
        <div className="ml-4 flex max-w-lg items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-sm text-[hsl(var(--muted-foreground))]">
          <Loader2 size={14} className="animate-spin" />
          <span>正在准备问题…</span>
        </div>
      )
    }
    return (
      <div className="ml-4 max-w-lg rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 text-sm text-[hsl(var(--foreground))]">
        <div className="font-semibold">选择题内容暂时无法显示</div>
        <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          收到的交互数据不完整。请让智能体重新提问。
        </div>
      </div>
    )
  }

  const tone = getToolTone(toolCall.status)
  const displayName = getToolDisplayLabel(toolCall)
  const toneClass =
    tone === "red"
      ? "border-l-[hsl(var(--muted-foreground)/0.5)]"
      : tone === "amber"
        ? "border-l-amber-400"
        : tone === "blue"
          ? "border-l-blue-500"
          : "border-l-[hsl(var(--primary))]"

  const statusIcon =
    toolCall.status === "pending" ? (
      <Loader2 size={11} className="animate-spin" />
    ) : toolCall.status === "awaiting_answer" ? (
      <MessageSquareMore size={11} />
    ) : toolCall.status === "cancelled" || toolCall.status === "error" ? (
      <X size={11} />
    ) : (
      <Check size={11} />
    )

  const statusTextClass =
    tone === "red"
      ? "text-[hsl(var(--muted-foreground))]"
      : tone === "amber"
        ? "text-amber-300"
        : tone === "blue"
          ? "text-blue-300"
          : "text-[hsl(var(--primary))]"

  return (
    <div className="blade-chat-tool ml-4 text-xs">
      <div className={cn("border-l-[3px] flex items-center gap-2 px-3 py-2", toneClass)}>
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:bg-white/3 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
          aria-expanded={expanded}
        >
          <ChevronRight
            size={11}
            className={cn(
              "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
              expanded && "rotate-90",
            )}
          />
          <span className={cn("flex shrink-0 items-center gap-1 text-[10px]", statusTextClass)}>
            {statusIcon}
            <span>{getToolStatusLabel(toolCall.status)}</span>
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-[hsl(var(--foreground))]">
            {displayName}
          </span>
        </button>
        {typeof toolCall.duration_ms === "number" && toolCall.duration_ms > 0 && (
          <span className="shrink-0 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            {formatToolDuration(toolCall.duration_ms)}
          </span>
        )}
      </div>
      {expanded && (
        <div className="blade-chat-tool-detail ml-4 mt-1 rounded-xl bg-[hsl(var(--card))] px-3 py-3">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            工具
          </div>
          <div className="mb-3 font-mono text-[11px] text-[hsl(var(--foreground))]">
            {normalizedName}
          </div>
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            参数
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-2 font-mono text-[11px] text-[hsl(var(--foreground))]">
            {formatToolArgs(toolCall.arguments)}
          </pre>
          {toolCall.result != null && (
            <>
              <div className="mb-1 mt-3 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                结果
              </div>
              <pre className="max-h-[400px] overflow-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-2 font-mono text-[11px] text-[hsl(var(--foreground))]">
                {formatToolResult(toolCall.result)}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function buildAskUserPayload(argumentsJson: string): string | null {
  try {
    const parsed = JSON.parse(argumentsJson)
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { questions?: unknown }).questions)
    ) {
      return JSON.stringify({ questions: (parsed as { questions: unknown[] }).questions })
    }
  } catch {
    return null
  }
  return null
}
