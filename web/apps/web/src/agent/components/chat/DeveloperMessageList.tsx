import { ChatLoadingIndicator, isPreparingReply } from "@blade-hq/agent-react/internal"
import { buildCitationsFromToolCalls, type CitationEntry, BackgroundWakeNotice } from "@blade-hq/agent-react/internal"
import { getTextContent, getImageParts, getFileParts, messageContentFromTurn, isBackgroundWakeMessage, parentForkToolCallIdFromTurn } from "@blade-hq/agent-client/internal"
import {
  ArrowDown,
  Bot,
  Brain,
  CircleHelp,
  ClipboardList,
  FileText,
  FolderOpen,
  Globe2,
  Layers3,
  MessageSquare,
  Pencil,
  Search,
  Terminal,
  Wrench,
  HelpCircle,
} from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTypewriterReveal } from "@blade-hq/agent-react/internal"
import { AgentTaskCard, type AgentTaskStatus } from "./AgentTaskCard"
import { contextProjectionData, getContextDisplayState, getContextGroupDisplayState, groupAdjacentContextRuns, isHiddenInternalMessage, type ResultFeedback as SavedResultFeedback } from "@blade-hq/agent-client/internal"
import type { AskUserAnswerData } from "@blade-hq/agent-react/internal"
import { AskUserQuestionBlock, parseAskUserQuestion } from "@blade-hq/agent-react/internal"
import { MarkdownContent } from "@/agent/chat-host/markdown-environment"
import { UserMessageBubble } from "@blade-hq/agent-react/internal"
import type { ToolCallInfo } from "../../schemas/message"
import type { ContentBlock, PostChatFollowup, TurnProjection } from "../../schemas/projection"
import { useSessionState } from "../../runtime/use-agent-session"
import { extractToolFilePath, extractToolFilePaths, formatToolName, getToolDescription } from "@blade-hq/agent-react/internal"
import { ToolFilePreviewAction, ToolPreviewAction } from "@blade-hq/agent-react/internal"
import { PostChatFollowupBlock } from "@blade-hq/agent-react/internal"
import { CompactionCard } from "@blade-hq/agent-react/internal"
import { TurnNavRail, turnLocateChannel, useTurnLocateRequest, type TurnNavItem } from "@blade-hq/agent-react/internal"
import { contentPreview } from "../../lib/chat"
import { MANUAL_SCROLL_TOLERANCE_PX } from "@blade-hq/agent-react/internal"
import {
  buildDeveloperRowIndex,
  filterDeveloperRows,
  openAncestorDetails,
  type DeveloperRow,
} from "./developer-row-filter"
import { LatencyWaterfall } from "./latency-waterfall"
import {
  compactionRecordId,
  inputRecordId,
  modelRecordId,
  toolRecordId,
  type WaterfallRecord,
} from "./latency-waterfall/records"

function rowListRecordId(row: DeveloperRow): string {
  const turn = row.turn
  if (!turn) return ""
  if (turn.kind === "context") return inputRecordId(turn.turn_id)
  if (turn.kind === "compaction") return compactionRecordId(turn.turn_id)
  if (turn.role === "assistant") return modelRecordId(turn.turn_id)
  return inputRecordId(turn.turn_id)
}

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
  plan_update: "计划更新",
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

function developerContentPreview(content: unknown): { text: string; truncated: boolean } {
  const full = formatDeveloperContent(content)
  if (full.length <= MAX_DEVELOPER_PREVIEW_CHARS) return { text: full, truncated: false }
  return {
    text: `${full.slice(0, MAX_DEVELOPER_PREVIEW_CHARS)}\n…（内容较长，点击“查看完整”加载全文）`,
    truncated: true,
  }
}

function eventContentPreview(content: unknown, fallback: string): string {
  const preview = formatDeveloperContent(content).replace(/\s+/g, " ").trim()
  return preview || fallback
}

function DeveloperContent({ content, className }: { content: unknown; className?: string }) {
  const preview = developerContentPreview(content)
  const [expanded, setExpanded] = useState(false)
  const visibleContent = expanded || !preview.truncated ? formatDeveloperContent(content) : preview.text
  return (
    <>
      <pre className={className}>{visibleContent}</pre>
      {preview.truncated && !expanded ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="mt-2 text-xs text-[hsl(var(--muted-foreground))] underline underline-offset-2 hover:text-[hsl(var(--foreground))]"
        >
          查看完整
        </button>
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
    evidence: toolCall.evidence,
  }
}

function toolCallFromBlock(block: ContentBlock): ToolCallInfo {
  return {
    id: block.tool_call_id ?? "tool",
    name: block.tool_name ?? "tool",
    arguments: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? {}),
    result: null,
    status: "pending",
  }
}
function iconForTool(name: string) {
  const normalized = formatToolName(name)
  if (normalized === "Bash" || normalized === "BgBash") return Terminal
  if (normalized === "Read" || normalized === "ReadSkill") return FileText
  if (normalized === "Write" || normalized === "Edit" || normalized === "MultiEdit") return Pencil
  if (normalized === "Ls" || normalized === "Glob") return FolderOpen
  if (normalized === "Grep" || normalized === "search_skills") return Search
  if (normalized === "WebSearch" || normalized === "WebFetch") return Globe2
  if (normalized === "Agent") return Bot
  if (normalized === "AskUserQuestion") return CircleHelp
  if (normalized === "UpdatePlan" || normalized === "FinishTask") return ClipboardList
  return Wrench
}

function formatArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

function ToolEvent({
  toolCall,
  sessionId,
  turnBlocks,
}: {
  toolCall: ToolCallInfo
  sessionId: string
  turnBlocks: ContentBlock[]
}) {
  const filePath = extractToolFilePath(toolCall)
  const failed = toolCall.status === "error" || toolCall.status === "cancelled"
  return (
    <div className="max-w-4xl text-xs text-[hsl(var(--muted-foreground))]">
      <div className="mb-1 font-medium text-[hsl(var(--foreground))]">参数</div>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono">{formatArgs(toolCall.arguments)}</pre>
      {toolCall.result != null ? (
        <>
          <div className="mb-1 mt-3 font-medium text-[hsl(var(--foreground))]">结果</div>
          <pre className={failed ? "max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-[hsl(var(--destructive))]" : "max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono"}>
            {typeof toolCall.result === "string" ? toolCall.result : JSON.stringify(toolCall.result, null, 2)}
          </pre>
        </>
      ) : null}
      <div className="mt-2 flex items-center gap-3">
        {filePath ? <ToolFilePreviewAction toolCall={toolCall} sessionId={sessionId} /> : null}
        <ToolPreviewAction toolCall={toolCall} sessionId={sessionId} turnBlocks={turnBlocks} />
      </div>
    </div>
  )
}

