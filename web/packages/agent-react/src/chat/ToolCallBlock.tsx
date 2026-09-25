import { Check, ChevronRight, Loader2, MessageSquareMore, PanelRightOpen, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import {
  isInternalStatusToolUiCard,
  isWorkflowRunToolName,
} from "@blade-hq/agent-client/internal"
import { isUiMeta } from "./lib/ui-meta"
import { useBladeHost } from "../context"
import { sendToSession } from "./runtime/actions"
import { useChatEnvironment } from "./runtime/environment"
import { cn } from "../lib/utils"
import type { ToolCallInfo } from "@blade-hq/agent-client/internal"
import type { ContentBlock } from "@blade-hq/agent-client/internal"
import { useCurrentChatSessionId, useSessionHandle, useSessionState } from "./runtime/session-source"
import {
  ThinkingBadge,
} from "./ai-elements/reasoning"
import {
  AskUserQuestionBlock,
  type AskUserAnswerData,
  parseAskUserQuestion,
  parseAskUserQuestionError,
} from "./AskUserQuestionBlock"
import {
  extractToolFilePath,
  formatToolFileName,
  formatToolName,
  getToolDisplayLabel,
  getToolStatusLabel,
  getToolTone,
} from "./display-utils"
import { getRenderer } from "./tool-renderers/registry"
import type { ChatViewCustomization } from "./customization"

export function getFilePreviewName(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath
}

function FilePathLink({ filePath, sessionId }: { filePath: string; sessionId?: string }) {
  const currentSessionId = useCurrentChatSessionId()
  const openWorkspaceFile = useBladeHost().openWorkspaceFile
  const resolvedSessionId = sessionId ?? currentSessionId

  const fileName = getFilePreviewName(filePath)
  const displayLabel = formatToolFileName(filePath)

  const handleClick = async () => {
    if (!resolvedSessionId || !openWorkspaceFile) return
    try {
      await openWorkspaceFile({ sessionId: resolvedSessionId, path: filePath, name: fileName })
    } catch {
      // Silently fail -- file may not exist in sandbox
    }
  }

  // 宿主不能预览工作区文件时只显示路径，不给一个点不动的按钮
  if (!openWorkspaceFile) {
    return <span className="min-w-0 truncate font-mono text-[hsl(var(--muted-foreground))]">{displayLabel}</span>
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="flex min-w-0 cursor-pointer items-center gap-1 font-mono text-[hsl(var(--swf-link-text))] hover:underline"
      title={`预览 ${displayLabel}`}
    >
      <span className="truncate">{displayLabel}</span>
    </button>
  )
}

export function ToolFilePreviewAction({
  toolCall,
  sessionId,
  className,
}: {
  toolCall: ToolCallInfo
  sessionId?: string
  className?: string
}) {
  const filePath = extractToolFilePath(toolCall)
  if (!filePath) return null
  return (
    <span className={cn("flex min-w-0", className)}>
      <FilePathLink filePath={filePath} sessionId={sessionId} />
    </span>
  )
}

function isLivePreviewTool(toolName: string): boolean {
  return toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit"
}

interface Props {
  toolCall: ToolCallInfo
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  answered?: boolean
  answerData?: AskUserAnswerData
  sessionId?: string
  sessionStatus?: string
  isActiveQuestion?: boolean
  level?: 1 | 2
  turnBlocks?: ContentBlock[]
  reasoning?: string
  customization?: ChatViewCustomization
}

export function ToolPreviewAction({
  toolCall,
  sessionId: providedSessionId,
  turnBlocks,
  className,
}: {
  toolCall: ToolCallInfo
  sessionId?: string
  turnBlocks?: ContentBlock[]
  className?: string
}) {
  const currentSessionId = useCurrentChatSessionId()
  const openToolPreview = useChatEnvironment().openToolPreview
  const resolvedSessionId = providedSessionId ?? currentSessionId ?? undefined
  const uiMeta = useMemo(() => {
    const block = turnBlocks?.find(
      (item) => item.type === "tool_ui" && item.tool_call_id === toolCall.id && isUiMeta(item.content),
    )
    return block && isUiMeta(block.content) ? block.content : null
  }, [toolCall.id, turnBlocks])
  const displayName = getToolDisplayLabel(toolCall)

  if (
    !openToolPreview ||
    !uiMeta ||
    uiMeta.target !== "preview" ||
    !resolvedSessionId ||
    isInternalStatusToolUiCard(uiMeta)
  ) {
    return null
  }

  const label = uiMeta.title ?? displayName
  return (
    <button
      type="button"
      onClick={() => openToolPreview({ sessionId: resolvedSessionId, toolCall, card: uiMeta, title: label })}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center gap-1 text-[hsl(var(--swf-link-text))] hover:underline",
        className,
      )}
      title={`打开 ${label}`}
    >
      <PanelRightOpen size={12} />
      <span>{label}</span>
    </button>
  )
}

