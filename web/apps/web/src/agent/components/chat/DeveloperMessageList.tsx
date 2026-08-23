import { ChevronDown, Code2, Loader2 } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type SyntheticEvent } from "react"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { CompactionCard } from "./CompactionCard"
import { ContextCard } from "./ContextCard"
import { ToolCallBlock } from "./ToolCallBlock"
import type { CompactionInfo, ToolCallInfo } from "../../schemas/message"
import type { ContentBlock, TurnProjection } from "../../schemas/projection"
import { useChatStore } from "../../stores/chat-store"
import { contextProjectionData } from "@blade-hq/agent-client"
import {
  getPayload,
  listPayloads,
  type PayloadDetail,
  type PayloadMessage,
  type PayloadSummary,
} from "../../api/payload-logs"

const BLOCK_LABELS: Record<ContentBlock["type"], string> = {
  text: "文本",
  thinking: "思考",
  tool_use: "工具调用",
  tool_result: "工具结果",
  tool_ui: "工具界面",
  tool_bridge: "工具桥接",
  system_notification: "系统通知",
  mode_change: "模式变化",
  plan_status: "计划状态",
  ask_user_answer: "用户回答",
}

const MAX_DEVELOPER_PREVIEW_CHARS = 32 * 1024

export function formatDeveloperContent(content: unknown): string {
  if (typeof content === "string") return content
  if (content == null) return ""
  try {
    return JSON.stringify(content, null, 2)
  } catch {
    return String(content)
  }
}

export function getDeveloperBlockLabel(type: ContentBlock["type"]): string {
  return BLOCK_LABELS[type] ?? type
}

function hasDeveloperContent(content: unknown): boolean {
  return content != null && !(typeof content === "string" && content.length === 0)
}

function developerContentPreview(content: unknown): { text: string; truncated: boolean } {
  if (typeof content === "string") {
    return content.length > MAX_DEVELOPER_PREVIEW_CHARS
      ? {
          text: `${content.slice(0, MAX_DEVELOPER_PREVIEW_CHARS)}\n…（内容较长，点击“查看完整”加载全文）`,
          truncated: true,
        }
      : { text: content, truncated: false }
  }
  if (content == null) return { text: "", truncated: false }
  if (Array.isArray(content)) return { text: `结构化数组（${content.length} 项）`, truncated: true }
  if (typeof content === "object") {
    return { text: `结构化内容（${Object.keys(content).length} 个字段）`, truncated: true }
  }
  return { text: String(content), truncated: false }
}

function DeveloperContent({ content, className }: { content: unknown; className: string }) {
  const preview = developerContentPreview(content)
  const [expanded, setExpanded] = useState(false)
  const showFull = !preview.truncated || expanded
  const visibleContent = showFull ? formatDeveloperContent(content) : preview.text

  return (
    <>
      <pre className={className}>{visibleContent}</pre>
      {preview.truncated && !showFull ? (
        <div className="border-t border-[hsl(var(--border)/0.7)] px-2.5 py-2">
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--muted))]"
          >
            查看完整
          </button>
        </div>
      ) : null}
    </>
  )
}

function toolCallFromProjection(toolCall: TurnProjection["tool_calls"][number]): ToolCallInfo {
  return {
    id: toolCall.id,
    name: toolCall.tool_name,
    display_name: toolCall.display_name,
    arguments: toolCall.arguments,
    result: toolCall.result,
    status:
      toolCall.status === "pending" ||
      toolCall.status === "awaiting_answer" ||
      toolCall.status === "done" ||
      toolCall.status === "error" ||
      toolCall.status === "cancelled"
        ? toolCall.status
        : "pending",
    duration_ms: toolCall.duration_ms,
    pending_question_ref: toolCall.pending_question_ref,
  }
}

function turnRoleLabel(turn: TurnProjection) {
  if (turn.role === "user") return "用户"
  if (turn.role === "system") return "系统"
  return turn.loop_id === "root" ? "助手" : `助手 · ${turn.loop_id}`
}

function turnStatusLabel(status: TurnProjection["status"]) {
  if (status === "streaming") return "生成中"
  if (status === "completed") return "已完成"
  if (status === "failed") return "失败"
  if (status === "interrupted") return "已中断"
  return "已暂停"
}