function contextKindLabel(kind: string): string {
  if (kind === "skill-catalog") return "available_skills"
  return kind.replace(/-/g, "_")
}

function ContextEvent({ turn, showRawContext }: { turn: TurnProjection; showRawContext: boolean }) {
  const [open, setOpen] = useState(false)
  const context = contextProjectionData(turn)
  if (!context) return null
  const display = getContextDisplayState(context)
  const content = showRawContext ? (turn.context_content ?? display.detail) : display.detail
  const Icon = context.context_kind === "skill-catalog" ? ClipboardList : FileText
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      data-list-record-id={inputRecordId(turn.turn_id)}
      className="group py-1 scroll-mt-4"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm leading-6 [&::-webkit-details-marker]:hidden">
        <Icon size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
        <span className="min-w-0 truncate text-[hsl(var(--foreground))]">{display.title}</span>
        <span className="min-w-0 shrink truncate text-xs text-[hsl(var(--muted-foreground))]">· {contextKindLabel(context.context_kind)}</span>
      </summary>
      <div className="ml-6 mt-1.5 max-h-[32rem] overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 text-[hsl(var(--muted-foreground))]">
        <DeveloperContent content={content} />
      </div>
    </details>
  )
}

function ContextGroup({ turns, showRawContext }: { turns: TurnProjection[]; showRawContext: boolean }) {
  const [open, setOpen] = useState(false)
  const contexts = turns.map(contextProjectionData).filter((item) => item !== null)
  if (contexts.length === 0) return null
  const group = getContextGroupDisplayState(contexts)
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group py-1.5">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm leading-6 [&::-webkit-details-marker]:hidden">
        <Layers3 size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
        <span className="shrink-0 text-[hsl(var(--foreground))]">
          上下文注入{group.count > 1 ? ` · ${group.count} 项` : ""}
        </span>
        <span className="min-w-0 truncate text-xs text-[hsl(var(--muted-foreground))]">
          {group.count > 1 ? group.summary : contextKindLabel(contexts[0].context_kind)}
        </span>
      </summary>
      <div className="ml-6 border-l border-[hsl(var(--border)/0.55)] pl-3">
        {turns.map((turn) => (
          <ContextEvent key={turn.turn_id} turn={turn} showRawContext={showRawContext} />
        ))}
      </div>
    </details>
  )
}

function ContextDivider() {
  return <div aria-hidden="true" className="my-2 h-px w-full bg-[hsl(var(--border)/0.55)]" />
}

function ThinkingEvent({ content, streaming }: { content: unknown; streaming: boolean }) {
  return (
    <details className="group py-1.5">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm leading-6 [&::-webkit-details-marker]:hidden">
        <Brain size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
        <span className="shrink-0 font-medium text-[hsl(var(--foreground))]">思考</span>
        <span className="min-w-0 truncate text-[hsl(var(--muted-foreground))]">· {streaming ? "正在思考" : eventContentPreview(content, "查看思考过程")}</span>
      </summary>
      <div className="ml-6 mt-1.5 max-h-96 overflow-auto whitespace-pre-wrap break-words text-sm leading-6 text-[hsl(var(--muted-foreground))]">
        <DeveloperContent content={content} />
      </div>
    </details>
  )
}

function developerToolLabel(toolCall: ToolCallInfo): string {
  const labels: Record<string, string> = {
    Bash: "执行命令", BgBash: "后台执行命令", Read: "读取文件", ReadSkill: "读取技能",
    Write: "写入文件", Edit: "编辑文件", MultiEdit: "编辑文件", Ls: "列出目录",
    Glob: "匹配文件", Grep: "搜索文本", WebSearch: "搜索网页", WebFetch: "整理网页内容",
    Agent: "派生子智能体", AskUserQuestion: "向用户提问", UpdatePlan: "更新任务进度",
    FinishTask: "任务完成", ExitPlanMode: "提交计划", ListSessions: "列出历史会话",
    GetSessionHistory: "读取会话历史",
  }
  const name = formatToolName(toolCall.name)
  const label = labels[name] ?? name
  return label
}


function TextEvent({ content, sessionId, citations }: { content: unknown; sessionId: string; citations?: Record<number, CitationEntry> }) {
  const text = formatDeveloperContent(content)
  if (!text.trim()) return null
  return (
    <div className="py-2 pl-7 text-[15px] leading-7 text-[hsl(var(--foreground))]">
      <MarkdownContent sessionId={sessionId} citations={citations}>{text}</MarkdownContent>
    </div>
  )
}

function developerUserContent(turn: TurnProjection) {
  if (turn.role !== "user" || turn.kind === "context" || turn.kind === "compaction" || isBackgroundWakeMessage({ blocks: turn.blocks })) return null
  const content = messageContentFromTurn(turn)
  if (isHiddenInternalMessage({ role: "user", content }, { includeLegacyForkContext: false })) return null
  return getTextContent(content).trim() || getImageParts(content).length || getFileParts(content).length ? content : null
}

function UserEvent({ turn }: { turn: TurnProjection }) {
  if (isBackgroundWakeMessage({ blocks: turn.blocks })) {
    return <div data-entry-id={turn.turn_id}><BackgroundWakeNotice /></div>
  }
  const content = developerUserContent(turn)
  if (content === null) return null
  return (
    <div
      id={`developer-entry-${turn.turn_id}`}
      data-entry-id={turn.turn_id}
      data-list-record-id={inputRecordId(turn.turn_id)}
      className="py-3 scroll-mt-6"
    >
      <UserMessageBubble
        message={{
          role: "user",
          content,
          entry_id: turn.turn_id,
          status: turn.status,
          loop_name: turn.loop_id,
          topic_asset_refs: turn.topic_asset_refs ?? undefined,
        }}
      />
    </div>
  )
}

