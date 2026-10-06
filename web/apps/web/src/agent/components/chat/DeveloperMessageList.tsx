import { buildCitationsFromToolCalls, type CitationEntry, BackgroundWakeNotice } from "@blade-hq/agent-react/internal"
import { getTextContent, normalizeMessageContent, isBackgroundWakeMessage, parentForkToolCallIdFromTurn } from "@blade-hq/agent-client/internal"
import {
  Bot,
  Brain,
  CircleHelp,
  ClipboardList,
  FileText,
  FolderOpen,
  Globe2,
  Layers3,
  Loader2,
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
import { TurnNavRail, type TurnNavItem } from "@blade-hq/agent-react/internal"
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

/**
 * 行容器对应的记录锚点。
 *
 * context 合并行会在每个 ContextEvent 上单独挂锚点（一行可能对应多个输入点），
 * 这里对它返回空串。
 */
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
  // Raw context is useful for diagnosis, but it is still secondary to the
  // conversation. Keep every newly mounted context block collapsed so the
  // initial state is identical for streaming, history replay, and refresh.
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

/**
 * 一批上下文注入折叠成一行。会话首轮会一次注入十几个原子，逐条一行会把
 * 真正的对话挤出屏幕。
 *
 * 展开状态的 key 用组内第一条的 turn_id：流式时这一组会边到边变长，
 * key 里带数量或末条 id 会让用户展开的面板被收回去。
 */
function ContextGroup({ turns, showRawContext }: { turns: TurnProjection[]; showRawContext: boolean }) {
  const [open, setOpen] = useState(false)
  const contexts = turns.map(contextProjectionData).filter((item) => item !== null)
  if (contexts.length === 0) return null
  // 单条也走这个外壳，不在数量变化时换成 ContextEvent：流式时第二条到达会让
  // 这一行的组件类型变掉，React 重挂 <details>，用户刚展开的行会被收起来。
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

function developerUserText(turn: TurnProjection): string {
  return turn.blocks.filter((block) => block.type === "text")
    .map((block) => getTextContent(normalizeMessageContent(block.content))).join("\n\n")
}

function UserEvent({ turn }: { turn: TurnProjection }) {
  if (isBackgroundWakeMessage({ blocks: turn.blocks })) {
    return <div data-entry-id={turn.turn_id}><BackgroundWakeNotice /></div>
  }
  const content = developerUserText(turn)
  if (
    !content.trim() ||
    isHiddenInternalMessage(
      { role: "user", content },
      { includeLegacyForkContext: false },
    )
  ) return null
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

/**
 * 这个视图没有 use-stick-to-bottom，也没有 MessageList.tsx 那套 spacer
 * 顶置机制——纯粹是"贴底就跟着滚"。发消息那一刻内容还短，贴底自然落在
 * 视口靠上的位置；之后思考/工具调用/回复不断变长，贴底会一路把视口往下
 * 拽，观感上就是"发出去先到顶部，然后又弹到底部"，用户明确不想要这个
 * "弹下来"。
 *
 * isBusy（这一轮是不是还在生成/打字机节流还没追平）为 true 期间，新用户
 * 发言出现时改成把它滚到视口顶部附近，并且不再让下面的"贴底跟随"效果
 * 生效，直到这一轮彻底结束——结束时只是重新允许跟随，不主动弹到底部，
 * 停在哪就是哪，符合用户"到顶部就行，不用弹下去"的诉求。
 */
function useDeveloperScroll(turns: TurnProjection[], isBusy: boolean) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const followBottom = useRef(true)
  const lastUserTurnIdRef = useRef<string | null>(null)
  const pinnedAnchorIdRef = useRef<string | null>(null)
  /** 漂移纠正是不是曾经真的需要挪动过——只有"曾经需要、现在不需要了"这个
   *  转折点才该释放顶置，不能只看"这一帧算出来要不要挪"：详见下面纠正
   *  effect 里的说明。 */
  const pinDriftHeldRef = useRef(false)
  /** 顶置期间我们自己最近一次把 scrollTop 纠正成了什么，用来在 onScroll 里
   *  区分"这次 scroll 事件是不是我们自己刚才那次纠正的回声"——不是的话就是
   *  用户在拖滚动条/键盘翻页，见下面 onScroll 里的说明。 */
  const pinnedScrollTopRef = useRef<number | null>(null)
  const latestTurn = turns.at(-1)
  useLayoutEffect(() => {
    if (!isBusy || !latestTurn || latestTurn.role !== "user") return
    // 乐观发言被服务端确认时 turn_id 会从本地临时 id 换成正式 id（DOM 元素
    // 没变,只是它的 id 属性变了）——pinnedAnchorIdRef 要跟着这个变化更新,
    // 不然下面的漂移纠正 effect 会拿着一个已经不存在的旧 id 去找元素,直接
    // 失效。但"是不是真的来了一条新发言、要不要重新走一遍建立顶置的流程
    // （重置 followBottom、重新播放 scrollIntoView 动画）"不能用这个会变的
    // turn_id 判断,要用确认前后不变的 client_render_id——不然每次确认都会
    // 被误判成"新发言来了",把还在播的平滑滚动动画打断重放一次。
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
  // 上面那次定位只是"这一刻"贴顶——这个视图没有虚拟列表，但历史很长时整段
  // 未做窗口化的 turns 都要重新渲染，原生 scrollIntoView 的平滑动画、乐观
  // 消息换成正式 turn_id 之类的时机都可能让锚点实际位置跟目标产生偏差，只
  // 定位一次扛不住这些扰动。这里每次内容变化（含打字机节流的每一帧推进）
  // 都重新核对一次锚点当前是否还贴着顶部，不是就直接纠正回去（不用动画,
  // 避免连续纠正时反复播放动画），不依赖"只信第一次定位"这个脆弱假设。
  //
  // 但回复一旦长过一屏（比如一张大表格，生成耗时十几秒），锚点下方的内容
  // 早早就填满/超出视口——这时候继续每帧都把 scrollTop 拽回锚点位置，
  // 用户想手动往下滚看后面还在生成的内容会立刻被弹回去，观感就是"生成
  // 过程中滑不下去、也不跟着生成节奏走"（跟 MessageList.tsx 那套 spacer
  // 顶置机制曾经犯过的是同一个 bug：只有 spacerHeight 收到 0 才代表"回复
  // 已经填满屏幕，顶置任务完成"，不是"这一帧算出来的漂移是不是 0"）。这里
  // 用等价的量重新表达同一个判据：锚点纠正到位后,它下方还剩多少可滚动的
  // 空间（scrollHeight - 纠正后的锚点 scrollTop）,如果已经够填满一屏
  // （>= clientHeight）,说明不用再靠我们把锚点摁在原位——新长出来的内容
  // 直接在下面继续长,当前视口看到的东西不会被打扰,用户想不想滚下去看
  // 交给他自己。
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
    // 转折点：曾经需要靠纠正把锚点摁住，现在回复已经长到填满一屏了——
    // 真正释放，把 pinnedAnchorIdRef 清空，让这个 effect 后续调用直接
    // 在最前面短路，不用等到 isBusy 变 false 才停手。
    pinDriftHeldRef.current = false
    pinnedAnchorIdRef.current = null
    pinnedScrollTopRef.current = null
  }, [isBusy, turns])
  useEffect(() => {
    if (!isBusy) {
      followBottom.current = true
      pinnedAnchorIdRef.current = null
      pinDriftHeldRef.current = false
      pinnedScrollTopRef.current = null
    }
  }, [isBusy])
  useLayoutEffect(() => {
    if (!turns.length || !scrollRef.current || !followBottom.current) return
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [turns])
  const onScroll = () => {
    // 顶置生效期间不能让这里的几何判定覆盖 followBottom：发消息那一刻内容
    // 还很短，"贴在顶部"和"贴在底部"在几何上几乎是同一个位置（都满足
    // scrollHeight - scrollTop - clientHeight < 120）。上面 scrollIntoView
    // 的平滑滚动动画本身也会连续触发 scroll 事件——不管是这个动画途中，还是
    // 乐观消息被服务端确认换成正式 turn_id 后重新顶置那一次，只要这里不设
    // 防护，就会在动画/服务端确认的过程中把 followBottom 悄悄改回 true，
    // 下一次 turns 变化（哪怕只是新增一个"参考了历史经验"）就会被下面那个
    // "贴底跟随" effect 拉走，观感上就是"顶到顶部又弹回去"。isBusy 期间只信
    // 顶置自己的判断，不接受这里的被动几何推断。
    if (isBusy) {
      // 但"只信顶置自己的判断"不代表要把用户的手动滚动也吞掉——上面纠正
      // effect 只在内容变化时触发（ResizeObserver/turns 变化），拖滚动条、
      // 键盘翻页这些不改变内容、只改变 scrollTop 的操作，纠正 effect 根本
      // 不会重新跑一次去发现它。这里用 pinnedScrollTopRef（我们自己最近一次
      // 纠正成的值）比对：如果当前 scrollTop 跟它对不上，说明这次 scroll
      // 事件不是我们自己纠正的回声，而是用户在自己滚——当场让位，不用等到
      // 回复长到填满一屏那个转折点才有退出通道。
      if (!pinnedAnchorIdRef.current || pinnedScrollTopRef.current == null) return
      const element = scrollRef.current
      if (!element) return
      if (Math.abs(element.scrollTop - pinnedScrollTopRef.current) > MANUAL_SCROLL_TOLERANCE_PX) {
        pinDriftHeldRef.current = false
        pinnedAnchorIdRef.current = null
        pinnedScrollTopRef.current = null
      }
      return
    }
    const element = scrollRef.current
    if (!element) return
    followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120
  }
  return { scrollRef, onScroll }
}

/**
 * 把连续的 Context turn 合成一行，其余 turn 各占一行。
 *
 * 分组判定来自 agent-client 的 groupAdjacentContextRuns，三个展示面共用同一份，
 * 这里只负责排版。分隔线按「组」插一条，不是组内每条都插。
 */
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

/** Use the same saved evidence as the SDK views, across model requests in one user turn. */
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
    const userText = developerUserText(turn)
    if (turn.role === "user" && turn.kind !== "context" && turn.kind !== "compaction" &&
      userText.trim() && !isBackgroundWakeMessage({ blocks: turn.blocks }) &&
      !isHiddenInternalMessage({ role: "user", content: userText }, { includeLegacyForkContext: false })) flush()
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
  /** 打字机式显示节流当前作用的目标 turn（当前最新一条根时间线助手 turn）。 */
  revealingTurnId?: string | null
  /** 节流是否还没追平——只对 revealingTurnId 命中的 turn 有意义。 */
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
      // streaming 之前只看 turn.status，一个 turn 里可以有好几段 thinking，
      // 中间穿插工具调用、text block——只要整个 turn 没跑完，所有 thinking
      // block 全部共享同一个 streaming=true，包括早就被后续内容盖过去的旧
      // thinking block，导致它们一直显示"正在思考"而不是历史预览。加上
      // "是不是这个 turn 里最后一个 block"：后面一旦出现任何新 block，就说明
      // 真实生成已经越过了这段思考，不管整个 turn 有没有结束都该翻转。
      // isRevealingAny 只在这一段恰好是当前打字机节流的目标（revealingTurnId
      // 命中）时才生效——节流还没把这段思考播完之前也保持"正在思考"，跟正文
      // 那边的处理是同一个道理。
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
  const Icon = block.type === "plan_status" ? ClipboardList : block.type === "system_notification" ? MessageSquare : HelpCircle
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
  /**
   * 正在往前取更早的记录。
   *
   * `loadOlderHistory` 只把 store 里的标志置位，本身不触发渲染；顶部不显示
   * 反馈时，用户看到的是"滚到顶了但列表不动"，像是卡住。
   */
  isLoadingOlder?: boolean
  historyLoadRevision?: number
  /** 用户点了停止（还没等服务端确认）——打字机式显示节流要立刻整段显示已到达内容。 */
  isStopping?: boolean
  /** 节流是否还没追平目标全文——调用方需要跟 isStreaming 做 || 判断输入框状态。 */
  onRevealingChange?: (revealing: boolean) => void
  /** 是否正在回放而非真正的实时直播——回放期间不进入节流，直接整段显示。 */
  isReplay?: boolean
}) {
  const askAnswers = useSessionState(sessionId, (state) => state.askAnswers)
  const agentLoops = useSessionState(sessionId, (state) => state.agentLoops)
  const rootTurns = turns.filter((turn) => (turn.loop_id || "root") === "root")

  // 打字机式显示节流：服务端到达速率天然不均匀，直接原样渲染会显得忽快
  // 忽慢。只对"当前最新一条根时间线助手 turn 里最后一个 block（如果是
  // text/thinking）"生效——block 是按生成顺序追加的，最后一个 block 如果
  // 是 text/thinking 就一定是当前还在增长的那一段；一旦模型往下写了新的
  // block（工具调用等），前一个 text/thinking 天然就不再是最后一个，这里
  // 也就不会再对它节流，不需要额外处理"工具调用抢跑在正文前面"的问题。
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
    // 用户点了停止：立刻整段显示已到达内容，不等服务端回包。
    // turn 中断/出错：同样立刻贴平，不需要为异常结束保持平滑收尾。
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
  const { scrollRef, onScroll } = useDeveloperScroll(revealedRootTurns, Boolean(isStreaming) || isRevealingAny)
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

  // 先由未过滤的完整窗口建立行与归属，再按选中记录集合过滤。顺序反了就会破坏
  // 子智能体归属和 context 分组（#2581 C1/I6）。这里用 revealedRootTurns
  // （而不是 rootTurns）——两者结构完全一致，只是最新那个助手 turn 的最后
  // 一个 block 内容换成了打字机节流已经追平的那部分，用 rootTurns 会让这批
  // 新加的行过滤逻辑绕过节流，直接把还没到显示节奏的全文摆出来。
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
      // 只用 list 侧锚点：瀑布自己的条也在同一个滚动容器里，共用属性会把自己
      // 当成目标，导致深层记录永远展不开、列表也不滚动。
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
      // 深层记录要逐层展开 <details>，等 DOM 更新后再在列表容器内定位。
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
    .filter((turn) => {
      if (turn.role !== "user") return false
      const content = turn.blocks.filter((block) => block.type === "text").map((block) => formatDeveloperContent(block.content)).join("\n\n")
      return Boolean(content.trim()) && !isHiddenInternalMessage({ role: "user", content }, { includeLegacyForkContext: false })
    })
    .map<TurnNavItem>((turn) => ({
      id: turn.turn_id,
      title: contentPreview(
        turn.blocks.filter((block) => block.type === "text").map((block) => formatDeveloperContent(block.content)).join("\n"),
        42,
      ) || "用户提问",
    }))
  const handleSelectPrompt = (turnId: string) => {
    // 导航目标可能正被区间过滤隐藏：先解除过滤，再执行原定位。
    if (hasFilter) {
      setHitRecords(null)
      requestAnimationFrame(() => {
        document.getElementById(`developer-entry-${turnId}`)?.scrollIntoView({ behavior: "smooth", block: "start" })
      })
      return
    }
    document.getElementById(`developer-entry-${turnId}`)?.scrollIntoView({ behavior: "smooth", block: "start" })
  }
  return (
    <div className="relative min-h-0 flex-1">
      <TurnNavRail items={promptNavItems} activeTurnId={null} onSelectTurn={handleSelectPrompt} />
      <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-y-auto overscroll-contain px-5 py-6">
      <div className="mx-auto w-full max-w-3xl">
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
          <output className="mt-3 flex items-center gap-2 pl-1 text-sm text-[hsl(var(--muted-foreground))]">
            <Loader2 size={16} className="animate-spin" aria-hidden="true" />正在生成中…
          </output>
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
    </div>
  )
}