function DeveloperBlock({ block }: { block: ContentBlock }) {
  return (
    <details
      open={block.type === "text" || block.type === "thinking"}
      className="overflow-hidden rounded-md border border-[hsl(var(--border)/0.7)] bg-[hsl(var(--background)/0.6)]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 text-[11px] text-[hsl(var(--muted-foreground))] [&::-webkit-details-marker]:hidden">
        <ChevronDown size={12} className="transition-transform group-open:rotate-180" aria-hidden="true" />
        <span className="font-medium text-[hsl(var(--foreground))]">
          {getDeveloperBlockLabel(block.type)}
        </span>
        {block.tool_name ? <span className="font-mono">{block.tool_name}</span> : null}
        {block.tool_call_id ? <span className="font-mono opacity-70">#{block.tool_call_id.slice(0, 8)}</span> : null}
      </summary>
      {hasDeveloperContent(block.content) ? (
        <DeveloperContent
          content={block.content}
          className="max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-[hsl(var(--border)/0.7)] px-2.5 py-2 font-mono text-[11px] leading-5 text-[hsl(var(--muted-foreground))]"
        />
      ) : null}
    </details>
  )
}

function DeveloperTurn({
  turn,
  isViewer,
  sessionId,
  sessionStatus,
  onAnswer,
}: {
  turn: TurnProjection
  isViewer: boolean
  sessionId: string
  sessionStatus?: string
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
}) {
  const context = turn.kind === "context" ? contextProjectionData(turn) : null
  const compaction: CompactionInfo | null =
    turn.kind === "compaction" && turn.compaction_id
      ? {
          compaction_id: turn.compaction_id,
          summary_preview: turn.summary_preview,
          summary_full: turn.summary_full,
          archived_count: turn.archived_count,
          archived_files: turn.archived_files,
          archived_tool_calls: turn.archived_tool_calls,
          tokens_before: turn.tokens_before,
          tokens_after: turn.tokens_after,
          saved_ratio: turn.saved_ratio,
          trigger: turn.trigger,
          failure_reason: turn.failure_reason,
          fallback_applied: turn.fallback_applied,
        }
      : null
  return (
    <article className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.55)]">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[hsl(var(--border))] px-3 py-2 text-[11px]">
        <Code2 size={13} className="text-[hsl(var(--primary))]" aria-hidden="true" />
        <span className="font-semibold text-[hsl(var(--foreground))]">{turnRoleLabel(turn)}</span>
        <span className="font-mono text-[hsl(var(--muted-foreground))]">投影序号 {turn.sequence}</span>
        <span className="text-[hsl(var(--muted-foreground))]">{turnStatusLabel(turn.status)}</span>
        {turn.model ? <span className="font-mono text-[hsl(var(--muted-foreground))]">{turn.model}</span> : null}
        {turn.usage ? (
          <span className="font-mono text-[hsl(var(--muted-foreground))]">
            {formatUsage(turn.usage)}
          </span>
        ) : null}
        <span className="ml-auto font-mono text-[hsl(var(--muted-foreground))]">{turn.turn_id.slice(0, 10)}</span>
      </header>
      <div className="space-y-2 p-3">
        {context ? <ContextCard context={context} /> : null}
        {compaction ? <CompactionCard sessionId={sessionId} compaction={compaction} status={turn.status} /> : null}
        {turn.blocks.map((block, index) => (
          <DeveloperBlock key={`${turn.turn_id}-block-${index}`} block={block} />
        ))}
        {turn.tool_calls.map((toolCall) => (
          <div key={`${turn.turn_id}-tool-${toolCall.id}`} className="rounded-md border border-[hsl(var(--border)/0.7)] px-2.5 py-1">
            <ToolCallBlock
              toolCall={toolCallFromProjection(toolCall)}
              sessionId={sessionId}
              sessionStatus={sessionStatus}
              onAnswer={isViewer ? undefined : onAnswer}
              turnBlocks={turn.blocks}
            />
          </div>
        ))}
        {!context && !compaction && turn.blocks.length === 0 && turn.tool_calls.length === 0 ? (
          <div className="text-xs text-[hsl(var(--muted-foreground))]">这一轮没有可展示的块。</div>
        ) : null}
      </div>
    </article>
  )
}

function formatUsage(usage: Record<string, unknown>) {
  const prompt = usage.prompt_tokens ?? usage.input_tokens
  const completion = usage.completion_tokens ?? usage.output_tokens
  if (typeof prompt === "number" || typeof completion === "number") {
    return `tokens ${typeof prompt === "number" ? prompt : "?"}/${typeof completion === "number" ? completion : "?"}`
  }
  return "有用量"
}