function useDeveloperScroll(turns: TurnProjection[], isBusy: boolean) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const followBottom = useRef(true)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const lastUserTurnIdRef = useRef<string | null>(null)
  const pinnedAnchorIdRef = useRef<string | null>(null)
  const pinDriftHeldRef = useRef(false)
  const pinnedScrollTopRef = useRef<number | null>(null)
  const latestTurn = turns.at(-1)
  useLayoutEffect(() => {
    if (!isBusy || !latestTurn || latestTurn.role !== "user") return
    pinnedAnchorIdRef.current = latestTurn.turn_id
    const stableId = latestTurn.client_render_id ?? latestTurn.turn_id
    if (lastUserTurnIdRef.current === stableId) return
    lastUserTurnIdRef.current = stableId
    followBottom.current = false
    pinDriftHeldRef.current = false
    pinnedScrollTopRef.current = null
    document
      .getElementById(`developer-entry-${latestTurn.turn_id}`)
      ?.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [isBusy, latestTurn])
  // biome-ignore lint/correctness/useExhaustiveDependencies: turns 只是用来在每次内容变化时重新触发这次核对，effect 内部并不直接读它。
  useLayoutEffect(() => {
    if (!isBusy || !pinnedAnchorIdRef.current) return
    const container = scrollRef.current
    const anchor = document.getElementById(`developer-entry-${pinnedAnchorIdRef.current}`)
    if (!container || !anchor) return
    const drift = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top
    const anchoredScrollTop = container.scrollTop + drift
    const spaceBelowAnchor = container.scrollHeight - anchoredScrollTop
    if (spaceBelowAnchor < container.clientHeight) {
      pinDriftHeldRef.current = true
      if (Math.abs(drift) > 4) container.scrollTop += drift
      pinnedScrollTopRef.current = container.scrollTop
      return
    }
    if (!pinDriftHeldRef.current) return
    pinDriftHeldRef.current = false
    pinnedAnchorIdRef.current = null
    pinnedScrollTopRef.current = null
  }, [isBusy, turns])
  useEffect(() => {
    if (!isBusy) {
      const element = scrollRef.current
      const nearBottom =
        !element || element.scrollHeight - element.scrollTop - element.clientHeight < 120
      if (nearBottom) {
        followBottom.current = true
        setIsAtBottom(true)
      }
      pinnedAnchorIdRef.current = null
      pinDriftHeldRef.current = false
      pinnedScrollTopRef.current = null
    }
  }, [isBusy])
  useLayoutEffect(() => {
    if (!turns.length || !scrollRef.current || !followBottom.current) return
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    setIsAtBottom(true)
  }, [turns])
  /** 外部定位（脉络/轨道）滚到某一条前先脱离自动吸底，否则下一次 turns 变化会把位置拽回底部。 */
  const stopFollow = useCallback(() => {
    followBottom.current = false
    pinnedAnchorIdRef.current = null
    pinDriftHeldRef.current = false
    pinnedScrollTopRef.current = null
  }, [])
  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current
    followBottom.current = true
    pinnedAnchorIdRef.current = null
    pinDriftHeldRef.current = false
    pinnedScrollTopRef.current = null
    setIsAtBottom(true)
    if (element) {
      element.scrollTop = element.scrollHeight
    }
  }, [])
  const onScroll = () => {
    const element = scrollRef.current
    if (!element) return
    const canScroll = element.scrollHeight > element.clientHeight + 4
    const nearBottom = !canScroll || element.scrollHeight - element.scrollTop - element.clientHeight < 80
    setIsAtBottom(nearBottom)

    if (isBusy) {
      if (pinnedAnchorIdRef.current) {
        if (
          pinnedScrollTopRef.current != null
          && Math.abs(element.scrollTop - pinnedScrollTopRef.current) > MANUAL_SCROLL_TOLERANCE_PX
        ) {
          pinDriftHeldRef.current = false
          pinnedAnchorIdRef.current = null
          pinnedScrollTopRef.current = null
          followBottom.current = false
        } else if (pinnedScrollTopRef.current == null && canScroll && !nearBottom) {
          pinDriftHeldRef.current = false
          pinnedAnchorIdRef.current = null
          followBottom.current = false
        }
        return
      }
      // 流式输出且已无顶置锚点（例如切入轨迹视图时已在生成长回复）：
      // 用户向上滚看历史时立即解除吸底，只有滚回底部才恢复跟随。
      followBottom.current = canScroll ? nearBottom : false
      return
    }
    followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120
  }
  return { scrollRef, onScroll, stopFollow, isAtBottom, scrollToBottom }
}

function buildDeveloperRows(rootTurns: TurnProjection[]): DeveloperRow[] {
  const runs = groupAdjacentContextRuns(
    rootTurns.map((turn) => (turn.kind === "context" ? turn.context_kind ?? "" : null)),
  )
  const runStartToIndices = new Map<number, readonly number[]>()
  const insideRun = new Set<number>()
  for (const run of runs) {
    runStartToIndices.set(run[0], run)
    for (const index of run) insideRun.add(index)
  }
  const rows: DeveloperRow[] = []
  rootTurns.forEach((turn, index) => {
    const run = runStartToIndices.get(index)
    if (run) {
      const previous = rootTurns[index - 1]
      rows.push({
        key: turn.turn_id,
        showDivider: Boolean(
          index > 0 &&
            previous?.role === "assistant" &&
            previous.blocks.some(
              (block) => block.type === "text" && formatDeveloperContent(block.content).trim(),
            ),
        ),
        contextTurns: run.map((position) => rootTurns[position]),
      })
      return
    }
    if (insideRun.has(index)) return
    rows.push({ key: turn.turn_id, showDivider: false, turn })
  })
  return rows
}


function toolsForTurn(turn: TurnProjection): Map<string, ToolCallInfo> {
  const toolCalls = new Map(turn.tool_calls.map((toolCall) => [toolCall.id, toolCallFromProjection(toolCall)]))
  for (const block of turn.blocks) {
    if (block.type === "tool_use" && block.tool_call_id && !toolCalls.has(block.tool_call_id)) {
      toolCalls.set(block.tool_call_id, toolCallFromBlock(block))
    }
  }
  return toolCalls
}

export function developerCitationsByTurn(
  rootTurns: TurnProjection[],
  children: ReadonlyMap<string, TurnProjection[]>,
): Map<string, Record<number, CitationEntry>> {
  const result = new Map<string, Record<number, CitationEntry>>()
  let group: TurnProjection[] = []
  const flush = () => {
    const calls: ToolCallInfo[] = []
    const visited = new Set<string>()
    const collect = (turn: TurnProjection) => {
      if (visited.has(turn.turn_id)) return
      visited.add(turn.turn_id)
      for (const call of turn.tool_calls) {
        calls.push(toolCallFromProjection(call))
        for (const child of children.get(call.id) ?? []) collect(child)
      }
    }
    group.forEach(collect)
    const citations = buildCitationsFromToolCalls(calls)
    for (const id of visited) result.set(id, citations)
    group = []
  }
  for (const turn of rootTurns) {
    if (developerUserContent(turn) !== null) flush()
    group.push(turn)
  }
  flush()
  return result
}