/**
 * 只认工具状态。改这里必须同步 packages/agent-react/src/components/ToolCallBlock.tsx
 * 的同名函数，否则同一份会话在内置页面能点、在 SDK 里点不动。
 *
 * 不要再拿 sessionStatus 兜底。历史投影算错时用 waiting_for_input 补救，
 * 会同时把已经回答过的旧提问重新变成可作答（历史加载不会带回 answerData），
 * 而且会盖住投影层的错误——PR #1597 的 bug 就是这么藏住的。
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

export function ToolCallBlock({
  toolCall,
  onAnswer,
  answered,
  answerData,
  sessionId: providedSessionId,
  sessionStatus,
  isActiveQuestion,
  level = 1,
  turnBlocks,
  reasoning,
  customization,
}: Props) {
  const normalizedName = formatToolName(toolCall.name)
  const shouldAutoExpandWhileStreaming =
    toolCall.status === "pending" && isLivePreviewTool(normalizedName)
  const [expanded, setExpanded] = useState(shouldAutoExpandWhileStreaming)
  const currentSessionId = useCurrentChatSessionId()
  const resolvedSessionId = providedSessionId ?? currentSessionId ?? undefined
  const storedAnswerData = useSessionState(resolvedSessionId, (s) => s.askAnswers[toolCall.id])
  // 会话运行状态取 AgentSession 的实时值(与旧列表里随事件更新的 status 同源)
  const liveSessionStatus = useSessionState(resolvedSessionId, (s) => s.status)
  const session = useSessionHandle(resolvedSessionId)
  // 查看分享会话的人只读：不给作答入口（服务端也会拒绝）
  const isViewer = useSessionState(resolvedSessionId, (s) => s.viewerRole === "viewer")
  // 没有外部作答回调时（开发者视图、侧栏里的提问卡）直接用会话作答
  const answerCallback = useMemo(
    () =>
      session && !isViewer
        ? (answer: string, toolCallId: string, data: AskUserAnswerData) => {
            void sendToSession(session, answer, session.getState().mode ?? undefined, {
              tool_call_id: toolCallId,
              ...data,
            })
          }
        : undefined,
    [isViewer, session],
  )
  useEffect(() => {
    if (shouldAutoExpandWhileStreaming) {
      setExpanded(true)
    }
  }, [shouldAutoExpandWhileStreaming])

  const resolvedSessionStatus = sessionStatus ?? liveSessionStatus ?? undefined
  const resolvedAnswerData = answerData ?? storedAnswerData
  const resolvedAnswered =
    toolCall.status === "awaiting_answer"
      ? false
      : (answered ?? (!!resolvedAnswerData && resolvedSessionStatus !== "waiting_for_input"))
  const resolvedOnAnswer = onAnswer ?? answerCallback
  // 工作流运行:体验由 MessageList 里顶层常驻的「工作流运行块」承载(老 #1841 样式),
  // 这里(执行过程折叠内)不再重复渲染原始工具调用。用原始 name——线上名是
  // workflow__run(LLM 层双下划线拼接),formatToolName 认不出。
  if (isWorkflowRunToolName(toolCall.name)) {
    return null
  }
  // Special rendering for AskUserQuestion
  if (normalizedName === "AskUserQuestion") {
    const askData =
      parseAskUserQuestion(typeof toolCall.result === "string" ? toolCall.result : null) ??
      parseAskUserQuestion(buildAskUserPayload(toolCall.arguments))
    const questionState = resolveAskQuestionState({
      toolStatus: toolCall.status,
      hasAnswerData: Boolean(resolvedAnswerData),
      fallbackAnswered: resolvedAnswered,
      fallbackAwaiting:
        isActiveQuestion === true &&
        (resolvedSessionStatus === "paused" || resolvedSessionStatus === "waiting_for_input"),
    })
    const canAnswer = questionState.awaitingAnswer && Boolean(resolvedOnAnswer)
    // 提问工具优先走 askUserQuestion 渲染器；没配它时才回落到 toolCall 渲染器（后者拿不到作答回调）
    const customQuestion = askData
      ? customization?.renderers?.askUserQuestion?.({
          data: askData,
          answered: questionState.answered,
          toolCallId: toolCall.id,
          sessionStatus: resolvedSessionStatus ?? "",
          answerData: resolvedAnswerData,
          onAnswer: canAnswer ? resolvedOnAnswer : undefined,
        })
      : null
    const customToolCall =
      customQuestion == null && !customization?.renderers?.askUserQuestion
        ? customization?.renderers?.toolCall?.(toolCall)
        : null
    if (customQuestion != null) return <>{customQuestion}</>
    if (customToolCall != null) return <>{customToolCall}</>
    if (askData) {
      const questionBlock = (
        <AskUserQuestionBlock
          data={askData}
          answered={questionState.answered}
          toolCallId={toolCall.id}
          sessionStatus={resolvedSessionStatus ?? ""}
          answerData={resolvedAnswerData}
          onAnswer={canAnswer ? resolvedOnAnswer : undefined}
        />
      )
      if (!reasoning) {
        return questionBlock
      }
      return (
        <div className="flex flex-col gap-1">
          {questionBlock}
          <div className="ml-4">
            <ThinkingBadge reasoning={reasoning} variant="block" />
          </div>
        </div>
      )
    }
    if (toolCall.status === "error") {
      const errorDetail = parseAskUserQuestionError(
        typeof toolCall.result === "string" ? toolCall.result : null,
      )
      return (
        <div part="ask-card" className="blade-chat-ask-card ml-4 max-w-lg rounded-xl border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] p-4 text-sm text-[hsl(var(--foreground))]">
          <div className="font-semibold">这次提问未能生成</div>
          <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            {errorDetail?.message ??
              "提问选项的格式不正确，当前没有等待你回答。请让智能体重新提问。"}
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
    if (toolCall.status === "pending") {
      return (
        <div part="ask-card" className="blade-chat-ask-card ml-4 flex max-w-lg items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-sm text-[hsl(var(--muted-foreground))]">
          <Loader2 size={14} className="animate-spin" />
          <span>正在准备问题…</span>
        </div>
      )
    }
    return (
      <div part="ask-card" className="blade-chat-ask-card ml-4 max-w-lg rounded-xl border border-[hsl(var(--swf-warning)/0.35)] bg-[hsl(var(--swf-warning-soft))] p-4 text-sm text-[hsl(var(--foreground))]">
        <div className="font-semibold">选择题内容暂时无法显示</div>
        <div className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          收到的交互数据不完整或版本不兼容。请重试；若问题持续，请提供交互编号
          <span className="ml-1 font-mono">{toolCall.id}</span>。
        </div>
      </div>
    )
  }

  const customToolCall = customization?.renderers?.toolCall?.(toolCall)
  if (customToolCall != null) return <>{customToolCall}</>

  const tone = getToolTone(toolCall.status)
  const displayName = getToolDisplayLabel(toolCall)
  const Renderer = customization?.renderers?.tool?.[normalizedName] ?? getRenderer(normalizedName)
  const indentClass = level === 2 ? "ml-3" : ""

  const statusIcon =
    toolCall.status === "pending" ? (
      <Loader2 size={12} className="animate-spin" />
    ) : toolCall.status === "awaiting_answer" ? (
      <MessageSquareMore size={12} />
    ) : toolCall.status === "cancelled" || toolCall.status === "error" ? (
      <X size={12} />
    ) : (
      <Check size={12} />
    )

  const statusTextClass =
    tone === "failed"
      ? "text-[hsl(var(--swf-danger))]"
      : tone === "awaiting"
        ? "text-[hsl(var(--swf-warning))]"
        : tone === "running"
          ? "text-[hsl(var(--muted-foreground))]"
          : "text-[hsl(var(--primary))]"

  return (
    <div
      // 子智能体（Agent）这一行是「派出去的任务」，跟普通工具行分开标注
      part={normalizedName === "Agent" ? "agent-loop" : "tool-row"}
      className={cn(
        normalizedName === "Agent" ? "blade-chat-agent-loop" : "blade-chat-tool-row",
        indentClass,
        "text-xs",
        customization?.classNames?.toolCall,
      )}
    >
      <div className="flex items-center gap-2 min-h-7 pr-3 leading-5">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:bg-[hsl(var(--swf-fill-light))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
          aria-expanded={expanded}
        >
          <ChevronRight
            size={12}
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
            {toolCall.status === "error" ? "（待重试）" : ""}
          </span>
        </button>
        {reasoning ? <ThinkingBadge reasoning={reasoning} variant="block" /> : null}
        {typeof toolCall.duration_ms === "number" && toolCall.duration_ms > 0 && (
          <span className="shrink-0 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            {formatToolDuration(toolCall.duration_ms)}
          </span>
        )}
        <ToolPreviewAction
          toolCall={toolCall}
          sessionId={resolvedSessionId}
          turnBlocks={turnBlocks}
        />
      </div>
      {expanded && (
        <div className="ml-4 mt-1 rounded-xl bg-[hsl(var(--card))] px-3 py-3">
          {Renderer ? (
            <Renderer toolCall={toolCall} sessionId={resolvedSessionId} />
          ) : (
            <>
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
                {formatArgs(toolCall.arguments)}
              </pre>
              {toolCall.result != null && (
                <>
                  <div className="mb-1 mt-3 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                    结果
                  </div>
                  <pre
                    className={cn(
                      "max-h-[400px] overflow-auto whitespace-pre-wrap rounded-md p-2 font-mono text-[11px]",
                      "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]",
                    )}
                  >
                    {typeof toolCall.result === "string"
                      ? toolCall.result
                      : JSON.stringify(toolCall.result, null, 2)}
                  </pre>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}




function formatToolDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = Math.round(seconds % 60)
  return remainingSeconds > 0 ? `${minutes}m${remainingSeconds}s` : `${minutes}m`
}

function formatArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

function buildAskUserPayload(argumentsJson: string): string | null {
  try {
    const parsed = JSON.parse(argumentsJson)
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { questions?: unknown }).questions)) {
      return JSON.stringify({ questions: (parsed as { questions: unknown[] }).questions })
    }
  } catch {
    return null
  }
  return null
}