function PromptMessage({ message }: { message: PayloadMessage }) {
  const toolCalls = message.tool_calls ?? []
  return (
    <details open={message.role === "system"} className="overflow-hidden rounded-md border border-[hsl(var(--primary)/0.25)] bg-[hsl(var(--background)/0.65)]">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-1.5 text-[11px] [&::-webkit-details-marker]:hidden">
        <ChevronDown size={12} aria-hidden="true" />
        <span className="font-semibold text-[hsl(var(--primary))]">{message.role ?? "unknown"}</span>
        {message.name ? <span className="font-mono text-[hsl(var(--muted-foreground))]">{message.name}</span> : null}
        {message.tool_call_id ? <span className="font-mono text-[hsl(var(--muted-foreground))]">#{message.tool_call_id.slice(0, 8)}</span> : null}
        {toolCalls.length > 0 ? <span className="text-[hsl(var(--muted-foreground))]">{toolCalls.length} 个工具调用</span> : null}
      </summary>
      {hasDeveloperContent(message.content) ? (
        <DeveloperContent
          content={message.content}
          className="max-h-96 overflow-auto whitespace-pre-wrap break-words border-t border-[hsl(var(--primary)/0.2)] px-2.5 py-2 font-mono text-[11px] leading-5 text-[hsl(var(--muted-foreground))]"
        />
      ) : null}
      {toolCalls.map((toolCall, index) => (
        <DeveloperContent
          key={`${toolCall.id ?? "tool"}-${index}`}
          content={toolCall}
          className="max-h-72 overflow-auto whitespace-pre-wrap break-words border-t border-[hsl(var(--primary)/0.2)] px-2.5 py-2 font-mono text-[11px] leading-5 text-[hsl(var(--muted-foreground))]"
        />
      ))}
    </details>
  )
}

function PromptPayload({ sessionId, payload }: { sessionId: string; payload: PayloadSummary }) {
  const [detail, setDetail] = useState<PayloadDetail | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [readError, setReadError] = useState(false)
  const loadDetail = useCallback(async () => {
    if (detail || isLoading) return
    setIsLoading(true)
    setReadError(false)
    try {
      setDetail(await getPayload(sessionId, payload.id))
    } catch {
      setReadError(true)
    } finally {
      setIsLoading(false)
    }
  }, [detail, isLoading, payload.id, sessionId])
  const handleToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    if (event.currentTarget.open) void loadDetail()
  }
  const messages = detail?.request_body.messages ?? []
  return (
    <details
      onToggle={handleToggle}
      className="rounded-xl border border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.04)]"
    >
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 border-b border-[hsl(var(--primary)/0.25)] px-3 py-2 text-[11px] [&::-webkit-details-marker]:hidden">
        <ChevronDown size={12} aria-hidden="true" />
        <span className="font-semibold text-[hsl(var(--primary))]">模型请求快照</span>
        <span className="text-[hsl(var(--muted-foreground))]">循环：{payload.loop_name}</span>
        <span className="font-mono text-[hsl(var(--muted-foreground))]">存储序号 #{payload.seq}</span>
        <span className="font-mono text-[hsl(var(--muted-foreground))]">{payload.model}</span>
        <span className="text-[hsl(var(--muted-foreground))]">
          {detail ? messages.length : payload.message_count != null ? payload.message_count : "展开查看提示词块"}
        </span>
        <span className="ml-auto font-mono text-[hsl(var(--muted-foreground))]">{payload.id.slice(0, 10)}</span>
      </summary>
      <div className="space-y-2 p-3">
        {isLoading ? <div className="text-xs text-[hsl(var(--muted-foreground))]">正在读取完整 payload…</div> : null}
        {readError ? <div className="text-xs text-[hsl(var(--swf-danger))]">读取完整 payload 失败，请重新展开重试。</div> : null}
        {detail && (messages.length > 0 ? messages.map((message, index) => <PromptMessage key={`${payload.id}-${index}`} message={message} />) : <div className="text-xs text-[hsl(var(--muted-foreground))]">请求没有消息块。</div>)}
      </div>
    </details>
  )
}

const PAYLOAD_RETRY_DELAYS = [0, 180, 500, 1000] as const

