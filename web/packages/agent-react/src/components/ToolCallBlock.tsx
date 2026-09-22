import type { AskUserAnswerData, ToolCallInfo } from "@blade-hq/agent-client"
import { Check, ChevronRight, Loader2, MessageSquareMore, X } from "lucide-react"
import { useState, type ReactNode } from "react"
import { cn } from "../lib/utils"
import type { ChatViewClassNames, ChatViewRenderers } from "./ChatSurface"
import {
  AskUserQuestionBlock,
  parseAskUserQuestion,
  parseAskUserQuestionError,
} from "./AskUserQuestionBlock"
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
  isActiveQuestion?: boolean
  /** 各可见区块的 className 落点；键与元素上的 `blade-chat-*` 锚点一一对应。 */
  classNames?: ChatViewClassNames
  /** 区块级渲染器；返回 null 走默认渲染。 */
  renderers?: ChatViewRenderers
}

/**
 * 判断提问卡片该等待作答还是展示成已作答，只认工具状态。
 * 与 apps/web 的 ToolCallBlock 里同名函数保持一致：两处算出不同结果时，
 * 同一份会话在内置页面能点、在 SDK 里点不动。
 *
 * 不要再拿 sessionStatus 兜底。历史投影算错时用 waiting_for_input 补救，
 * 会同时把已经回答过的旧提问重新变成可作答（历史加载不会带回 answerData），
 * 而且会盖住投影层的错误——这个 bug 就是这么藏住的。
 */
export function resolveAskQuestionState({
  toolStatus,
  hasAnswerData,
  fallbackAnswered,
  fallbackAwaiting,
}: {
  toolStatus: ToolCallInfo["status"]
  hasAnswerData: boolean
  fallbackAnswered?: boolean
  fallbackAwaiting?: boolean
}) {
  const awaitingAnswer = !hasAnswerData && (
    toolStatus === "awaiting_answer" ||
    (toolStatus === "pending" && fallbackAwaiting === true)
  )
  return {
    awaitingAnswer,
    answered:
      hasAnswerData ||
      (!awaitingAnswer &&
        (Boolean(fallbackAnswered) ||
          toolStatus === "done" ||
          toolStatus === "cancelled" ||
          toolStatus === "error")),
  }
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
  isActiveQuestion,
  classNames,
  renderers,
}: Props) {
  const [expanded, setExpanded] = useState(false)
  const normalizedName = formatToolName(toolCall.name)

  // 提问卡：专属渲染器优先。两个渲染器都配了时，通用的 toolCall 不能先把提问吞掉
  // ——它拿不到作答回调，接入方会看到一张点不动的卡片。
  // 没配 askUserQuestion 时仍走通用 toolCall：那是这个口子存在之前接入方唯一的入口，
  // 不能因为新增了专属回调就把提问从他们手里收走。
  const customQuestion = normalizedName === "AskUserQuestion" ? renderers?.askUserQuestion : undefined
  const customToolCall =
    normalizedName === "AskUserQuestion" && customQuestion ? null : renderers?.toolCall?.(toolCall)
  if (customToolCall !== null && customToolCall !== undefined) {
    return <>{customToolCall}</>
  }

  // AskUserQuestion：渲染成可作答的提问卡片
  if (normalizedName === "AskUserQuestion") {
    const askData =
      parseAskUserQuestion(typeof toolCall.result === "string" ? toolCall.result : null) ??
      parseAskUserQuestion(buildAskUserPayload(toolCall.arguments))
    const questionState = resolveAskQuestionState({
      toolStatus: toolCall.status,
      hasAnswerData: Boolean(answerData),
      fallbackAnswered: answered,
      fallbackAwaiting:
        isActiveQuestion === true &&
        (sessionStatus === "paused" || sessionStatus === "waiting_for_input"),
    })
    const canAnswer = questionState.awaitingAnswer && Boolean(onAnswer)
    if (askData) {
      const answerProps = {
        data: askData,
        answered: questionState.answered,
        toolCallId: toolCall.id,
        sessionStatus: sessionStatus ?? "",
        answerData,
        onAnswer: canAnswer ? onAnswer : undefined,
      }
      const customAsk = customQuestion?.(answerProps)
      if (customAsk !== null && customAsk !== undefined) {
        return <>{customAsk}</>
      }
      return (
        <AskUserQuestionBlock
          {...answerProps}
          className={classNames?.askCard}
          optionClassName={classNames?.askOption}
        />
      )
    }
    // 提问卡的加载态与出错态也是"提问卡"：锚点、part 与槽位保持一致，
    // 否则接入方在提问还没就绪时看到的是一张没被定制过的卡（review 指出）。
    if (toolCall.status === "pending") {
      return (
        <div
          part="ask-card"
          className={cn(
            "blade-chat-ask-card ml-4 flex max-w-lg items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-sm text-[hsl(var(--muted-foreground))]",
            classNames?.askCard,
          )}
        >
          <Loader2 size={14} className="animate-spin" />
          <span>正在准备问题…</span>
        </div>
      )
    }
    const errorDetail = parseAskUserQuestionError(
      typeof toolCall.result === "string" ? toolCall.result : null,
    )
    return (
      <div
        part="ask-card"
        className={cn(
          "blade-chat-ask-card ml-4 max-w-lg rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 text-sm text-[hsl(var(--foreground))]",
          classNames?.askCard,
        )}
      >
        <div className="font-semibold">选择题内容暂时无法显示</div>
        <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          {errorDetail?.message ?? "收到的交互数据不完整。请让智能体重新提问。"}
        </div>
        {errorDetail?.detail ? (
          <details className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
            <summary className="cursor-pointer">查看具体原因</summary>
            <div className="mt-1 break-words font-mono">{errorDetail.detail}</div>
          </details>
        ) : null}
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
    <div className="ml-4 text-xs">
      <div className={cn("border-l-[3px] flex items-center gap-2 min-h-7 px-3 leading-5", toneClass)}>
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:bg-white/3 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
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
        <div className="ml-4 mt-1 rounded-xl bg-[hsl(var(--card))] px-3 py-3">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            工具
          </div>
          <div className="mb-3 font-mono text-[11px] text-[hsl(var(--foreground))]">
            {normalizedName}
          </div>
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            参数
          </div>
          <pre className="overflow-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-2 font-mono text-[11px] text-[hsl(var(--foreground))]">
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