function isPendingQuestion(tool: ToolCallInfo, turn: TurnProjection, answers?: Record<string, AskUserAnswerData>): boolean {
  return formatToolName(tool.name) === "AskUserQuestion" && !answers?.[tool.id] &&
    (tool.status === "awaiting_answer" || (tool.status === "pending" && turn.status === "paused"))
}

function TurnTimeline({
  turn,
  sessionId,
  isViewer,
  sessionStatus,
  askAnswers,
  onAnswer,
  childTurnsByToolCallId,
  citationsByTurn,
  revealingTurnId = null,
  isRevealingAny = false,
}: {
  turn: TurnProjection
  sessionId: string
  isViewer: boolean
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  childTurnsByToolCallId: ReadonlyMap<string, TurnProjection[]>
  citationsByTurn: ReadonlyMap<string, Record<number, CitationEntry>>
  revealingTurnId?: string | null
  isRevealingAny?: boolean
}) {
  if (turn.kind === "context") return <ContextEvent turn={turn} showRawContext={!isViewer} />
  if (turn.kind === "compaction" && turn.compaction_id) {
    return (
      <CompactionCard
        sessionId={sessionId}
        status={turn.status}
        compaction={{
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
        }}
      />
    )
  }
  if (turn.role === "user") return <UserEvent turn={turn} />

  const toolCalls = toolsForTurn(turn)
  const renderedTools = new Set<string>()
  const events: React.ReactNode[] = []
  for (const [index, block] of turn.blocks.entries()) {
    if (block.type === "thinking") {
      const isLastBlock = index === turn.blocks.length - 1
      const isRevealTarget = isLastBlock && turn.turn_id === revealingTurnId
      const streaming = isLastBlock && (turn.status === "streaming" || (isRevealTarget && isRevealingAny))
      events.push(<ThinkingEvent key={`${turn.turn_id}-thinking-${index}`} content={block.content} streaming={streaming} />)
    } else if (block.type === "text") {
      events.push(<TextEvent key={`${turn.turn_id}-text-${index}`} content={block.content} sessionId={sessionId} citations={citationsByTurn.get(turn.turn_id)} />)
    } else if (block.type === "tool_use" && block.tool_call_id) {
      const toolCall = toolCalls.get(block.tool_call_id)
      if (toolCall) {
        renderedTools.add(toolCall.id)
        const childTurns = childTurnsByToolCallId.get(toolCall.id) ?? []
        events.push(
          formatToolName(toolCall.name) === "Agent" ? (
            <DeveloperAgentEvent
              key={`${turn.turn_id}-agent-${toolCall.id}`}
              turnId={turn.turn_id}
              toolCall={toolCall}
              childTurns={childTurns}
              sessionId={sessionId}
              isViewer={isViewer}
              sessionStatus={sessionStatus}
              askAnswers={askAnswers}
              onAnswer={onAnswer}
              childTurnsByToolCallId={childTurnsByToolCallId}
              citationsByTurn={citationsByTurn}
            />
          ) : <ToolEventWithAnswer
            key={`${turn.turn_id}-tool-${toolCall.id}`}
            turnId={turn.turn_id}
            toolCall={toolCall}
            sessionId={sessionId}
            turnBlocks={turn.blocks}
            isViewer={isViewer}
            sessionStatus={sessionStatus}
            turnStatus={turn.status}
            answerData={askAnswers?.[toolCall.id]}
            onAnswer={onAnswer}
          />,
        )
      }
    } else if (block.type !== "tool_result") {
      events.push(<GenericEvent key={`${turn.turn_id}-block-${index}`} block={block} />)
    }
  }
  for (const toolCall of toolCalls.values()) {
    if (renderedTools.has(toolCall.id) || formatToolName(toolCall.name) === "AskUserQuestion") continue
    const childTurns = childTurnsByToolCallId.get(toolCall.id) ?? []
    events.push(
      formatToolName(toolCall.name) === "Agent" ? (
        <DeveloperAgentEvent
          key={`${turn.turn_id}-agent-${toolCall.id}`}
          turnId={turn.turn_id}
          toolCall={toolCall}
          childTurns={childTurns}
          sessionId={sessionId}
          isViewer={isViewer}
          sessionStatus={sessionStatus}
          askAnswers={askAnswers}
          onAnswer={onAnswer}
          childTurnsByToolCallId={childTurnsByToolCallId}
          citationsByTurn={citationsByTurn}
        />
      ) : <ToolEventWithAnswer
        key={`${turn.turn_id}-tool-${toolCall.id}`}
        turnId={turn.turn_id}
        toolCall={toolCall}
        sessionId={sessionId}
        turnBlocks={turn.blocks}
        isViewer={isViewer}
        sessionStatus={sessionStatus}
        turnStatus={turn.status}
        answerData={askAnswers?.[toolCall.id]}
        onAnswer={onAnswer}
      />,
    )
  }
  return <>{events}</>
}