function usePayloadSnapshots(
  sessionId: string,
  isViewer: boolean,
  isStreaming: boolean,
  acceptedRunVersion: number,
) {
  const [payloads, setPayloads] = useState<PayloadSummary[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [readError, setReadError] = useState(false)
  const previousSessionRef = useRef(sessionId)
  const previousStreamingRef = useRef<boolean | null>(null)
  const previousAcceptedRunVersionRef = useRef(acceptedRunVersion)
  const acceptedRunVersionBeforeRender = previousAcceptedRunVersionRef.current
  previousAcceptedRunVersionRef.current = acceptedRunVersion
  const streamStartAcceptedRunRef = useRef(acceptedRunVersion)
  const lastPayloadRevisionRef = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const wasStreaming = previousStreamingRef.current === true
    const retryAfterCompletion =
      previousSessionRef.current === sessionId &&
      wasStreaming &&
      !isStreaming &&
      acceptedRunVersion > streamStartAcceptedRunRef.current
    const baselineRevision = lastPayloadRevisionRef.current ?? ""
    if (isStreaming && !wasStreaming) {
      streamStartAcceptedRunRef.current = acceptedRunVersionBeforeRender
    }
    previousSessionRef.current = sessionId
    previousStreamingRef.current = isStreaming
    if (isViewer) {
      setPayloads([])
      setIsLoading(false)
      setReadError(false)
      return () => {
        cancelled = true
      }
    }

    setIsLoading(true)
    const retryDelays = retryAfterCompletion ? PAYLOAD_RETRY_DELAYS : [0]
    const load = async () => {
      let succeeded = false
      let observedRevisionChange = !retryAfterCompletion
      for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
        const delay = retryDelays[attempt] ?? 0
        if (delay > 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, delay))
        }
        if (cancelled) return
        try {
          const summaries = await listPayloads(sessionId, { includeCounts: false })
          if (cancelled) return
          const revision = summaries.map((summary) => `${summary.id}:${summary.seq}`).join("|")
          if (retryAfterCompletion && revision !== baselineRevision) {
            observedRevisionChange = true
          }
          lastPayloadRevisionRef.current = revision
          setPayloads(summaries)
          setReadError(false)
          succeeded = true
        } catch {
          // Preserve the last successful snapshot across transient failures.
        }
      }
      if (!cancelled) {
        setIsLoading(false)
        setReadError(!succeeded || !observedRevisionChange)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [acceptedRunVersion, acceptedRunVersionBeforeRender, isStreaming, isViewer, sessionId])

  return { payloads, isLoading, readError }
}

function useDeveloperScroll(turns: TurnProjection[], payloads: PayloadSummary[]) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const followBottomRef = useRef(true)

  useLayoutEffect(() => {
    // The turns and payloads arrays are immutable store/state revisions. Using
    // their identity avoids serializing potentially multi-megabyte content.
    if ((!turns.length && !payloads.length) || !scrollRef.current || !followBottomRef.current) return
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [payloads, turns])

  const handleScroll = useCallback(() => {
    const element = scrollRef.current
    if (!element) return
    followBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120
  }, [])

  return { scrollRef, handleScroll }
}

export function DeveloperMessageList({
  sessionId,
  turns,
  isViewer,
  isLoadingHistory,
  isStreaming,
  acceptedRunVersion,
  sessionStatus,
  onAnswer,
}: {
  sessionId: string
  turns: TurnProjection[]
  isViewer: boolean
  isLoadingHistory: boolean
  isStreaming?: boolean
  acceptedRunVersion: number
  sessionStatus?: string
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
}) {
  const askAnswers = useChatStore((state) => state.askAnswers[sessionId])
  const { payloads, isLoading: payloadsLoading, readError: payloadsReadError } = usePayloadSnapshots(
    sessionId,
    isViewer,
    Boolean(isStreaming),
    acceptedRunVersion,
  )
  const { scrollRef, handleScroll } = useDeveloperScroll(turns, payloads)

  return (
    <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 sm:px-8">
      <div className="mx-auto w-full max-w-4xl space-y-3">
        <div className="rounded-lg border border-[hsl(var(--primary)/0.3)] bg-[hsl(var(--primary)/0.05)] px-3 py-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          开发者模式显示 payload 日志中的真实模型请求快照，并补充会话投影时间线。日志按每个循环保留最新快照；折叠项不会改变发送给模型的内容。
        </div>
        {payloadsLoading ? <div className="text-xs text-[hsl(var(--muted-foreground))]">正在读取模型请求…</div> : null}
        {payloads.map((payload) => <PromptPayload key={payload.id} sessionId={sessionId} payload={payload} />)}
        {(payloadsReadError || payloads.length === 0) && !payloadsLoading && !isViewer ? (
          <div className="rounded-lg border border-dashed border-[hsl(var(--border))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
            {payloadsReadError && payloads.length > 0
              ? "最近一次 payload 刷新失败，当前仍显示上次成功的快照。"
              : payloadsReadError
                ? "读取 payload 日志失败，下面仍展示实时投影块。"
              : "当前没有可读取的 payload 日志，下面仍展示实时投影块。"}
          </div>
        ) : null}
        {turns.length === 0 ? (
          <div className="grid min-h-[240px] place-items-center text-sm text-[hsl(var(--muted-foreground))]">
            {isLoadingHistory ? "正在加载消息…" : "开始新的对话吧"}
          </div>
        ) : (
          turns.map((turn) => (
            <DeveloperTurn
              key={turn.turn_id}
              turn={turn}
              sessionId={sessionId}
              isViewer={isViewer}
              sessionStatus={sessionStatus}
              onAnswer={(answer, toolCallId, answerData) => {
                if (askAnswers?.[toolCallId]) return
                onAnswer?.(answer, toolCallId, answerData)
              }}
            />
          ))
        )}
        {isStreaming ? (
          <output className="flex items-center gap-2 px-1 text-xs text-[hsl(var(--muted-foreground))]">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            正在生成中…
          </output>
        ) : null}
      </div>
    </div>
  )
}