function DeveloperAgentEvent({
  turnId,
  toolCall,
  childTurns,
  sessionId,
  isViewer,
  sessionStatus,
  askAnswers,
  onAnswer,
  childTurnsByToolCallId,
  citationsByTurn,
}: {
  turnId: string
  toolCall: ToolCallInfo
  childTurns: TurnProjection[]
  sessionId: string
  isViewer: boolean
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  childTurnsByToolCallId: ReadonlyMap<string, TurnProjection[]>
  citationsByTurn: ReadonlyMap<string, Record<number, CitationEntry>>
}) {
  const description = getToolDescription(toolCall) || "子智能体"
  const pendingQuestion = childTurns.flatMap((turn) => [...toolsForTurn(turn).values()]
    .filter((tool) => isPendingQuestion(tool, turn, askAnswers)))[0]
  const pendingQuestionData = pendingQuestion
    ? parseAskUserQuestion(typeof pendingQuestion.result === "string" ? pendingQuestion.result : null) ?? parseAskUserQuestion(pendingQuestion.arguments)
    : null
  const hasAwaitingAnswer = Boolean(pendingQuestion) || (childTurns.length === 0 && toolCall.status === "awaiting_answer")
  const status: AgentTaskStatus = hasAwaitingAnswer ? "waiting_input"
    : toolCall.status === "error" ? "failed"
    : toolCall.status === "cancelled" ? "cancelled"
    : toolCall.status === "pending" || toolCall.status === "awaiting_answer" ? "running" : "completed"
  let activity = status === "running" ? "正在准备任务…" : undefined
  for (const turn of [...childTurns].reverse()) {
    if (turn.role !== "assistant") continue
    const tools = toolsForTurn(turn)
    for (const block of [...turn.blocks].reverse()) {
      if (block.type === "tool_use" && block.tool_call_id) {
        const tool = tools.get(block.tool_call_id)
        if (tool) activity = [developerToolLabel(tool), getToolDescription(tool)].filter(Boolean).join(" · ")
      } else if (block.type === "text") {
        activity = formatDeveloperContent(block.content).replace(/\s+/g, " ").trim().slice(0, 180) || activity
      } else if (block.type === "thinking") {
        activity = "正在思考下一步…"
      }
      if (activity && activity !== "正在准备任务…") break
    }
    if (!turn.blocks.length && tools.size > 0) {
      const latest = [...tools.values()].at(-1)!
      activity = [developerToolLabel(latest), getToolDescription(latest)].filter(Boolean).join(" · ")
    }
    if (activity && activity !== "正在准备任务…") break
  }
  if (pendingQuestion) {
    activity = pendingQuestionData?.questions[0]?.question || "需要你的回复才能继续"
  }
  return (
    <AgentTaskCard
      title={description}
      status={status}
      activity={activity}
      recordId={toolRecordId(turnId, toolCall.id)}
    >
      {pendingQuestion && pendingQuestionData ? (
        <AskUserQuestionBlock
          data={pendingQuestionData}
          answered={false}
          toolCallId={pendingQuestion.id}
          sessionStatus={sessionStatus ?? ""}
          onAnswer={isViewer ? undefined : onAnswer}
        />
      ) : null}
      {childTurns.length === 0 ? (
        <div className="whitespace-pre-wrap break-words text-xs text-[hsl(var(--muted-foreground))]">
          {toolCall.result != null ? formatDeveloperContent(toolCall.result) : status === "waiting_input" ? "等待你的回复…" : status === "running" ? "子智能体正在启动…" : "暂无执行结果。"}
        </div>
      ) : childTurns.map((childTurn) => (
        <TurnTimeline
          key={childTurn.turn_id}
          turn={pendingQuestionData && pendingQuestion ? {
            ...childTurn,
            blocks: childTurn.blocks.filter((block) => block.tool_call_id !== pendingQuestion.id),
            tool_calls: childTurn.tool_calls.filter((tool) => tool.id !== pendingQuestion.id),
          } : childTurn}
          sessionId={sessionId}
          isViewer={isViewer}
          sessionStatus={sessionStatus}
          askAnswers={askAnswers}
          onAnswer={onAnswer}
          childTurnsByToolCallId={childTurnsByToolCallId}
          citationsByTurn={citationsByTurn}
        />
      ))}
    </AgentTaskCard>
  )
}

function ToolEventWithAnswer({
  turnId,
  toolCall,
  sessionId,
  turnBlocks,
  isViewer,
  sessionStatus,
  turnStatus,
  answerData,
  onAnswer,
}: {
  turnId: string
  toolCall: ToolCallInfo
  sessionId: string
  turnBlocks: ContentBlock[]
  isViewer: boolean
  sessionStatus?: string
  turnStatus: TurnProjection["status"]
  answerData?: AskUserAnswerData
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
}) {
  const Icon = iconForTool(toolCall.name)
  const questionData = formatToolName(toolCall.name) === "AskUserQuestion" && toolCall.status !== "error"
    ? parseAskUserQuestion(typeof toolCall.result === "string" ? toolCall.result : null) ?? parseAskUserQuestion(toolCall.arguments)
    : null
  const description = getToolDescription(toolCall)
  const filePaths = extractToolFilePaths(toolCall)
  const filePathSummary = filePaths.length > 3
    ? `${filePaths.slice(0, 3).join("、")} 等 ${filePaths.length} 个文件`
    : filePaths.join("、")
  const isAwaitingAnswer = Boolean(questionData) && !answerData && (
    toolCall.status === "awaiting_answer" ||
    (toolCall.status === "pending" && turnStatus === "paused")
  )
  const summary = questionData
    ? `提问 · ${answerData ? "已回答" : isAwaitingAnswer ? "等待回答" : "已完成"}`
    : developerToolLabel(toolCall)
  const [open, setOpen] = useState(isAwaitingAnswer)
  useEffect(() => {
    setOpen(isAwaitingAnswer)
  }, [isAwaitingAnswer])
  return (
    <details id={`tool-${toolCall.id}`} data-list-record-id={toolRecordId(turnId, toolCall.id)} open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="group py-1.5 scroll-mt-4">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm leading-6 [&::-webkit-details-marker]:hidden">
        <Icon size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
        <span className="shrink-0 font-medium text-[hsl(var(--foreground))]">{summary}</span>
        {!questionData && filePathSummary ? <span className="min-w-0 truncate text-[hsl(var(--muted-foreground))]" title={filePaths.join("、")}>· {filePathSummary}</span> : null}
        {!questionData && description ? <span className="min-w-0 truncate text-[hsl(var(--muted-foreground))]">· {description}</span> : null}
      </summary>
      <div className="ml-6 mt-1.5">
        {questionData ? (
          <AskUserQuestionBlock
            data={questionData}
            answered={Boolean(answerData) || !isAwaitingAnswer}
            toolCallId={toolCall.id}
            sessionStatus={sessionStatus ?? ""}
            answerData={answerData}
            onAnswer={isViewer ? undefined : onAnswer}
          />
        ) : (
          <ToolEvent toolCall={toolCall} sessionId={sessionId} turnBlocks={turnBlocks} />
        )}
      </div>
    </details>
  )
}

function GenericEvent({ block }: { block: ContentBlock }) {
  const Icon = block.type === "plan_status" || block.type === "plan_update" ? ClipboardList : block.type === "system_notification" ? MessageSquare : HelpCircle
  return (
    <details className="group py-1.5">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm leading-6 [&::-webkit-details-marker]:hidden">
        <Icon size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
        <span className="font-medium text-[hsl(var(--foreground))]">{getDeveloperBlockLabel(block.type)}</span>
        <span className="min-w-0 truncate text-[hsl(var(--muted-foreground))]">· 点击查看详情</span>
      </summary>
      <div className="ml-6 mt-1.5 max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 text-[hsl(var(--muted-foreground))]">{formatDeveloperContent(block.content)}</div>
    </details>
  )
}

export function DeveloperMessageList({
  sessionId,
  turns,
  isViewer,
  isLoadingHistory,
  isStreaming,
  sessionStatus,
  postChatFollowup = null,
  resultFeedbackByEntry = new Map(),
  onResultFeedbackSaved,
  onAnswer,
  onLoadOlder,
  isLoadingOlder = false,
  historyLoadRevision = 0,
  isStopping = false,
  onRevealingChange,
  isReplay = false,
}: {
  sessionId: string
  turns: TurnProjection[]
  isViewer: boolean
  isLoadingHistory: boolean
  isStreaming?: boolean
  sessionStatus?: string
  postChatFollowup?: PostChatFollowup | null
  resultFeedbackByEntry?: ReadonlyMap<string, SavedResultFeedback>
  onResultFeedbackSaved?: (feedback: SavedResultFeedback) => void
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  onLoadOlder?: (beforeCommit?: () => void) => Promise<boolean>
  isLoadingOlder?: boolean
  historyLoadRevision?: number
  isStopping?: boolean
  onRevealingChange?: (revealing: boolean) => void
  isReplay?: boolean
}) {
  const askAnswers = useSessionState(sessionId, (state) => state.askAnswers)
  const agentLoops = useSessionState(sessionId, (state) => state.agentLoops)
  const rootTurns = turns.filter((turn) => (turn.loop_id || "root") === "root")

  const latestAssistantTurn = [...rootTurns]
    .reverse()
    .find((turn) => turn.role === "assistant" && turn.kind !== "context" && turn.kind !== "compaction")
  const lastBlockIndex = latestAssistantTurn ? latestAssistantTurn.blocks.length - 1 : -1
  const lastBlock = latestAssistantTurn && lastBlockIndex >= 0 ? latestAssistantTurn.blocks[lastBlockIndex] : undefined
  const isRevealTargetText = lastBlock?.type === "text"
  const isRevealTargetThinking = lastBlock?.type === "thinking"
  const revealContentText = isRevealTargetText ? formatDeveloperContent(lastBlock.content) : ""
  const revealReasoningText = isRevealTargetThinking ? formatDeveloperContent(lastBlock.content) : ""
  const revealTargetKey = latestAssistantTurn
    ? `${latestAssistantTurn.turn_id}:${lastBlockIndex}:${lastBlock?.type ?? ""}`
    : null
  const isRevealLive = latestAssistantTurn != null && !isReplay
  const contentReveal = useTypewriterReveal(revealContentText, isRevealLive, revealTargetKey)
  const reasoningReveal = useTypewriterReveal(revealReasoningText, isRevealLive, revealTargetKey)
  const isRevealingAny = contentReveal.isRevealing || reasoningReveal.isRevealing
  const latestAssistantTurnStatus = latestAssistantTurn?.status

  useEffect(() => {
    onRevealingChange?.(isRevealingAny)
  }, [isRevealingAny, onRevealingChange])

  // biome-ignore lint/correctness/useExhaustiveDependencies: flushNow 引用稳定（useCallback 空依赖），只在 isStopping/latestAssistantTurnStatus 变化时触发即可。
  useEffect(() => {
    if (isStopping || latestAssistantTurnStatus === "interrupted" || latestAssistantTurnStatus === "failed") {
      contentReveal.flushNow()
      reasoningReveal.flushNow()
    }
  }, [isStopping, latestAssistantTurnStatus])

  const revealedRootTurns = useMemo(() => {
    if (!latestAssistantTurn || lastBlockIndex < 0) return rootTurns
    if (!isRevealTargetText && !isRevealTargetThinking) return rootTurns
    const displayedText = isRevealTargetText ? contentReveal.displayedText : reasoningReveal.displayedText
    return rootTurns.map((turn) => {
      if (turn !== latestAssistantTurn) return turn
      return {
        ...turn,
        blocks: turn.blocks.map((block, index) =>
          index === lastBlockIndex ? { ...block, content: displayedText } : block,
        ),
      }
    })
  }, [
    rootTurns,
    latestAssistantTurn,
    lastBlockIndex,
    isRevealTargetText,
    isRevealTargetThinking,
    contentReveal.displayedText,
    reasoningReveal.displayedText,
  ])
  const childTurnsByToolCallId = new Map<string, TurnProjection[]>()
  const turnsByLoopName = new Map<string, TurnProjection[]>()
  for (const turn of turns) {
    const loopName = turn.loop_id || "root"
    const loopTurns = turnsByLoopName.get(loopName) ?? []
    loopTurns.push(turn)
    turnsByLoopName.set(loopName, loopTurns)
  }
  const childLoopNames = [...turnsByLoopName.keys()].filter((loopName) => loopName !== "root")
  const parentLoopByName = new Map<string, string>()
  const agentToolCallIdsByLoop = new Map<string, string[]>()
  for (const [loopName, loopTurns] of turnsByLoopName) {
    agentToolCallIdsByLoop.set(
      loopName,
      loopTurns
        .flatMap((turn) => turn.tool_calls)
        .filter((toolCall) => formatToolName(toolCall.tool_name) === "Agent")
        .map((toolCall) => toolCall.id),
    )
    if (loopName === "root") continue
    const explicitParent = loopTurns.map(parentForkToolCallIdFromTurn).find(Boolean)
    const mappedParent = agentLoops[loopName]?.toolCallId
    if (explicitParent || mappedParent) {
      parentLoopByName.set(loopName, explicitParent ?? mappedParent ?? "")
    }
  }
  const usedParentToolCallIds = new Set<string>()
  for (const parentToolCallId of parentLoopByName.values()) {
    usedParentToolCallIds.add(parentToolCallId)
  }
  let madeProgress = true
  while (madeProgress) {
    madeProgress = false
    for (const loopName of childLoopNames) {
      if (parentLoopByName.has(loopName)) continue
      const candidateParent = [...parentLoopByName.entries()]
        .find(([parentLoopName]) =>
          (agentToolCallIdsByLoop.get(parentLoopName) ?? []).some(
            (toolCallId) => !usedParentToolCallIds.has(toolCallId),
          ),
        )
      const parentToolCallId = candidateParent
        ? (agentToolCallIdsByLoop.get(candidateParent[0]) ?? []).find(
            (toolCallId) => !usedParentToolCallIds.has(toolCallId),
          )
        : (agentToolCallIdsByLoop.get("root") ?? []).find(
            (toolCallId) => !usedParentToolCallIds.has(toolCallId),
          )
      if (!parentToolCallId) continue
      parentLoopByName.set(loopName, parentToolCallId)
      usedParentToolCallIds.add(parentToolCallId)
      madeProgress = true
    }
  }
  for (const loopName of childLoopNames) {
    const parentToolCallId = parentLoopByName.get(loopName)
    if (!parentToolCallId) continue
    usedParentToolCallIds.add(parentToolCallId)
    const existing = childTurnsByToolCallId.get(parentToolCallId) ?? []
    existing.push(...(turnsByLoopName.get(loopName) ?? []))
    childTurnsByToolCallId.set(parentToolCallId, existing)
  }
  const citationsByTurn = developerCitationsByTurn(rootTurns, childTurnsByToolCallId)
  const { scrollRef, onScroll, stopFollow, isAtBottom, scrollToBottom } = useDeveloperScroll(
    revealedRootTurns,
    Boolean(isStreaming) || isRevealingAny,
  )
  const loadingOlderRef = useRef(false)
  useEffect(() => {
    void historyLoadRevision
    const element = scrollRef.current
    if (!element || !onLoadOlder) return
    const sentinel = document.createElement("div")
    sentinel.dataset.historySentinel = ""
    element.prepend(sentinel)
    let disposed = false
    const loadOlder = async () => {
      if (loadingOlderRef.current) return
      loadingOlderRef.current = true
      let anchorId: string | undefined
      let anchorOffset = 0
      let height = element.scrollHeight
      const advanced = await onLoadOlder(() => {
        const top = element.getBoundingClientRect().top
        const row = Array.from(element.querySelectorAll<HTMLElement>("[data-entry-id]"))
          .find((item) => item.getBoundingClientRect().bottom >= top)
        anchorId = row?.dataset.entryId
        anchorOffset = row ? row.getBoundingClientRect().top - top : 0
        height = element.scrollHeight
      }).catch(() => false)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      if (disposed) return
      const anchored = anchorId
        ? Array.from(element.querySelectorAll<HTMLElement>("[data-entry-id]"))
          .find((item) => item.dataset.entryId === anchorId)
        : null
      element.scrollTop += anchored
        ? anchored.getBoundingClientRect().top - element.getBoundingClientRect().top - anchorOffset
        : element.scrollHeight - height
      loadingOlderRef.current = false
      if (advanced && element.scrollHeight <= element.clientHeight) void loadOlder()
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      void loadOlder()
    }, { root: element, rootMargin: "160px 0px 0px" })
    observer.observe(sentinel)
    return () => {
      disposed = true
      loadingOlderRef.current = false
      observer.disconnect()
      sentinel.remove()
    }
  }, [onLoadOlder, historyLoadRevision, scrollRef])

  const allRows = buildDeveloperRows(revealedRootTurns)
  const rowIndex = buildDeveloperRowIndex({ rows: allRows, childTurnsByToolCallId })
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null)
  const [hitRecords, setHitRecords] = useState<WaterfallRecord[] | null>(null)

  const handleFilterChange = useCallback(
    (records: WaterfallRecord[] | null) => setHitRecords(records),
    [],
  )
  const handleWaterfallSelect = useCallback((record: WaterfallRecord | null) => {
    setSelectedRecordId(record?.id ?? null)
  }, [])
  const locateRecord = useCallback(
    (record: WaterfallRecord) => {
      const container = scrollRef.current
      if (!container) return
      const target =
        container.querySelector<HTMLElement>(
          `[data-list-record-id="${CSS.escape(record.id)}"]`,
        ) ??
        (record.toolCallId
          ? container.querySelector<HTMLElement>(
              `[data-list-record-id="${CSS.escape(toolRecordId(record.turnId, record.toolCallId))}"]`,
            )
          : null)
      if (!target) return
      openAncestorDetails(target)
      requestAnimationFrame(() => {
        const top = container.getBoundingClientRect().top
        const box = target.getBoundingClientRect()
        container.scrollTop += box.top - top - 16
      })
    },
    [scrollRef],
  )
  const rowFilter = filterDeveloperRows(allRows, rowIndex, {
    turnIds: (hitRecords ?? []).map((record) => record.turnId),
    toolCallIds: (hitRecords ?? [])
      .map((record) => record.toolCallId)
      .filter((toolCallId): toolCallId is string => Boolean(toolCallId)),
  })
  const renderRows = allRows.filter((row) => rowFilter.visibleKeys.has(row.key))
  const hasFilter = hitRecords !== null
  const promptNavItems = rootTurns
    .filter((turn) => developerUserContent(turn) !== null)
    .map<TurnNavItem>((turn) => ({
      id: turn.turn_id,
      title: contentPreview(
        developerUserContent(turn) ?? "",
        42,
      ) || "用户提问",
    }))
  const scrollToDeveloperEntry = useCallback((turnId: string) => {
    document.getElementById(`developer-entry-${turnId}`)?.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [])

  /** 逐页往上加载，直到目标行出现（或没有更早的历史）。命中返回 true。 */
  const loadOlderUntilFound = useCallback(
    async (turnId: string): Promise<boolean> => {
      if (!onLoadOlder) return false
      if (document.getElementById(`developer-entry-${turnId}`)) {
        scrollToDeveloperEntry(turnId)
        return true
      }
      // 防御：历史异常时避免无限翻页。
      for (let page = 0; page < 30; page += 1) {
        const advanced = await onLoadOlder().catch(() => false)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        if (document.getElementById(`developer-entry-${turnId}`)) {
          scrollToDeveloperEntry(turnId)
          return true
        }
        if (!advanced) return false
      }
      return false
    },
    [onLoadOlder, scrollToDeveloperEntry],
  )

  const handleSelectPrompt = useCallback(
    (turnId: string) => {
      // 供 TurnNavRail 等同步调用方使用；返回的 Promise 只给需要结果的信令路径。
      // 先脱离自动吸底：否则滚动完，下一次 turns 变化/布局 effect 会把位置拽回底部，
      // 表现就是「点了完全没反应」（用户手动滚一下之后吸底就退了，才显得正常）。
      stopFollow()
      if (hasFilter) {
        setHitRecords(null)
        requestAnimationFrame(() => {
          scrollToDeveloperEntry(turnId)
          void loadOlderUntilFound(turnId)
        })
        return
      }
      if (document.getElementById(`developer-entry-${turnId}`)) {
        scrollToDeveloperEntry(turnId)
        return
      }
      // 脉络目录来自服务端全量索引，目标可能在还没翻出来的更早历史里：逐页往上翻，
      // 直到行出现或再也翻不动。普通消息列表走 locateEntry 拿「目标到最新」的窗口，
      // 开发者模式是游标分页，没有等价的单次请求，只能这样补齐。
      void loadOlderUntilFound(turnId)
    },
    [hasFilter, stopFollow, loadOlderUntilFound, scrollToDeveloperEntry],
  )

  // 右侧「脉络」面板走跨组件信令（与普通消息列表同一个通道）。开发者模式单独
  // 实现了一套渲染，不接这条信令就会「点了没反应」。
  const outlineLocateRequest = useTurnLocateRequest(sessionId)
  const consumedLocateSeqRef = useRef(0)
  useEffect(() => {
    if (!outlineLocateRequest) return
    if (outlineLocateRequest.seq <= consumedLocateSeqRef.current) return
    consumedLocateSeqRef.current = outlineLocateRequest.seq
    const { seq, entryId } = outlineLocateRequest
    handleSelectPrompt(entryId)
    turnLocateChannel.consume(sessionId, seq)
    // 回传结果：面板靠它收掉「正在定位」转圈，找不到目标时给出失败提示。
    if (!hasFilter && document.getElementById(`developer-entry-${entryId}`)) {
      turnLocateChannel.clearStatus(sessionId, seq)
      return
    }
    void loadOlderUntilFound(entryId).then((found) => {
      if (found) turnLocateChannel.clearStatus(sessionId, seq)
      else turnLocateChannel.report(sessionId, seq, "failed")
    })
  }, [outlineLocateRequest, sessionId, handleSelectPrompt, hasFilter, loadOlderUntilFound])

  // 卸载时在途的定位没人再回传，清掉避免面板永久转圈。
  useEffect(() => {
    return () => turnLocateChannel.clearStatusForSession(sessionId)
  }, [sessionId])
  return (
    <div className="relative min-h-0 flex-1">
      <TurnNavRail items={promptNavItems} activeTurnId={null} onSelectTurn={handleSelectPrompt} />
      <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto overscroll-contain px-5 py-6">
      <div className="mx-auto w-full max-w-5xl">
        {isLoadingOlder ? (
          <div className="mb-2 flex h-6 items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
            正在加载更早的记录…
          </div>
        ) : null}
        <LatencyWaterfall
          sessionId={sessionId}
          turns={turns}
          selectedRecordId={selectedRecordId}
          onSelectRecord={handleWaterfallSelect}
          onFilterChange={handleFilterChange}
          onLocateRecord={locateRecord}
        />
        {hasFilter ? (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]">
            <span>已按瀑布选区筛选 {hitRecords?.length ?? 0} 条记录</span>
            <button type="button" onClick={() => setHitRecords(null)} className="rounded border border-[hsl(var(--border))] px-1.5 py-0.5">
              清除筛选
            </button>
          </div>
        ) : null}
        {rootTurns.length === 0 ? (
          <div className="grid min-h-[240px] place-items-center text-sm text-[hsl(var(--muted-foreground))]">{isLoadingHistory ? "正在加载消息…" : "开始新的对话吧"}</div>
        ) : renderRows.length === 0 ? (
          <div className="grid min-h-[160px] place-items-center text-sm text-[hsl(var(--muted-foreground))]">
            当前筛选没有匹配的记录。可清除筛选，或用下方按钮继续加载更早的消息。
          </div>
        ) : (
          <div className="space-y-0">
            {renderRows.map((row) => (
              <div key={row.key} data-list-record-id={rowListRecordId(row)}>
                {row.showDivider ? <ContextDivider /> : null}
                {row.contextTurns ? (
                  <ContextGroup turns={row.contextTurns} showRawContext={!isViewer} />
                ) : (
                  <TurnTimeline
                    turn={row.turn}
                    sessionId={sessionId}
                    isViewer={isViewer}
                    sessionStatus={sessionStatus}
                    askAnswers={askAnswers}
                    onAnswer={(answer, toolCallId, answerData) => {
                      if (!askAnswers?.[toolCallId]) onAnswer?.(answer, toolCallId, answerData)
                    }}
                    childTurnsByToolCallId={childTurnsByToolCallId}
                    citationsByTurn={citationsByTurn}
                    revealingTurnId={latestAssistantTurn?.turn_id ?? null}
                    isRevealingAny={isRevealingAny}
                  />
                )}
              </div>
            ))}
          </div>
        )}
        {hasFilter && onLoadOlder ? (
          <div className="mt-3 flex justify-center">
            <button
              type="button"
              onClick={() => void onLoadOlder()}
              className="rounded border border-[hsl(var(--border))] px-2 py-1 text-xs text-[hsl(var(--muted-foreground))]"
            >
              加载更早的消息
            </button>
          </div>
        ) : null}
        {isStreaming || isRevealingAny ? (
          <div className="mt-3"><ChatLoadingIndicator preparing={isPreparingReply(rootTurns)} /></div>
        ) : null}
        {!isStreaming && !isRevealingAny && postChatFollowup ? (
          <div className="mt-5 flex justify-start pl-7">
            <PostChatFollowupBlock
              sessionId={sessionId}
              followup={postChatFollowup}
              isViewer={isViewer}
              savedFeedback={resultFeedbackByEntry.get(postChatFollowup.assistant_entry_id)}
              onFeedbackSaved={onResultFeedbackSaved}
            />
          </div>
        ) : null}
      </div>
      </div>
      {!isAtBottom && rootTurns.length > 0 ? (
        <button
          type="button"
          aria-label="回到底部"
          onClick={scrollToBottom}
          className="absolute bottom-4 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background)/0.92)] px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground))] shadow-md backdrop-blur-sm transition-colors hover:bg-[hsl(var(--accent))]"
        >
          <ArrowDown size={13} aria-hidden="true" />
          回到底部
        </button>
      ) : null}
    </div>
  )
}
