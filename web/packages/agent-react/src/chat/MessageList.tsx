import { ChatLoadingIndicator, isPreparingReply } from "./ChatLoadingIndicator"
import { isBackgroundWakeMessage } from "@blade-hq/agent-client/internal"
import { ChevronDown, Lightbulb, MessageSquare } from "lucide-react"
import { useEffectEvent } from "../lib/use-effect-event"
import { cn } from "../lib/utils"
import { type ChatVirtualItem as VirtualItem, useChatEnvironment, useChatVirtualizer } from "./runtime/environment"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import {
  StickToBottom,
  type GetTargetScrollTop,
  type StickToBottomContext,
  useStickToBottomContext,
} from "use-stick-to-bottom"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import type { PostChatFollowup } from "@blade-hq/agent-client/internal"
import type { ResultFeedback } from "@blade-hq/agent-client/internal"
import { BackgroundWakeNotice } from "../components/BackgroundWakeNotice"
import { turnNavItemsFromMessages, useTurnNavigation } from "../hooks/use-turn-navigation"
import { useTypewriterReveal } from "../hooks/use-typewriter-reveal"
import { CurrentChatSessionProvider, useSessionHandle, useSessionState } from "./runtime/session-source"
import { PlanSummaryCard } from "./plan/PlanSummaryCard"
import { extractPlanMessagesForTurn } from "./plan/extract-plan-messages"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { AssistantTurnBlock } from "./AssistantTurnBlock"
import { CompactionCard } from "./CompactionCard"
import { ContextGroupCard } from "../components/ContextCard"
import { PostChatFollowupBlock } from "./PostChatFollowupBlock"
import { HistoricalResultFeedback } from "./ResultFeedback"
import { RenderErrorBoundary } from "./RenderErrorBoundary"
import { TurnNavRail, type TurnNavItem } from "./TurnNavRail"
import {
  ErrorMessageBlock,
  UserMessageBubble,
  isErrorMessage,
  isUserMessage,
} from "./UserMessageBubble"
import { formatToolName } from "./display-utils"
import type { ChatViewCustomization } from "./customization"
import {
  MANUAL_SCROLL_TOLERANCE_PX,
  NEW_TURN_SCROLL_DURATION_MS,
  calculateAnchoredScrollTop,
  calculateAnimatedScrollTop,
  calculateStickyAwareMargin,
  calculateTrailingSpacerHeight,
  normalizeScrollEntryKey,
  shouldAnimateNewTurnScroll,
} from "./scroll-anchor"
import {
  type AssistantTurnRenderBlock,
  NAV_AT_BOTTOM_EPSILON_PX,
  type RenderBlock,
  buildMessageListBlockIndexes,
  buildMessageListBlocks,
  findStablePrefixEnd,
  getRenderBlockPersistentId,
  latestUserSpeechEntryId,
  selectActiveTurnAtViewportPosition,
} from "./message-list-blocks"

export { shouldAppendPendingAssistantTurn } from "./message-list-blocks"

export function isReasoningRevealingForMessage(
  message: ChatMessage | undefined,
  isRevealing: boolean,
  isStopping = false,
): boolean {
  // 用户点了停止：思考文字已整段显示，标签跟着立刻切到完成态，不等服务端回包。
  if (isStopping) return false
  // 思考文字已追平不代表模型思考结束；正文或工具调用开始后才只看播放进度。
  const hasContent = message?.content != null && message.content.length > 0
  return isRevealing || Boolean(message?.reasoning && !hasContent && !message.tool_calls?.length)
}

function getMessageMeasureSignature(message: ChatMessage) {
  const contentSize =
    typeof message.content === "string"
      ? message.content.length
      : message.content.length

  return [
    message.entry_id ?? message.timestamp ?? message.role,
    message.status ?? "",
    message.reasoning ? 1 : 0,
    message.tool_calls?.length ?? 0,
    message.blocks?.length ?? 0,
    contentSize,
  ].join(":")
}

function getMessagesMeasureSignature(messages: ChatMessage[]) {
  return messages.map((message) => getMessageMeasureSignature(message)).join("|")
}

function getMessageResetSignature(message: ChatMessage) {
  const contentSize = typeof message.content === "string" ? message.content.length : message.content.length
  const toolSignature =
    message.tool_calls
      ?.map((toolCall) => `${toolCall.id}:${toolCall.status}:${toolCall.result == null ? 0 : 1}`)
      .join(",") ?? ""
  return [
    message.entry_id ?? message.timestamp ?? message.role,
    message.status ?? "",
    contentSize,
    message.reasoning?.length ?? 0,
    message.blocks?.length ?? 0,
    message.memory_refs?.length ?? 0,
    toolSignature,
  ].join(":")
}

function getMessagesResetSignature(messages: ChatMessage[]) {
  return messages.map((message) => getMessageResetSignature(message)).join("|")
}

function estimateRenderBlockSize(block: RenderBlock) {
  if (block.type === "assistant_turn") return 320
  if (block.type === "context_group") return 72
  if (block.type === "context_divider") return 20
  if (block.type === "compaction") return 96
  if (block.type === "planning_divider") return 64
  return 120
}

function findScrollContainer(start: HTMLElement | null) {
  let current = start
  while (current) {
    const overflowY = getComputedStyle(current).overflowY
    if (overflowY === "auto" || overflowY === "scroll") {
      return current
    }
    current = current.parentElement
  }
  return null
}

function prefersReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function findEntryAnchor(root: HTMLElement, entryId: string) {
  return Array.from(root.querySelectorAll<HTMLElement>("[data-entry-id]")).find(
    (el) => el.dataset.entryId === entryId,
  ) ?? null
}

export interface MessageListProps {
  sessionId: string
  messages: ChatMessage[]
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
  customization?: ChatViewCustomization
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
  postChatFollowup?: PostChatFollowup | null
  resultFeedbackByEntry?: ReadonlyMap<string, ResultFeedback>
  onResultFeedbackSaved?: (feedback: ResultFeedback) => void
  isViewer?: boolean
  /** 历史消息还在加载中（大会话要等几秒）。 */
  isLoadingHistory?: boolean
  onLoadOlder?: (beforeCommit?: () => void) => Promise<boolean>
  historyLoadRevision?: number
  /** 外部改写 timeline（rewind / checkout / 修复重载）的次数：导航目录据此作废。 */
  historyRewriteRevision?: number
  /**
   * 用户点了停止（还没等服务端确认）——打字机式显示节流要在这一刻立刻整段
   * 显示已到达内容，不能等 chat:stop 的服务端回包才响应。跟 sessionIsStreaming
   * 翻转成 false 不是一回事：那个信号来得晚，点击到服务端确认之间有一段
   * 网络往返，这段时间里节流动画不该继续播。
   */
  isStopping?: boolean
  /**
   * 打字机式显示节流是否还没追平目标全文——调用方需要跟 isStreaming 做
   * `||` 判断输入框"运行中"状态，否则输入框会先于文字播完就翻回可输入。
   */
  onRevealingChange?: (revealing: boolean) => void
  /**
   * 是否正在回放（演示 / 彩排）而非真正的实时直播——回放期间即使内容在
   * 增长也不进入打字机式节流，直接整段显示：这是"流式与历史必须产生相同
   * 结果"这条硬规则的一部分，节流只在真正的实时直播里生效。
   */
  isReplay?: boolean
  /** 无消息时的空状态；不传时用默认的「开始对话」。 */
  emptyState?: ReactNode
  /** 是否正在生成；不传时读会话状态（纯 LLM 模式没有会话，由调用方给）。 */
  isStreaming?: boolean
}

function MessageListBody({
  sessionId,
  messages: rawMessages,
  onAnswer,
  sessionStatus,
  onConfirmPlan,
  customization,
  scrollToStartKey,
  scrollToEntryKey,
  postChatFollowup = null,
  resultFeedbackByEntry = new Map(),
  onResultFeedbackSaved,
  isViewer = false,
  isLoadingHistory = false,
  onLoadOlder,
  historyLoadRevision = 0,
  historyRewriteRevision = 0,
  isStopping = false,
  onRevealingChange,
  isReplay = false,
  emptyState,
  isStreaming: streamingOverride,
}: MessageListProps) {
  const messages = Array.isArray(rawMessages) ? rawMessages : []
  const session = useSessionHandle(sessionId)
  const agentLoops = useSessionState(sessionId, (state) => state.agentLoops)
  const askAnswers = useSessionState(sessionId, (state) => state.askAnswers)
  const stateIsStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const sessionIsStreaming = streamingOverride ?? stateIsStreaming
  const isPreparing = sessionIsStreaming && isPreparingReply(messages)
  const agentLoopNameSet = useMemo(() => new Set(Object.keys(agentLoops ?? {})), [agentLoops])
  const assistantMessagesCacheRef = useRef(new Map<string, ChatMessage[]>())
  const stickContextRef = useRef<StickToBottomContext | null>(null)

  // 打字机式显示节流：服务端到达速率天然不均匀（一次推 5 个字、一次推 20
  // 个字），直接原样渲染会显得忽快忽慢。只对"当前最新一条助手消息"生效——
  // 历史里更早的消息内容早就定型了，不会再变化，谈不上节流的必要。子 loop
  // 的消息（buildMessageListBlocks 会按 loop_name 过滤掉，不进主时间线）
  // 要排除，否则可能选中一条根本不会渲染在这里的消息，真正在渲染的那条
  // 反而没人管。
  const latestAssistantIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i]
      if (candidate.role === "assistant" && (candidate.loop_name ?? "root") === "root") return i
    }
    return -1
  })()
  const latestAssistantMessage = latestAssistantIndex >= 0 ? messages[latestAssistantIndex] : undefined
  const revealTargetKey =
    latestAssistantMessage != null
      ? (latestAssistantMessage.entry_id ??
        latestAssistantMessage.render_id ??
        `assistant-index-${latestAssistantIndex}`)
      : null
  const revealContentText =
    typeof latestAssistantMessage?.content === "string" ? latestAssistantMessage.content : ""
  const revealReasoningText = latestAssistantMessage?.reasoning ?? ""
  const isRevealLive = latestAssistantMessage != null && !isReplay
  const contentReveal = useTypewriterReveal(revealContentText, isRevealLive, revealTargetKey)
  const reasoningReveal = useTypewriterReveal(revealReasoningText, isRevealLive, revealTargetKey)
  const isReasoningRevealing = isReasoningRevealingForMessage(
    latestAssistantMessage,
    reasoningReveal.isRevealing,
    isStopping,
  )
  const isRevealingAny = contentReveal.isRevealing || reasoningReveal.isRevealing

  useEffect(() => {
    onRevealingChange?.(isRevealingAny)
  }, [isRevealingAny, onRevealingChange])

  // biome-ignore lint/correctness/useExhaustiveDependencies: flushNow 引用稳定（useCallback 空依赖），只在 isStopping 变化时触发即可。
  useEffect(() => {
    // 用户点了停止：立刻整段显示已到达内容，不等 chat:stop 的服务端回包。
    if (isStopping) {
      contentReveal.flushNow()
      reasoningReveal.flushNow()
    }
  }, [isStopping])

  // 顶层结构（哪些消息分到哪个 block、分隔线、导航条目……）只应该在服务端
  // 真的推来新内容时才重算——打字机节流每一帧都会变的只是"最新这条助手
  // 消息显示到第几个字"，不该牵动整个历史。以前这里用 revealedMessages（把
  // 已经吐出来的文字套回 messages 数组）喂给 buildMessageListBlocks，等于
  // 节流每推进一帧、就要对全部历史重新 filter/group/build 一遍——历史越长
  // 单帧越贵，长会话下这就是"打字卡一下吐一坨"、连带顶置纠正/滚动帧被
  // 挤掉产生抖动的根子。现在 renderBlocks 直接建在稳定的 messages 上，
  // 真正逐帧变化的显示文字改成只在渲染这一条助手消息时才现算现用（见
  // MessageListContent 的 revealTargetMessage/revealedContentText 等 prop），
  // 不再经过这条 useMemo 链路。
  const renderBlocks = useMemo(() => {
    const blocks = buildMessageListBlocks({
      messages,
      agentLoopNames: agentLoopNameSet,
      // 服务端可能已经说完了（sessionIsStreaming 变 false），但打字机节流
      // 还没把最后这点内容追平——block.isStreaming 驱动一大批"完成态"展示
      // 逻辑（折叠/展开、思考过程是否显示等），提前关掉会出现"字还没打完，
      // 这堆状态已经按完成态收起来了"这种跟视觉进度对不上的观感。
      sessionIsStreaming: sessionIsStreaming || isRevealingAny,
      showContexts: false,
    })
    for (const block of blocks) {
      if (block.type !== "assistant_turn") continue
      const previous = assistantMessagesCacheRef.current.get(block.key)
      if (
        previous &&
        previous.length === block.messages.length &&
        previous.every((message, index) => message === block.messages[index])
      ) {
        block.messages = previous
      } else {
        assistantMessagesCacheRef.current.set(block.key, block.messages)
      }
    }

    const activeAssistantKeys = new Set(
      blocks
        .filter((block): block is AssistantTurnRenderBlock => block.type === "assistant_turn")
        .map((block) => block.key),
    )
    for (const key of assistantMessagesCacheRef.current.keys()) {
      if (!activeAssistantKeys.has(key)) {
        assistantMessagesCacheRef.current.delete(key)
      }
    }

    return blocks
  }, [agentLoopNameSet, messages, sessionIsStreaming, isRevealingAny])

  const hasInterruptedTurn = useMemo(
    () =>
      renderBlocks.some(
        (block) =>
          block.type === "assistant_turn" &&
          block.messages.some((message) => message.status === "interrupted"),
      ),
    [renderBlocks],
  )

  const lastTurnId = useMemo(() => {
    for (let index = renderBlocks.length - 1; index >= 0; index -= 1) {
      const block = renderBlocks[index]
      if (block.type === "assistant_turn") return block.anchorId
      if (block.type === "message" && isUserMessage(block.message)) return null
    }
    return null
  }, [renderBlocks])

  // 分享页用的是 token 伪会话（share:<token>），服务端没有它的会话目录，而它的
  // 历史本来就是整份加载的：导航条目直接由已加载窗口推出来。长会话不能这么推——
  // 窗口外的发言根本没有来源，那正是要目录接口的原因。
  const isSharedSession = sessionId.startsWith("share:")
  const sharedNavItems = useMemo<TurnNavItem[]>(
    () => (isSharedSession ? turnNavItemsFromMessages(messages) : []),
    [isSharedSession, messages],
  )

  const stickyTurn = useMemo(
    () =>
      renderBlocks.find(
        (block): block is AssistantTurnRenderBlock =>
          block.type === "assistant_turn" &&
          block.anchorId === lastTurnId &&
          block.isStreaming,
      ) ?? null,
    [lastTurnId, renderBlocks],
  )
  const stickyTurnAnchorId = stickyTurn?.anchorId ?? null
  const scrollEntryId = useMemo(() => normalizeScrollEntryKey(scrollToEntryKey), [scrollToEntryKey])
  const shouldAnchorEntry = Boolean(scrollEntryId)
  const hasMessages = messages.length > 0
  const latestUserBlock = useMemo(() => {
    for (let index = renderBlocks.length - 1; index >= 0; index -= 1) {
      const block = renderBlocks[index]
      if (block.type === "message" && isUserMessage(block.message)) {
        return block
      }
    }
    return null
  }, [renderBlocks])
  const latestUserAnchorId = latestUserBlock?.anchorId ?? null
  // anchorId 是 `chat-entry-${entry_id}`——乐观发言被服务端确认时 entry_id 会
  // 从 local-user-xxx 换成正式 ID，anchorId（连带它对应的 DOM id）跟着变,这是
  // 故意的（下面 DOM 查找需要跟着这个变化去找同一行现在的新 id）。但"这一轮
  // 顶置的目标是不是还是同一条发言"这件事不能用会变的 anchorId 判断,要用
  // render_id——它是这一行消息的稳定标识,乐观态和确认态之间不会变
  // （跟 SDK 的 useMessagePin targetKey、这个文件里 revealTargetKey 用的是
  // 同一个稳定性假设）。用 anchorId 兜底只是为了纯 LLM 消息这种没有 render_id
  // 的场景。
  const latestUserStableId = latestUserBlock?.message.render_id ?? latestUserAnchorId
  const latestUserIsOptimistic = latestUserBlock?.message.entry_id?.startsWith("local-user-") ?? false
  const effectiveNewUserMessageKey = latestUserIsOptimistic
    ? latestUserBlock?.key ?? latestUserAnchorId
    : null

  const containerRef = useRef<HTMLDivElement>(null)
  const scrollContainerRef = useRef<HTMLElement | null>(null)
  const virtualPrefixRef = useRef<HTMLDivElement>(null)
  const visibleTurnsRef = useRef(new Map<string, HTMLElement>())
  const visibleBlockRowsRef = useRef(new Map<string, HTMLElement>())
  const mountedTurnElementsRef = useRef(new Map<string, HTMLElement>())
  const turnRefCallbacksRef = useRef(
    new Map<string, (element: HTMLDivElement | null) => void>(),
  )
  const intersectionObserverRef = useRef<IntersectionObserver | null>(null)
  const measuredSizeByKeyRef = useRef(new Map<string, number>())
  const measuredRowElementsRef = useRef(new Map<string, HTMLElement>())
  const rowRefCallbacksRef = useRef(
    new Map<string, (element: HTMLDivElement | null) => void>(),
  )
  const rowResizeObserverRef = useRef<ResizeObserver | null>(null)
  const boundaryAnchorRef = useRef<{
    persistentId: string
    globalBlockIndex: number
    viewportOffset: number
  } | null>(null)
  const previousStablePrefixEndRef = useRef<number | null>(null)
  const frameRef = useRef<number | null>(null)
  const startScrollFrameRef = useRef<number | null>(null)
  const startScrollTimeoutRef = useRef<number | null>(null)
  const entryScrollFrameRef = useRef<number | null>(null)
  const entryScrollTimeoutRefs = useRef<number[]>([])
  const appliedStartScrollKeyRef = useRef<string | null>(null)
  const appliedEntryScrollKeyRef = useRef<string | null>(null)
  const newTurnSpacerRef = useRef<HTMLDivElement>(null)
  const newTurnScrollFrameRef = useRef<number | null>(null)
  const newTurnScrollTimeoutRef = useRef<number | null>(null)
  const newTurnSpacerFrameRef = useRef<number | null>(null)
  const newTurnAnimationFrameRef = useRef<number | null>(null)
  const newTurnAnimationCleanupRef = useRef<(() => void) | null>(null)
  const isAnimatingNewTurnRef = useRef(false)
  /** 顶置期间是否按住了滚动库的跟随到底，用来在空白收完时交还一次。 */
  const heldStickToBottomRef = useRef(false)
  /**
   * 顶置期间我们自己最近一次把 scrollTop 写成了什么。原生 "scroll" 事件不
   * 区分谁写的——我们自己的 scrollTo/rAF 动画会触发它，用户拖滚动条/键盘
   * 翻页/触控板惯性也会触发它。拿当前 scrollTop 跟这个值比对，偏离超过
   * 容差就是别人动了它（真实的手动滚动，需要让位）；没偏离就只是自己刚才
   * 那次写入的回声，顺手再按一次 stopScroll 防止 use-stick-to-bottom 在
   * 这个间隙里抢跑（见下面 handlePinScrollEcho 的说明）。
   */
  const pinnedScrollTopRef = useRef<number | null>(null)
  /**
   * 本轮“最新发言顶置”是否仍在生效。用户点“滚动到底部”是明确放弃顶置，
   * 置 false 后 spacer 维护停止，否则它会在流式期间每帧 stopScroll 掉滚动库的
   * 跟随动画，把“滚动到底部”掐死在半路。不能只靠 observedLatestUserAnchorRef
   * 做开关：乐观 entry 被服务端 entry 替换时 placement effect 会重写它。
   */
  const newTurnPinActiveRef = useRef(false)
  const appliedNewUserMessageKeyRef = useRef<string | null>(null)
  const observedLatestUserAnchorRef = useRef<string | null>(
    latestUserIsOptimistic ? null : latestUserAnchorId,
  )
  // 专门跟踪"这一轮顶置的目标发言，本身有没有真的换成另一条"——不能复用
  // observedLatestUserAnchorRef，那个存的是会随 entry_id 确认而改变的 anchorId，
  // 乐观态确认成服务端态这个完全正常的过程本身就会让它"看起来变了"，导致
  // 下面 acknowledgedSameTarget 的判断把"确认"误判成"回滚/换了新发言"，
  // 顶置在发言刚被服务端确认的那一刻（往往在助手还没开始生成任何内容之前）
  // 就被提前释放掉——这正是"发出去顶到最上面、确认成功后又弹回去"这个 bug
  // 的根因。
  const observedLatestUserStableIdRef = useRef<string | null>(
    latestUserIsOptimistic ? null : latestUserStableId,
  )
  const [activeTurnId, setActiveTurnId] = useState<string | null>(lastTurnId)
  const [virtualScrollMargin, setVirtualScrollMargin] = useState(0)
  const [scrollContainerElement, setScrollContainerElement] = useState<HTMLElement | null>(null)
  const loadingOlderRef = useRef(false)

  // 没注入虚拟列表（SDK / <blade-chat>）时没有「虚拟前缀」，所有消息块都按常驻行渲染
  const virtualizationEnabled = Boolean(useChatEnvironment().useVirtualizer)
  const stablePrefixEnd = useMemo(
    () => (virtualizationEnabled ? findStablePrefixEnd(renderBlocks) : 0),
    [renderBlocks, virtualizationEnabled],
  )
  const stablePrefix = useMemo(
    () => renderBlocks.slice(0, stablePrefixEnd),
    [renderBlocks, stablePrefixEnd],
  )
  const { entryIdToBlockIndex, turnIdToBlockIndex } = useMemo(
    () => buildMessageListBlockIndexes(renderBlocks),
    [renderBlocks],
  )
  const { virtualizer } = useChatVirtualizer({
    count: stablePrefix.length,
    getScrollElement: () => scrollContainerElement,
    getItemKey: (index) => {
      const persistentId = stablePrefix[index]
        ? getRenderBlockPersistentId(stablePrefix[index])
        : null
      if (!persistentId) throw new Error("虚拟前缀包含缺少持久 ID 的消息块")
      return persistentId
    },
    estimateSize: (index) => {
      const block = stablePrefix[index]
      if (!block) return 120
      const persistentId = getRenderBlockPersistentId(block)
      return (
        (persistentId ? measuredSizeByKeyRef.current.get(persistentId) : undefined) ??
        estimateRenderBlockSize(block)
      )
    },
    overscan: 6,
    scrollMargin: virtualScrollMargin,
  })

  // 跨页定位的时序（点已加载的直接滚、点未加载的先定位再滚）由 agent-react 的
  // 共享 hook 负责，内置 Web 与 SDK 用同一份；这里只提供数据源、虚拟列表的挂载
  // 动作，以及定位前"先停掉自动滚动"的钩子。
  const {
    items: turnNavItems,
    activeEntryId: activeNavEntryId,
    loadingEntryId: navLoadingEntryId,
    error: navError,
    failedEntryId: navFailedEntryId,
    selectEntry: selectNavEntry,
  } = useTurnNavigation({
    sessionId,
    // 目录只在最新一条用户发言变化时重拉：往上翻页补进更早的发言、助手继续输出都
    // 不改目录，却会把正在进行的定位误判成过期。窗口被整段替换是另一回事，见 rewriteKey。
    reloadKey: latestUserSpeechEntryId(messages),
    rewriteKey: historyRewriteRevision,
    loadTurnIndex: isSharedSession
      ? undefined
      : session
        ? () => session.loadTurnIndex()
        : undefined,
    fallbackItems: sharedNavItems,
    // 会话实例还没建好时没有历史窗口可换，定位按失败处理
    locateEntry: (entryId) => session?.locateEntry(entryId) ?? Promise.resolve(false),
    // 改选一条已加载的发言时不发定位请求，前一次在途的定位得在这里作废。
    cancelPendingLocate: () => session?.cancelPendingLocate(),
    getLoadedEntryElement: (entryId) => {
      const root = containerRef.current
      return root ? findEntryAnchor(root, entryId) : null
    },
    // 已加载窗口里有这条发言就算"已加载"，哪怕它的行还在虚拟前缀的挂载范围之外：
    // 那些发言该由宿主挂出来再滚，不该发定位请求（分享页更没有定位接口）。
    isEntryLoaded: (entryId) => entryIdToBlockIndex.has(entryId),
    revealEntry: (entryId) => {
      // 目标落在虚拟前缀里时行还没挂出来：借虚拟器把它滚进视口，下一帧就能查到。
      const blockIndex = entryIdToBlockIndex.get(entryId)
      if (blockIndex === undefined || blockIndex >= stablePrefixEnd) return
      virtualizer.scrollToIndex(blockIndex, { align: "start" })
    },
    beforeSeek: () => {
      // 与旧导航一致：定位期间不能让"新轮置顶动画"和"跟随到底"继续写 scrollTop，
      // 它们会把视口从目标行上拽走。
      stopNewTurnScrollAnimation()
      stickContextRef.current?.stopScroll()
    },
  })

  // 视口跟踪给出的是助手轮的 anchorId，导航条目是用户发言的 entry id：换成它所属
  // 的那条发言，刻度轨的"正在看哪一轮"才对得上。
  const activeViewportEntryId = useMemo(() => {
    if (!activeTurnId) return null
    const blockIndex = turnIdToBlockIndex.get(activeTurnId)
    const block = blockIndex === undefined ? undefined : renderBlocks[blockIndex]
    if (block?.type === "assistant_turn") return block.userEntryId
    if (block?.type === "message" && isUserMessage(block.message)) {
      return block.message.entry_id ?? null
    }
    return null
  }, [activeTurnId, renderBlocks, turnIdToBlockIndex])

  const lastNavTurnId = turnNavItems.at(-1)?.id ?? null

  const layoutSignature = useMemo(
    () =>
      `${getMessagesMeasureSignature(messages)}|${
        postChatFollowup
          ? `${postChatFollowup.assistant_entry_id}:${postChatFollowup.recaption ?? ""}:${postChatFollowup.suggestions.join("\u0001")}`
          : ""
      }|${
        // 产物卡片也占高度：漏了它，卡片出现后虚拟列表不会重新测量这一行。
        (postChatFollowup?.final_artifacts ?? [])
          .map((artifact) => artifact.target)
          .join(",")
      }|${[...resultFeedbackByEntry.values()]
        .map((feedback) => `${feedback.assistant_entry_id}:${feedback.updated_at}`)
        .join(",")}`,
    [messages, postChatFollowup, resultFeedbackByEntry],
  )

  const followupTurnId = useMemo(() => {
    // 跟 tool_calls 一样：本轮小结是"这轮说完之后"才有意义的东西，正文还在
    // 打字的时候就冒出来，会显得比正文本身先说完，等正文/推理都追平了再放
    // 出来。
    if (isRevealingAny) return null
    if (!postChatFollowup) return null
    if (postChatFollowup.assistant_entry_id) {
      const exactBlock = renderBlocks.find(
        (block): block is AssistantTurnRenderBlock =>
          block.type === "assistant_turn" &&
          block.messages.some(
            (message) => message.entry_id === postChatFollowup.assistant_entry_id,
          ),
      )
      if (exactBlock) return exactBlock.anchorId
    }
    return lastTurnId
  }, [lastTurnId, postChatFollowup, renderBlocks, isRevealingAny])

  const captureBoundaryAnchor = useCallback(() => {
    const scrollContainer = scrollContainerRef.current
    if (!scrollContainer) return null
    const containerRect = scrollContainer.getBoundingClientRect()
    const visibleRows = visibleBlockRowsRef.current
    const mountedRows = measuredRowElementsRef.current
    const candidates = Array.from(
      visibleRows.size > 0 ? visibleRows.values() : mountedRows.values(),
      (element) => ({ element, rect: element.getBoundingClientRect() }),
    )
      .filter(({ rect }) => rect.bottom >= containerRect.top && rect.top <= containerRect.bottom)
      .sort((left, right) => left.rect.top - right.rect.top)
    const first = candidates[0]
    const persistentId = first?.element.dataset.blockId
    const globalBlockIndex = Number(first?.element.dataset.globalBlockIndex)
    if (!first || !persistentId || !Number.isInteger(globalBlockIndex)) return null
    return {
      persistentId,
      globalBlockIndex,
      viewportOffset: first.rect.top - containerRect.top,
    }
  }, [])

  const measureActiveTurn = useEffectEvent(() => {
    const container = scrollContainerRef.current
    if (!container) {
      setActiveTurnId(lastTurnId)
      return
    }
    const containerRect = container.getBoundingClientRect()
    // 从同步维护的已挂载集合里选，不用 IntersectionObserver 的相交集合：
    // 虚拟行重建时旧元素同步移除、新元素的相交回调却要下一帧才送达，
    // 间隙里测量会看不到当前 turn，高亮被旁的 turn 或 fallback 抢走一帧就是闪。
    // 视口内外的过滤由 selectActiveTurnAtViewportPosition 按 rect 自己做。
    const visibleTurns = Array.from(mountedTurnElementsRef.current, ([turnId, element]) => {
      const rect = element.getBoundingClientRect()
      return { turnId, top: rect.top, bottom: rect.bottom }
    })
    // 已滚到底时直接高亮最后一轮：上一轮还在视口里且更贴近 15% 线时，
    // 按距离规则高亮会错停在倒数第二条。
    const atBottom =
      container.scrollTop + container.clientHeight >=
      container.scrollHeight - NAV_AT_BOTTOM_EPSILON_PX
    setActiveTurnId((current) =>
      selectActiveTurnAtViewportPosition({
        visibleTurns,
        containerTop: containerRect.top,
        containerBottom: containerRect.bottom,
        fallbackTurnId: lastTurnId,
        currentTurnId: current,
        atBottom,
      }),
    )
    boundaryAnchorRef.current = captureBoundaryAnchor()
  })

  const scheduleMeasure = useEffectEvent(() => {
    if (frameRef.current != null) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      measureActiveTurn()
    })
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: scheduleMeasure 是 Effect Event；只在滚动元素因 entry key 重建时重绑。
  useEffect(() => {
    void historyLoadRevision
    scrollContainerRef.current =
      stickContextRef.current?.scrollRef.current ?? findScrollContainer(containerRef.current)
    const sc = scrollContainerRef.current
    if (!sc) return
    setScrollContainerElement(sc)

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const element = entry.target as HTMLElement
          const turnId = element.dataset.turnId
          if (turnId && entry.isIntersecting) {
            visibleTurnsRef.current.set(turnId, element)
          } else if (turnId && visibleTurnsRef.current.get(turnId) === element) {
            visibleTurnsRef.current.delete(turnId)
          }
          const persistentId = element.dataset.blockId
          if (persistentId && entry.isIntersecting) {
            visibleBlockRowsRef.current.set(persistentId, element)
          } else if (
            persistentId &&
            visibleBlockRowsRef.current.get(persistentId) === element
          ) {
            visibleBlockRowsRef.current.delete(persistentId)
          }
        }
        scheduleMeasure()
      },
      { root: sc, threshold: 0, rootMargin: "0px" },
    )
    intersectionObserverRef.current = observer
    for (const element of mountedTurnElementsRef.current.values()) observer.observe(element)
    for (const element of measuredRowElementsRef.current.values()) observer.observe(element)

    let historySentinel: HTMLDivElement | null = null
    let historyObserver: IntersectionObserver | null = null
    let historyDisposed = false
    if (onLoadOlder) {
      historySentinel = document.createElement("div")
      historySentinel.dataset.historySentinel = ""
      sc.prepend(historySentinel)
      const loadOlder = async () => {
        if (loadingOlderRef.current) return
        loadingOlderRef.current = true
        let anchorKey: string | undefined
        let anchorOffset = 0
        let height = sc.scrollHeight
        const advanced = await onLoadOlder(() => {
          const scrollerTop = sc.getBoundingClientRect().top
          const row = Array.from(sc.querySelectorAll<HTMLElement>("[data-block-id]"))
            .find((item) => item.getBoundingClientRect().bottom >= scrollerTop)
          anchorKey = row?.dataset.blockId
          anchorOffset = row ? row.getBoundingClientRect().top - scrollerTop : 0
          height = sc.scrollHeight
        }).catch(() => false)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        if (historyDisposed) return
        const anchored = anchorKey
          ? Array.from(sc.querySelectorAll<HTMLElement>("[data-block-id]"))
            .find((item) => item.dataset.blockId === anchorKey)
          : null
        if (anchored) {
          sc.scrollTop += anchored.getBoundingClientRect().top
            - sc.getBoundingClientRect().top
            - anchorOffset
        } else {
          sc.scrollTop += sc.scrollHeight - height
        }
        loadingOlderRef.current = false
        if (advanced && sc.scrollHeight <= sc.clientHeight) void loadOlder()
      }
      historyObserver = new IntersectionObserver(([entry]) => {
        if (!entry?.isIntersecting) return
        void loadOlder()
      }, { root: sc, rootMargin: "160px 0px 0px" })
      historyObserver.observe(historySentinel)
    }

    sc.addEventListener("scroll", scheduleMeasure, { passive: true })
    window.addEventListener("resize", scheduleMeasure)
    scheduleMeasure()
    return () => {
      observer.disconnect()
      historyDisposed = true
      loadingOlderRef.current = false
      historyObserver?.disconnect()
      historySentinel?.remove()
      if (intersectionObserverRef.current === observer) {
        intersectionObserverRef.current = null
      }
      visibleTurnsRef.current.clear()
      visibleBlockRowsRef.current.clear()
      sc.removeEventListener("scroll", scheduleMeasure)
      window.removeEventListener("resize", scheduleMeasure)
      if (frameRef.current != null) {
        window.cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    }
  }, [scrollEntryId, onLoadOlder, historyLoadRevision])

  // biome-ignore lint/correctness/useExhaustiveDependencies: scheduleMeasure 是 Effect Event，React 要求不放进依赖数组。
  const getTurnElementRef = useCallback(
    (turnId: string) => {
      const existing = turnRefCallbacksRef.current.get(turnId)
      if (existing) return existing
      const callback = (element: HTMLDivElement | null) => {
        const previous = mountedTurnElementsRef.current.get(turnId)
        if (previous && previous !== element) {
          intersectionObserverRef.current?.unobserve(previous)
          if (visibleTurnsRef.current.get(turnId) === previous) {
            visibleTurnsRef.current.delete(turnId)
          }
        }
        if (element) {
          mountedTurnElementsRef.current.set(turnId, element)
          intersectionObserverRef.current?.observe(element)
        } else {
          mountedTurnElementsRef.current.delete(turnId)
          visibleTurnsRef.current.delete(turnId)
          turnRefCallbacksRef.current.delete(turnId)
        }
        scheduleMeasure()
      }
      turnRefCallbacksRef.current.set(turnId, callback)
      return callback
    },
    [],
  )

  const getMeasuredRowRef = useCallback(
    (block: RenderBlock, globalBlockIndex: number, isVirtual: boolean) => {
      const persistentId = getRenderBlockPersistentId(block)
      const callbackKey = `${persistentId ?? block.key}:${globalBlockIndex}:${isVirtual ? "virtual" : "resident"}`
      const existing = rowRefCallbacksRef.current.get(callbackKey)
      if (existing) return existing

      const callback = (element: HTMLDivElement | null) => {
        const previous = persistentId
          ? measuredRowElementsRef.current.get(persistentId)
          : undefined
        if (previous && previous !== element) rowResizeObserverRef.current?.unobserve(previous)
        if (previous && previous !== element) {
          intersectionObserverRef.current?.unobserve(previous)
          visibleBlockRowsRef.current.delete(persistentId ?? "")
        }
        if (isVirtual) virtualizer.measureElement(element)

        if (persistentId && element) {
          measuredRowElementsRef.current.set(persistentId, element)
          measuredSizeByKeyRef.current.set(
            persistentId,
            element.getBoundingClientRect().height,
          )
          rowResizeObserverRef.current?.observe(element)
          intersectionObserverRef.current?.observe(element)
        } else if (persistentId) {
          measuredRowElementsRef.current.delete(persistentId)
          visibleBlockRowsRef.current.delete(persistentId)
          rowRefCallbacksRef.current.delete(callbackKey)
        }
      }
      rowRefCallbacksRef.current.set(callbackKey, callback)
      return callback
    },
    [virtualizer],
  )

  // 虚拟前缀之前还有别的内容（如空态提示、加载占位），虚拟定位必须计入它的真实偏移。
  // 思考增量只改变不换行的字数标签，不改变列表高度；不能让每个 delta 都重测整段历史。
  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutSignature 和 stickyTurnAnchorId 会改变前缀的实际顶部偏移。
  useLayoutEffect(() => {
    const prefix = virtualPrefixRef.current
    const scrollContainer = scrollContainerElement
    if (!prefix || !scrollContainer || stablePrefixEnd === 0) {
      setVirtualScrollMargin(0)
      return
    }
    const nextMargin =
      prefix.getBoundingClientRect().top -
      scrollContainer.getBoundingClientRect().top +
      scrollContainer.scrollTop
    setVirtualScrollMargin((current) =>
      Math.abs(current - nextMargin) > 0.5 ? nextMargin : current,
    )
  }, [layoutSignature, scrollContainerElement, stablePrefixEnd, stickyTurnAnchorId])

  const restoreBoundaryAnchor = useEffectEvent(
    (anchor: NonNullable<typeof boundaryAnchorRef.current>) => {
      const root = containerRef.current
      const scrollContainer = scrollContainerRef.current
      if (!root || !scrollContainer) return

      const adjust = () => {
        const target = Array.from(
          root.querySelectorAll<HTMLElement>("[data-block-id]"),
        ).find((element) => element.dataset.blockId === anchor.persistentId)
        if (!target) return false
        const currentOffset =
          target.getBoundingClientRect().top - scrollContainer.getBoundingClientRect().top
        const drift = currentOffset - anchor.viewportOffset
        scrollContainer.scrollTop += drift
        // 顶置还生效时，这次写入也要更新 pinnedScrollTopRef——不然下面那个
        // 监听原生 scroll 事件的 effect 会把这次"锚点上方漂移修正"误判成
        // "用户在自己手动滚动"，当场把顶置释放掉；释放后下一个打字机节流帧
        // 又会重新建立顶置、再触发一次跳转，来回拉扯就是抖动。这个误判只有
        // 锚点上方真的压着历史内容时才会触发——第一条发言前面没有历史，
        // stablePrefixEnd 不会变化，这个 effect 根本不会跑；第二条及以后
        // 前面已经有真实历史，才会命中，这也是抖动只在第二条发言之后出现
        // 的原因。
        if (newTurnPinActiveRef.current) pinnedScrollTopRef.current = scrollContainer.scrollTop
        return true
      }

      if (adjust()) return
      if (anchor.globalBlockIndex < stablePrefixEnd) {
        virtualizer.scrollToIndex(anchor.globalBlockIndex, { align: "start" })
      }
      window.requestAnimationFrame(adjust)
    },
  )

  // 边界移动前保存逻辑锚点，移动后用同一持久 block 恢复阅读位置。
  // biome-ignore lint/correctness/useExhaustiveDependencies: restoreBoundaryAnchor 是 Effect Event，React 要求不放进依赖数组。
  useLayoutEffect(() => {
    const previousStablePrefixEnd = previousStablePrefixEndRef.current
    // 新发言的滚动动画每帧都会重新定位，此时恢复旧锚点只会把画面拽回去。
    if (
      previousStablePrefixEnd !== null &&
      previousStablePrefixEnd !== stablePrefixEnd &&
      boundaryAnchorRef.current &&
      !isAnimatingNewTurnRef.current
    ) {
      restoreBoundaryAnchor(boundaryAnchorRef.current)
    }
    previousStablePrefixEndRef.current = stablePrefixEnd
    boundaryAnchorRef.current = captureBoundaryAnchor()
  }, [captureBoundaryAnchor, stablePrefixEnd])

  // biome-ignore lint/correctness/useExhaustiveDependencies: lastTurnId and layoutSignature are intentional triggers to re-measure
  useEffect(() => {
    scheduleMeasure()
  }, [lastTurnId, layoutSignature])

  const stopNewTurnScrollAnimation = useCallback(() => {
    if (newTurnAnimationFrameRef.current != null) {
      window.cancelAnimationFrame(newTurnAnimationFrameRef.current)
      newTurnAnimationFrameRef.current = null
    }
    newTurnAnimationCleanupRef.current?.()
    newTurnAnimationCleanupRef.current = null
    isAnimatingNewTurnRef.current = false
  }, [])

  const scrollToSessionStart = useEffectEvent(() => {
    const container = scrollContainerRef.current ?? findScrollContainer(containerRef.current)
    if (!container) return
    stopNewTurnScrollAnimation()
    container.scrollTo({ top: 0, behavior: "auto" })
    setActiveTurnId(null)
  })

  const updateNewTurnSpacer = useEffectEvent((anchorId: string) => {
    const root = containerRef.current
    const spacer = newTurnSpacerRef.current
    if (!root || !spacer) return null
    const found = root.ownerDocument.getElementById(anchorId)
    const target = found && root.contains(found) ? found : null
    if (!target) return null
    const container = scrollContainerRef.current ?? findScrollContainer(root)
    if (!container) return null

    const containerRect = container.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    const stickyStatus = root.querySelector<HTMLElement>("[data-sticky-status-bar='true']")
    const stickyStyle = stickyStatus ? getComputedStyle(stickyStatus) : null
    const margin = calculateStickyAwareMargin(
      stickyStatus?.getBoundingClientRect().height ?? 0,
      stickyStyle ? Number.parseFloat(stickyStyle.marginBottom) || 0 : 0,
    )
    const targetScrollTop = calculateAnchoredScrollTop({
      scrollTop: container.scrollTop,
      containerTop: containerRect.top,
      targetTop: targetRect.top,
      margin,
    })
    const spacerHeight = calculateTrailingSpacerHeight({
      targetScrollTop,
      scrollHeight: container.scrollHeight - spacer.getBoundingClientRect().height,
      clientHeight: container.clientHeight,
      currentScrollTop: container.scrollTop,
    })
    spacer.style.height = `${spacerHeight}px`
    // 这块空白让“发言贴顶”正好落在滚动条最底部，use-stick-to-bottom 会据此
    // 认定用户想跟随流式，重新接管滚动：它按内容增量往下弹，我们按锚点收空白
    // 把页面夹回来，就是持续抖动。空白还在时把它按住，锚点由我们独占。
    const stick = stickContextRef.current
    if (spacerHeight > 0) {
      if (stick?.state.isAtBottom) stick.stopScroll()
      heldStickToBottomRef.current = true
    } else if (heldStickToBottomRef.current) {
      // 空白从"有"收到"没有"——回复内容已经长到填满/超出一屏，顶置这轮的
      // 任务完成，真正释放顶置（releaseNewTurnPin），不能只清
      // heldStickToBottomRef：调用方 scheduleNewTurnSpacerUpdate 在打字机
      // 节流的每一帧都会重新调用这个函数，只要 newTurnPinActiveRef 还是
      // true 就会继续把 targetScrollTop 算出来并强制 scrollTo 回锚点位置——
      // 回复一旦比一屏长（比如一张大表格），空白早早收完之后这个强制回位
      // 每帧都在触发，用户想手动往下滚看后面的内容会被立刻纠正回去，观感
      // 就是"生成过程中滑不下去、也不跟着生成节奏走"。真正释放之后
      // newTurnPinActiveRef 变 false，scheduleNewTurnSpacerUpdate 下一次调用
      // 会在最前面直接短路，不再打扰用户接下来的手动滚动——用户停在哪就
      // 停在哪，之后新增内容要不要跟着滚交给用户自己滚动/或者
      // use-stick-to-bottom 原生的贴底判定决定。
      // 只在这个"曾经顶住、现在收完"的转折点触发一次，不能只看
      // "spacerHeight 当前是不是 0"：刚建立顶置的第一帧，历史内容本来就
      // 可能已经让整份文档够长（spacerHeight 天然就是 0），这时候还没有
      // 真的把新发言滚上去过，不能提前放弃这一次的落位。
      heldStickToBottomRef.current = false
      releaseNewTurnPin()
    }
    return { container, targetScrollTop }
  })

  const scheduleNewTurnSpacerUpdate = useEffectEvent(() => {
    const anchorId = observedLatestUserAnchorRef.current
    if (!newTurnPinActiveRef.current) return
    if (!appliedNewUserMessageKeyRef.current || !anchorId) return
    if (newTurnSpacerFrameRef.current != null) {
      window.cancelAnimationFrame(newTurnSpacerFrameRef.current)
    }
    newTurnSpacerFrameRef.current = window.requestAnimationFrame(() => {
      newTurnSpacerFrameRef.current = null
      // 这里不能只调 updateNewTurnSpacer——那个只负责收缩锚点"下方"的尾部
      // spacer，补偿的是"回复内容变多了"这种增长。锚点"上方"如果还压着一大段
      // 虚拟压缩的历史（stablePrefix，用 estimateSize 估算高度占位、还没真实
      // 挂载测量过），一旦顶置把锚点滚到视口顶部附近、这些历史行的边界几行
      // 因为落进 overscan 范围而第一次真实挂载测量，估算值被修正，虚拟列表
      // 总高度一变，锚点在容器里的真实位置也会跟着挪——这时候只收尾部 spacer
      // 完全没用，因为问题出在锚点上方，不是下方。必须重新用 placeLatestUserAtTop
      // 找锚点当前的真实位置、重新把滚动条钉过去；锚点位置没变时这就是个
      // 无害的空操作（目标值等于当前值），不会在正常的尾部内容增长时多余地
      // 重新滚动或播放动画。
      placeLatestUserAtTop(anchorId)
    })
  })

  // 行内容真正换行或展开时才维护高度；折叠态的逐字增量不会触发 ResizeObserver。
  // biome-ignore lint/correctness/useExhaustiveDependencies: scheduleMeasure 和 scheduleNewTurnSpacerUpdate 都是 Effect Event。
  useEffect(() => {
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const element = entry.target as HTMLElement
        const persistentId = element.dataset.blockId
        if (!persistentId) continue
        measuredSizeByKeyRef.current.set(
          persistentId,
          element.getBoundingClientRect().height,
        )
      }
      scheduleMeasure()
      scheduleNewTurnSpacerUpdate()
    })
    rowResizeObserverRef.current = observer
    for (const element of measuredRowElementsRef.current.values()) observer.observe(element)
    return () => {
      observer.disconnect()
      if (rowResizeObserverRef.current === observer) rowResizeObserverRef.current = null
    }
  }, [])

  // 自己驱动滚动而不用原生 smooth：回复流式渲染时布局一直在变，
  // 每帧要重新测目标位置，原生动画会停在过时的位置上。
  const animateNewTurnScroll = useEffectEvent(
    (container: HTMLElement, anchorId: string, targetScrollTop: number) => {
      stopNewTurnScrollAnimation()
      const fromScrollTop = container.scrollTop
      const startedAt = performance.now()
      isAnimatingNewTurnRef.current = true

      // 滚轮和触摸即使没滚动成功（已经到边界）也是明确的接管意图，当场让位。
      const abortByUser = () => stopNewTurnScrollAnimation()
      container.addEventListener("wheel", abortByUser, { passive: true })
      container.addEventListener("touchstart", abortByUser, { passive: true })
      newTurnAnimationCleanupRef.current = () => {
        container.removeEventListener("wheel", abortByUser)
        container.removeEventListener("touchstart", abortByUser)
      }

      let latestTarget = targetScrollTop
      let currentFrom = fromScrollTop
      let currentStartedAt = startedAt
      let writtenScrollTop: number | null = null
      const step = (now: number) => {
        newTurnAnimationFrameRef.current = null
        // 上一帧写进去的位置被别人改了，说明用户在自己滚（拖滚动条、键盘翻页等
        // 不发 wheel 的方式也包含在内），让位给他。
        if (
          writtenScrollTop !== null &&
          Math.abs(container.scrollTop - writtenScrollTop) > MANUAL_SCROLL_TOLERANCE_PX
        ) {
          stopNewTurnScrollAnimation()
          return
        }
        const nextTarget = updateNewTurnSpacer(anchorId)?.targetScrollTop ?? latestTarget
        // 目标锚点位置中途大幅挪动时（典型场景：虚拟列表把锚点上方一段还在用
        // estimateSize 估算高度的历史行第一次真实挂载测量，估算值被修正，总
        // 高度一变锚点跟着挪），不能直接拿新目标去套用"从最初位置起算"的缓动
        // 曲线——那样等于在原本快走完的进度上强行叠加一大截新距离，缓出曲线
        // 后段本来就接近终点、对新距离几乎不再有平滑效果，观感就是一帧内
        // 直接"贴"过去，跟真的瞬间跳变没区别。目标一旦挪动超过容差，就把这
        // 一帧写入前的当前位置当成新起点、现在这一刻当成新的开始时间，让缓动
        // 重新从"这里"平滑地走到新目标，而不是从"动画最初的起点"硬套。
        if (Math.abs(nextTarget - latestTarget) > MANUAL_SCROLL_TOLERANCE_PX) {
          currentFrom = writtenScrollTop ?? container.scrollTop
          currentStartedAt = now
        }
        latestTarget = nextTarget
        const elapsedMs = now - currentStartedAt
        container.scrollTop = calculateAnimatedScrollTop({
          fromScrollTop: currentFrom,
          targetScrollTop: latestTarget,
          elapsedMs,
        })
        // 读回真实值：浏览器会按物理像素取整，也可能把目标夹到可滚动范围内。
        writtenScrollTop = container.scrollTop
        pinnedScrollTopRef.current = writtenScrollTop
        if (elapsedMs < NEW_TURN_SCROLL_DURATION_MS) {
          newTurnAnimationFrameRef.current = window.requestAnimationFrame(step)
          return
        }
        stopNewTurnScrollAnimation()
      }
      newTurnAnimationFrameRef.current = window.requestAnimationFrame(step)
    },
  )

  const placeLatestUserAtTop = useEffectEvent((anchorId: string) => {
    const placement = updateNewTurnSpacer(anchorId)
    if (!placement) return false
    const { container, targetScrollTop } = placement
    stickContextRef.current?.stopScroll()
    setActiveTurnId(null)
    if (
      shouldAnimateNewTurnScroll({
        fromScrollTop: container.scrollTop,
        targetScrollTop,
        clientHeight: container.clientHeight,
        prefersReducedMotion: prefersReducedMotion(),
      })
    ) {
      animateNewTurnScroll(container, anchorId, targetScrollTop)
      return true
    }
    stopNewTurnScrollAnimation()
    pinnedScrollTopRef.current = targetScrollTop
    container.scrollTo({ top: targetScrollTop, behavior: "auto" })
    return true
  })

  const cancelPendingNewTurnScroll = useCallback(() => {
    const hadPending =
      newTurnScrollFrameRef.current != null || newTurnScrollTimeoutRef.current != null
    if (newTurnScrollFrameRef.current != null) {
      window.cancelAnimationFrame(newTurnScrollFrameRef.current)
      newTurnScrollFrameRef.current = null
    }
    if (newTurnScrollTimeoutRef.current != null) {
      window.clearTimeout(newTurnScrollTimeoutRef.current)
      newTurnScrollTimeoutRef.current = null
    }
    // 取消掉还没执行的滚动就等于这次没做成，去重守卫要跟着回退，
    // 否则开发环境 StrictMode 重放 effect 时会永久跳过这次滚动。
    if (hadPending) {
      appliedNewUserMessageKeyRef.current = null
      observedLatestUserAnchorRef.current = null
      observedLatestUserStableIdRef.current = null
      pinnedScrollTopRef.current = null
    }
  }, [])

  /**
   * 释放“最新发言顶置”：用户点“滚动到底部”时顶置使命结束。取消待执行的
   * 顶置滚动/动画，收掉尾部空白，关掉 spacer 维护，让滚动库的 scrollToBottom
   * 动画不再被 updateNewTurnSpacer 的 stopScroll 打断。
   * 不回退去重守卫（applied/observed）：释放后锚点变化（乐观 entry 被服务端
   * entry 替换）不应该重新触发顶置；下一次真实发言会重新开启。
   */
  const releaseNewTurnPin = useCallback(() => {
    if (!newTurnPinActiveRef.current) return
    newTurnPinActiveRef.current = false
    if (newTurnScrollFrameRef.current != null) {
      window.cancelAnimationFrame(newTurnScrollFrameRef.current)
      newTurnScrollFrameRef.current = null
    }
    if (newTurnScrollTimeoutRef.current != null) {
      window.clearTimeout(newTurnScrollTimeoutRef.current)
      newTurnScrollTimeoutRef.current = null
    }
    if (newTurnSpacerFrameRef.current != null) {
      window.cancelAnimationFrame(newTurnSpacerFrameRef.current)
      newTurnSpacerFrameRef.current = null
    }
    stopNewTurnScrollAnimation()
    heldStickToBottomRef.current = false
    pinnedScrollTopRef.current = null
    const spacer = newTurnSpacerRef.current
    if (spacer) {
      const currentHeight = spacer.getBoundingClientRect().height
      if (currentHeight > 0) {
        // 回复很短、还没等到内容自然长满一屏、spacer 还很大就说完了（比如
        // 服务端很快就返回 chat:end）——这时候直接把 spacer 瞬间归零，
        // scrollHeight 会在同一帧里骤降这么多，浏览器会把 scrollTop 硬夹回
        // 新的可滚动范围内，观感就是页面"哗"一下弹走（真实长会话里实测到
        // 这个瞬间弹跳能有好几千像素）。给这一次归零单独套一个短暂的 CSS
        // 过渡，让浏览器的夹紧跟着这个过渡逐帧发生，看起来是平滑地收下去，
        // 不是瞬间跳走。过渡结束后清掉 transition，不影响生成期间
        // updateNewTurnSpacer 每一帧直接赋值高度的正常路径。
        spacer.style.transition = "height 220ms ease-out"
        spacer.style.height = "0px"
        window.setTimeout(() => {
          if (newTurnSpacerRef.current === spacer) spacer.style.transition = ""
        }, 240)
      } else {
        spacer.style.height = "0px"
      }
    }
  }, [stopNewTurnScrollAnimation])

  useEffect(
    () => () => {
      cancelPendingNewTurnScroll()
      stopNewTurnScrollAnimation()
    },
    [cancelPendingNewTurnScroll, stopNewTurnScrollAnimation],
  )

  // 顶置整段生效期间（不只是发言那一下的跳转动画）持续监听原生 scroll 事件，
  // 解决两个问题：
  //
  // 1）"生成到一定程度之前拖不动滚动条"——旧代码只在 animateNewTurnScroll
  //    那次一次性跳转动画里挂了 wheel/touchstart 的让位监听，动画一结束
  //    （或者根本没走动画分支）就没人再听用户的手动滚动了；只要 spacer 还没
  //    收完，updateNewTurnSpacer 每一帧都会把 scrollTop 强制纠正回锚点，用户
  //    拖滚动条这种不发 wheel/touchstart、只体现为 scrollTop 被改的操作,
  //    完全没有退出通道。这里用 pinnedScrollTopRef 记录"我们自己刚写成了
  //    什么"，一旦观测到的 scrollTop 跟这个值对不上（容差之外）,不管是滚轮、
  //    触控板惯性还是拖滚动条,一律当场释放顶置。
  //
  // 2）"上下抖动"——use-stick-to-bottom 内部的 handleScroll 是异步的
  //    （scroll 事件到 isAtBottom 重新被掰回 true 之间隔着一个 1ms 的
  //    setTimeout），跟我们自己在 updateNewTurnSpacer 里"只在偶尔几个时机
  //    调 stopScroll"的节奏对不上：这个间隙里它把 isAtBottom 掰回 true 后,
  //    下一次内容增长它会用自己的弹簧动画抢着滚到底,我们要等到自己下一次
  //    rAF 才发现、纠正回去——来回拉扯就是抖动。这里只要观测到的 scrollTop
  //    没有偏离我们自己写的值（说明这次 scroll 事件就是我们自己那次写入的
  //    回声，不是真实的手动滚动），就顺手再按一次 stopScroll，把重新武装的
  //    窗口从"等我们自己下一次调度"缩短到"下一个 scroll 事件"，不给它可乘之机。
  useEffect(() => {
    const container = scrollContainerElement
    if (!container) return
    const handleScroll = () => {
      if (!newTurnPinActiveRef.current) return
      if (pinnedScrollTopRef.current == null) return
      if (Math.abs(container.scrollTop - pinnedScrollTopRef.current) > MANUAL_SCROLL_TOLERANCE_PX) {
        releaseNewTurnPin()
        return
      }
      stickContextRef.current?.stopScroll()
    }
    container.addEventListener("scroll", handleScroll, { passive: true })
    return () => container.removeEventListener("scroll", handleScroll)
  }, [scrollContainerElement, releaseNewTurnPin])

  // 这里不能带 cleanup：重渲染会在滚动帧执行前把它取消掉，新发言就永远停在原地。
  // 待执行的帧统一由 cancelPendingNewTurnScroll 在下一次发言和卸载时清理。
  // biome-ignore lint/correctness/useExhaustiveDependencies: placeLatestUserAtTop 是 Effect Event，React 要求不放进依赖数组。
  useEffect(() => {
    if (!effectiveNewUserMessageKey) {
      // 服务端确认会把 local-user 行替换成同一个 render_id 的服务端行，但
      // anchorId（`chat-entry-${entry_id}`）本身会跟着 entry_id 一起变——用
      // anchorId 判断"是不是同一条发言"，会把"确认"误判成"回滚/换了新发言"：
      // 这个判断要用 render_id（latestUserStableId），确认前后不变；真正回滚
      // 时 latestUserStableId 才会退回上一行，才释放 spacer。
      const acknowledgedSameTarget =
        newTurnPinActiveRef.current &&
        latestUserStableId != null &&
        observedLatestUserStableIdRef.current === latestUserStableId
      observedLatestUserStableIdRef.current = latestUserStableId
      observedLatestUserAnchorRef.current = latestUserAnchorId
      // 用户发言被服务端确认/替换的时机跟"回复是不是还在生成"是两条独立的时间线——
      // 之前只看前者，回复其实还在流式往下写的时候就把顶置释放掉了：spacer 被
      // 一下子清零，use-stick-to-bottom 发现自己"在底部"，对接下来还在涌入的
      // 内容直接跟着往下弹，就是"顶到最上面又弹下去"这个 bug。
      //
      // 加了打字机式显示节流之后，"回复是不是还在生成"这件事本身也拆成了两条
      // 独立时间线：sessionIsStreaming 是服务端真的有没有在生成，isRevealingAny
      // 是打字机节流有没有追平已到达的内容——服务端可能已经说完了
      // （sessionIsStreaming 变 false），但节流还在慢慢播最后那点差量。这时候
      // releaseNewTurnPin 照样会把 spacer 立刻清零，跟上面同一个 bug 又犯了一遍，
      // 只是触发条件从"服务端还在吐字"变成了"节流还没追平"。两个信号都要等到
      // 熄灭才能真正算"这轮彻底显示完了"。
      //
      // 锚点还没被回滚（acknowledgedSameTarget 为真）且回复仍在生成/追平中时
      // 才继续保持顶置；只要锚点真的变了（回滚），或者两个信号都熄灭了，就该
      // 释放——写成 && 会让锚点没回滚的正常场景（哪怕回复早就生成完了）永远
      // 进不了释放分支，顶置泄漏到下一轮，正常结束的短回复反而滚不回底部。
      if (!acknowledgedSameTarget || (!sessionIsStreaming && !isRevealingAny)) releaseNewTurnPin()
      return
    }
    if (appliedNewUserMessageKeyRef.current === effectiveNewUserMessageKey) {
      observedLatestUserAnchorRef.current = latestUserAnchorId
      observedLatestUserStableIdRef.current = latestUserStableId
      return
    }
    if (!latestUserAnchorId || observedLatestUserAnchorRef.current === latestUserAnchorId) return

    // 先取消上一轮再置守卫：取消会回退守卫，顺序反了就把这一轮的守卫也清掉了。
    cancelPendingNewTurnScroll()
    appliedNewUserMessageKeyRef.current = effectiveNewUserMessageKey
    observedLatestUserAnchorRef.current = latestUserAnchorId
    observedLatestUserStableIdRef.current = latestUserStableId
    newTurnPinActiveRef.current = true
    newTurnScrollFrameRef.current = window.requestAnimationFrame(() => {
      newTurnScrollFrameRef.current = null
      if (placeLatestUserAtTop(latestUserAnchorId)) return
      newTurnScrollTimeoutRef.current = window.setTimeout(() => {
        newTurnScrollTimeoutRef.current = null
        placeLatestUserAtTop(latestUserAnchorId)
      }, 80)
    })
  }, [
    cancelPendingNewTurnScroll,
    effectiveNewUserMessageKey,
    isRevealingAny,
    latestUserAnchorId,
    latestUserStableId,
    releaseNewTurnPin,
    sessionIsStreaming,
  ])

  // 回复增长时逐步收回多余空白，但不改变用户当前的手动阅读位置。
  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutSignature 是唯一触发条件；scheduleNewTurnSpacerUpdate 是 Effect Event。
  useEffect(() => {
    scheduleNewTurnSpacerUpdate()
    return () => {
      if (newTurnSpacerFrameRef.current != null) {
        window.cancelAnimationFrame(newTurnSpacerFrameRef.current)
        newTurnSpacerFrameRef.current = null
      }
    }
  }, [layoutSignature])

  // 打字机式显示节流按帧推进正文/推理，是逐字增量、不改变换行前的行高——上面
  // 那个 ResizeObserver 只在真正换行/展开时才触发（layoutSignature 同理，故意
  // 不跟着逐字增量变，避免每个 delta 都重测整段虚拟列表）。这导致 spacer 只有
  // 在内容真正长出新的一行时才收缩一次，追不上节流本身"每帧一点点"的视觉增长
  // 节奏，顶置的发言看起来会随着下面内容变高而慢慢往上漂。这里单独接一路，只
  // 在顶置生效期间跟着节流的每一帧重新收一次 spacer，不去碰 layoutSignature，
  // 不影响虚拟列表的测量频率。
  // biome-ignore lint/correctness/useExhaustiveDependencies: scheduleNewTurnSpacerUpdate 是 Effect Event。
  useEffect(() => {
    if (!newTurnPinActiveRef.current) return
    scheduleNewTurnSpacerUpdate()
  }, [contentReveal.displayedText, reasoningReveal.displayedText])

  // 只在卸载时清理定位任务。依赖变化时若 key 已登记，重新执行的 effect
  // 会直接返回；此时取消上一轮 rAF 会让定位永久丢失。StrictMode 的模拟
  // 卸载还需重置 key，让下一轮挂载重新安排定位。
  useEffect(() => () => {
    if (startScrollFrameRef.current != null) {
      window.cancelAnimationFrame(startScrollFrameRef.current)
      startScrollFrameRef.current = null
    }
    if (startScrollTimeoutRef.current != null) {
      window.clearTimeout(startScrollTimeoutRef.current)
      startScrollTimeoutRef.current = null
    }
    if (entryScrollFrameRef.current != null) {
      window.cancelAnimationFrame(entryScrollFrameRef.current)
      entryScrollFrameRef.current = null
    }
    for (const timeoutId of entryScrollTimeoutRefs.current) {
      window.clearTimeout(timeoutId)
    }
    entryScrollTimeoutRefs.current = []
    appliedStartScrollKeyRef.current = null
    appliedEntryScrollKeyRef.current = null
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: scrollToSessionStart 是 Effect Event，React 要求不放进依赖数组。
  useEffect(() => {
    if (!scrollToStartKey || !hasMessages) {
      if (startScrollFrameRef.current != null) window.cancelAnimationFrame(startScrollFrameRef.current)
      if (startScrollTimeoutRef.current != null) window.clearTimeout(startScrollTimeoutRef.current)
      startScrollFrameRef.current = null
      startScrollTimeoutRef.current = null
      appliedStartScrollKeyRef.current = null
      return
    }
    const applyKey = scrollToStartKey
    if (appliedStartScrollKeyRef.current === applyKey) return
    appliedStartScrollKeyRef.current = applyKey
    if (startScrollFrameRef.current != null) {
      window.cancelAnimationFrame(startScrollFrameRef.current)
    }
    if (startScrollTimeoutRef.current != null) {
      window.clearTimeout(startScrollTimeoutRef.current)
    }
    startScrollFrameRef.current = window.requestAnimationFrame(() => {
      startScrollFrameRef.current = null
      scrollToSessionStart()
      startScrollTimeoutRef.current = window.setTimeout(() => {
        startScrollTimeoutRef.current = null
        scrollToSessionStart()
      }, 80)
    })
  }, [hasMessages, scrollToStartKey])

  const scrollToEntry = useEffectEvent((entryId: string) => {
    const root = containerRef.current
    if (!root) return false
    const blockIndex = entryIdToBlockIndex.get(entryId)
    const target =
      findEntryAnchor(root, entryId) ??
      (blockIndex === undefined
        ? null
        : Array.from(
            root.querySelectorAll<HTMLElement>("[data-global-block-index]"),
          ).find(
            (element) => Number(element.dataset.globalBlockIndex) === blockIndex,
          ) ?? null)
    if (!target) return false
    stickContextRef.current?.stopScroll()
    stopNewTurnScrollAnimation()
    const container = scrollContainerRef.current ?? findScrollContainer(root)
    if (container) {
      const containerRect = container.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      container.scrollTo({
        top: calculateAnchoredScrollTop({
          scrollTop: container.scrollTop,
          containerTop: containerRect.top,
          targetTop: targetRect.top,
        }),
        behavior: "auto",
      })
    } else {
      target.scrollIntoView({ behavior: "auto", block: "start" })
    }
    setActiveTurnId(target.dataset.turnId ?? null)
    return true
  })

  const getAnchorTargetScrollTop = useCallback<GetTargetScrollTop>(
    (defaultTargetScrollTop, { scrollElement, contentElement }) => {
      if (!scrollEntryId) return defaultTargetScrollTop
      const target = findEntryAnchor(contentElement, scrollEntryId)
      if (!target) return defaultTargetScrollTop
      const containerRect = scrollElement.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      return calculateAnchoredScrollTop({
        scrollTop: scrollElement.scrollTop,
        containerTop: containerRect.top,
        targetTop: targetRect.top,
      })
    },
    [scrollEntryId],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: scrollToEntry 和 scrollToSessionStart 是 Effect Event，React 要求不放进依赖数组。
  useEffect(() => {
    if (appliedEntryScrollKeyRef.current !== scrollEntryId) {
      if (entryScrollFrameRef.current != null) window.cancelAnimationFrame(entryScrollFrameRef.current)
      for (const timeoutId of entryScrollTimeoutRefs.current) window.clearTimeout(timeoutId)
      entryScrollFrameRef.current = null
      entryScrollTimeoutRefs.current = []
      appliedEntryScrollKeyRef.current = null
    }
    if (!scrollEntryId || !hasMessages) return
    const entryId = scrollEntryId
    const blockIndex = entryIdToBlockIndex.get(entryId)
    const isVirtualTarget = blockIndex !== undefined && blockIndex < stablePrefixEnd
    // 虚拟器尚未拿到当前滚动元素时 scrollToIndex 是空操作，等挂载完成后再消费这个 key。
    if (
      isVirtualTarget &&
      (!scrollContainerElement || scrollContainerElement !== scrollContainerRef.current)
    ) return
    const applyKey = scrollEntryId
    if (appliedEntryScrollKeyRef.current === applyKey) return
    appliedEntryScrollKeyRef.current = applyKey
    if (entryScrollFrameRef.current != null) {
      window.cancelAnimationFrame(entryScrollFrameRef.current)
    }
    for (const timeoutId of entryScrollTimeoutRefs.current) {
      window.clearTimeout(timeoutId)
    }
    entryScrollTimeoutRefs.current = []
    if (isVirtualTarget) {
      virtualizer.scrollToIndex(blockIndex, { align: "start" })
    }
    entryScrollFrameRef.current = window.requestAnimationFrame(() => {
      entryScrollFrameRef.current = null
      const attempts = [0, 60, 160, 360, 700, 1200]
      let matched = false
      for (const delay of attempts) {
        const timeoutId = window.setTimeout(() => {
          matched = scrollToEntry(entryId) || matched
        }, delay)
        entryScrollTimeoutRefs.current.push(timeoutId)
      }
      const fallbackId = window.setTimeout(() => {
        entryScrollTimeoutRefs.current = []
        if (!matched && !scrollToEntry(entryId)) {
          scrollToSessionStart()
        }
      }, 1400)
      entryScrollTimeoutRefs.current.push(fallbackId)
    })
  }, [
    entryIdToBlockIndex,
    hasMessages,
    scrollContainerElement,
    scrollEntryId,
    stablePrefixEnd,
    virtualizer,
  ])

  return (
    <div
      ref={containerRef}
      part="messages"
      className={`blade-chat-messages relative min-h-0 flex-1 ${customization?.classNames?.messageListRoot ?? ""}`}
    >
      {!isPreparing && (sessionIsStreaming || isRevealingAny) ? (
        <output className="sr-only">正在生成回复</output>
      ) : null}
      {turnNavItems.length > 1 ? (
        <TurnNavRail
          items={turnNavItems}
          // 视口所在的那一轮优先；没有测量结果时（还没滚动过、或正在定位）用选中/最后一条。
          activeTurnId={activeViewportEntryId ?? activeNavEntryId ?? lastNavTurnId}
          onSelectTurn={selectNavEntry}
          loadingTurnId={navLoadingEntryId}
          error={navError}
          failedTurnId={navFailedEntryId}
        />
      ) : null}
      <StickToBottom
        key={scrollEntryId ?? "latest"}
        contextRef={stickContextRef}
        className="h-full overflow-y-hidden"
        initial={shouldAnchorEntry ? "instant" : "instant"}
        resize={stickyTurn ? { damping: 0.8, stiffness: 0.08, mass: 1 } : "instant"}
        targetScrollTop={shouldAnchorEntry ? getAnchorTargetScrollTop : undefined}
      >
        {/* 原型：正文左右留白 40px、顶部 40px；窄屏收窄到 20px 保证可读宽度。 */}
        <StickToBottom.Content
          part="messages-scroll"
          className={cn(
            "blade-chat-messages-scroll px-5 pb-7 pt-8 sm:px-10 sm:pt-10",
            customization?.classNames?.messageListViewport,
          )}
        >
          <MessageListContent
            askAnswers={askAnswers}
            hasInterruptedTurn={hasInterruptedTurn}
            lastTurnId={lastTurnId}
            layoutSignature={layoutSignature}
            messages={messages}
            onAnswer={onAnswer}
            onConfirmPlan={onConfirmPlan}
            renderBlocks={renderBlocks}
            sessionId={sessionId}
            sessionStatus={sessionStatus}
            isReasoningRevealing={isReasoningRevealing}
            revealTargetMessage={latestAssistantMessage}
            revealedContentText={contentReveal.displayedText}
            revealedReasoningText={reasoningReveal.displayedText}
            isRevealingAny={isRevealingAny}
            customization={customization}
            followupTurnId={followupTurnId}
            postChatFollowup={postChatFollowup}
            resultFeedbackByEntry={resultFeedbackByEntry}
            onResultFeedbackSaved={onResultFeedbackSaved}
            isViewer={isViewer}
            isLoadingHistory={isLoadingHistory}
            stablePrefixEnd={stablePrefixEnd}
            virtualItems={virtualizer.getVirtualItems()}
            virtualTotalSize={virtualizer.getTotalSize()}
            virtualScrollMargin={virtualScrollMargin}
            virtualPrefixRef={virtualPrefixRef}
            getMeasuredRowRef={getMeasuredRowRef}
            getTurnElementRef={getTurnElementRef}
            emptyState={emptyState}
          />
          {isPreparing ? (
            <div className="mx-auto mt-3 max-w-[748px] px-4"><ChatLoadingIndicator preparing /></div>
          ) : null}
          <div ref={newTurnSpacerRef} aria-hidden="true" className="pointer-events-none w-full" />
        </StickToBottom.Content>
        <ScrollToBottomButton onBeforeScroll={releaseNewTurnPin} />
      </StickToBottom>
    </div>
  )
}

function MessageListContent({
  askAnswers,
  hasInterruptedTurn,
  lastTurnId,
  layoutSignature,
  messages,
  onAnswer,
  onConfirmPlan,
  renderBlocks,
  sessionId,
  sessionStatus,
  isReasoningRevealing,
  revealTargetMessage,
  revealedContentText,
  revealedReasoningText,
  isRevealingAny,
  customization,
  followupTurnId,
  postChatFollowup,
  resultFeedbackByEntry,
  onResultFeedbackSaved,
  isViewer,
  isLoadingHistory,
  stablePrefixEnd,
  virtualItems,
  virtualTotalSize,
  virtualScrollMargin,
  virtualPrefixRef,
  getMeasuredRowRef,
  getTurnElementRef,
  emptyState,
}: {
  askAnswers?: Record<string, AskUserAnswerData>
  hasInterruptedTurn: boolean
  lastTurnId: string | null
  layoutSignature: string
  messages: ChatMessage[]
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
  renderBlocks: RenderBlock[]
  sessionId: string
  sessionStatus?: string
  isReasoningRevealing: boolean
  /** 打字机节流当前作用的目标助手消息（引用等值）——只有它需要在渲染时
   *  现套显示文字，其余历史消息原样使用 renderBlocks 里已经算好的内容。 */
  revealTargetMessage?: ChatMessage
  revealedContentText: string
  revealedReasoningText: string
  isRevealingAny: boolean
  customization?: ChatViewCustomization
  followupTurnId: string | null
  postChatFollowup: PostChatFollowup | null
  resultFeedbackByEntry: ReadonlyMap<string, ResultFeedback>
  onResultFeedbackSaved?: (feedback: ResultFeedback) => void
  isViewer: boolean
  emptyState?: ReactNode
  isLoadingHistory: boolean
  stablePrefixEnd: number
  virtualItems: VirtualItem[]
  virtualTotalSize: number
  virtualScrollMargin: number
  virtualPrefixRef: RefObject<HTMLDivElement | null>
  getMeasuredRowRef: (
    block: RenderBlock,
    globalBlockIndex: number,
    isVirtual: boolean,
  ) => (element: HTMLDivElement | null) => void
  getTurnElementRef: (turnId: string) => (element: HTMLDivElement | null) => void
}) {
  const latestPlanCardBlockIndex = useMemo(() => {
    for (let index = renderBlocks.length - 1; index >= 0; index -= 1) {
      const block = renderBlocks[index]
      if (block.type !== "assistant_turn") continue
      const hasExitPlan = block.messages.some((message) => message.tool_calls?.some(
        (toolCall) => formatToolName(toolCall.name) === "ExitPlanMode" &&
          toolCall.status !== "error" && toolCall.status !== "cancelled",
      ))
      const nextBlock = renderBlocks[index + 1]
      if (hasExitPlan || (nextBlock?.type === "planning_divider" && nextBlock.kind === "exit")) {
        return index
      }
    }
    return -1
  }, [renderBlocks])
  // 只对"打字机节流当前目标"这一条消息现套显示文字，O(这一个 turn 里的
  // 消息数)，不碰其余历史——真正的性能修复点在调用方（renderBlocks 不再
  // 依赖每帧变化的显示文字），这里只是把套用逻辑从"喂给 buildMessageListBlocks
  // 之前"挪到"渲染这一条时才做"。
  const applyReveal = (message: ChatMessage): ChatMessage => {
    if (message !== revealTargetMessage) return message
    const content = typeof message.content === "string" ? revealedContentText : message.content
    const reasoning = message.reasoning != null ? revealedReasoningText : message.reasoning
    // 同一条助手消息可以既有正文又带 tool_calls（比如问答卡片）——tool_calls
    // 不走这层节流，一到达就整段渲染。模型只会在写完正文之后才发起工具
    // 调用，如果正文还没播完就把 tool_calls 原样透出去，会出现"正文还在
    // 慢慢打字，工具卡片却已经完整弹出来"这种跟生成顺序倒挂的观感。这里
    // 不是把正文强行贴平去迁就 tool_calls（那样闪一大段更难看），而是反过来
    // 按住 tool_calls，等正文/推理都按正常节奏播完了再放出来。
    const toolCalls = isRevealingAny ? undefined : message.tool_calls
    return { ...message, content, reasoning, tool_calls: toolCalls }
  }

  const RenderBlockView = (block: RenderBlock, globalBlockIndex: number) => {
    if (block.type === "message") {
      return (
        <div
          id={block.anchorId ?? undefined}
          data-entry-id={block.message.entry_id}
          className="msg-animate scroll-mt-6"
        >
          {isBackgroundWakeMessage(block.message) ? (
            <BackgroundWakeNotice />
          ) : isUserMessage(block.message) ? (
            customization?.components?.UserMessage ? (
              <customization.components.UserMessage
                message={block.message}
                className={customization.classNames?.userMessage}
              />
            ) : (
              <UserMessageBubble
                message={block.message}
                className={customization?.classNames?.userMessage}
              />
            )
          ) : isErrorMessage(block.message) ? (
            customization?.components?.ErrorMessage ? (
              <customization.components.ErrorMessage
                message={block.message}
                className={customization.classNames?.errorMessage}
              />
            ) : (
              <ErrorMessageBlock
                message={block.message}
                className={customization?.classNames?.errorMessage}
              />
            )
          ) : null}
        </div>
      )
    }

    if (block.type === "assistant_turn") {
      // 只有包含当前打字机节流目标的那个 turn 才需要现套一遍：block.messages
      // 大概率只有一两条消息（O(这个 turn) 而不是 O(全部历史)），不包含目标时
      // 直接复用原数组引用，连这次遍历本身都省掉分配。
      const displayMessages = revealTargetMessage && block.messages.includes(revealTargetMessage)
        ? block.messages.map(applyReveal)
        : block.messages
      // 必须使用全局索引；局部虚拟索引会把规划退出卡与错误的 nextBlock 配对。
      const nextBlock = renderBlocks[globalBlockIndex + 1]
      const hasExitPlan = displayMessages.some((message) =>
        message.tool_calls?.some(
          (toolCall) =>
            formatToolName(toolCall.name) === "ExitPlanMode" &&
            toolCall.status !== "error" &&
            toolCall.status !== "cancelled",
        ),
      )
      const isFollowedByPlanningExit =
        nextBlock?.type === "planning_divider" && nextBlock.kind === "exit"
      const showPlanCard =
        (hasExitPlan || isFollowedByPlanningExit) &&
        onConfirmPlan &&
        sessionStatus === "waiting_for_input"
      const isHistoricalPlan = globalBlockIndex !== latestPlanCardBlockIndex
      const blockFeedback = displayMessages
        .map((message) => message.entry_id && resultFeedbackByEntry.get(message.entry_id))
        .find((feedback): feedback is ResultFeedback => feedback != null)
      const isActiveFollowup = block.anchorId === followupTurnId
      return (
        <div
          ref={getTurnElementRef(block.anchorId)}
          id={block.anchorId}
          data-turn-id={block.anchorId}
          data-entry-id={block.messages[0]?.entry_id}
          className="msg-animate flex scroll-mt-6 flex-col gap-4"
        >
          <RenderErrorBoundary
            label="助手消息"
            details={block.key}
            resetKey={getMessagesResetSignature(displayMessages)}
          >
            {customization?.components?.AssistantTurn ? (
              <customization.components.AssistantTurn
                turnKey={block.key}
                sessionId={sessionId}
                messages={displayMessages}
                isStreaming={block.isStreaming}
                isReasoningRevealing={isReasoningRevealing}
                isLastTurn={block.anchorId === lastTurnId}
                askAnswers={askAnswers}
                onAnswer={onAnswer}
                sessionStatus={sessionStatus}
                customization={customization}
              />
            ) : (
              <AssistantTurnBlock
                turnKey={block.key}
                sessionId={sessionId}
                messages={displayMessages}
                isStreaming={block.isStreaming}
                isReasoningRevealing={isReasoningRevealing}
                isLastTurn={block.anchorId === lastTurnId}
                askAnswers={askAnswers}
                onAnswer={onAnswer}
                sessionStatus={sessionStatus}
                customization={customization}
              />
            )}
          </RenderErrorBoundary>
          {showPlanCard ? (
            <RenderErrorBoundary
              label="规划摘要"
              details={block.key}
              resetKey={`${sessionStatus ?? ""}:${layoutSignature}`}
            >
              <PlanSummaryCard
                messages={extractPlanMessagesForTurn(messages, block.messages.at(-1)!)}
                sessionStatus={isHistoricalPlan ? undefined : sessionStatus}
                onConfirmPlan={isHistoricalPlan ? undefined : onConfirmPlan}
                isHistorical={isHistoricalPlan}
                sessionId={sessionId}
              />
            </RenderErrorBoundary>
          ) : null}
          {blockFeedback && !isActiveFollowup ? (
            <HistoricalResultFeedback feedback={blockFeedback} />
          ) : null}
          {isActiveFollowup ? (
            <PostChatFollowupBlock
              sessionId={sessionId}
              followup={postChatFollowup}
              isViewer={isViewer}
              savedFeedback={blockFeedback}
              onFeedbackSaved={onResultFeedbackSaved}
            />
          ) : null}
        </div>
      )
    }

    if (block.type === "compaction") {
      return (
        <div className="msg-animate">
          <CompactionCard
            sessionId={sessionId}
            compaction={block.message.compaction}
            status={block.message.status}
          />
        </div>
      )
    }

    if (block.type === "context_group") {
      const contexts = block.messages
        .map((message) => message.context)
        .filter((context) => Boolean(context)) as NonNullable<ChatMessage["context"]>[]
      return contexts.length > 0 ? (
        <div className="msg-animate" data-entry-id={block.messages[0].entry_id}>
          <ContextGroupCard contexts={contexts} />
        </div>
      ) : null
    }

    if (block.type === "context_divider") {
      return <ContextDivider />
    }

    return <PlanningDivider kind={block.kind} />
  }

  const renderMeasuredRow = (
    block: RenderBlock,
    globalBlockIndex: number,
    virtualItem?: VirtualItem,
  ) => {
    const persistentId = getRenderBlockPersistentId(block)
    const isVirtual = virtualItem !== undefined
    return (
      <div
        key={block.key}
        ref={getMeasuredRowRef(block, globalBlockIndex, isVirtual)}
        className={isVirtual ? "flex flex-col" : undefined}
        data-index={virtualItem?.index}
        data-block-id={persistentId ?? undefined}
        data-global-block-index={globalBlockIndex}
        style={{
          ...(virtualItem
            ? {
                position: "absolute" as const,
                top: 0,
                left: 0,
                width: "100%",
                rowGap: "inherit",
                transform: `translateY(${virtualItem.start - virtualScrollMargin}px)`,
              }
            : {}),
        }}
      >
        {RenderBlockView(block, globalBlockIndex)}
        {/* 绝对定位项不参与父级 flex gap，用零高子项继承同一 gap 并纳入测量。 */}
        {isVirtual && globalBlockIndex < stablePrefixEnd - 1 ? (
          <div aria-hidden="true" className="h-0 shrink-0" />
        ) : null}
      </div>
    )
  }

  return (
    <div
      part="messages-content"
      className={`blade-chat-messages-content mx-auto max-w-[748px] ${customization?.classNames?.messageListContent ?? ""}`}
    >
      <div className={`min-w-0 flex flex-col gap-9 ${customization?.classNames?.messageListInner ?? ""}`}>
        {renderBlocks.length === 0 && isLoadingHistory ? (
          <HistoryLoadingPlaceholder />
        ) : renderBlocks.length === 0 ? (
          emptyState ? (
            emptyState
          ) : customization?.components?.EmptyState ? (
            <customization.components.EmptyState />
          ) : (
            <div
              part="empty"
              className={`blade-chat-empty flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))] ${customization?.classNames?.emptyState ?? ""}`}
            >
              <MessageSquare size={40} strokeWidth={1.5} />
              <span className="text-base font-medium">开始对话</span>
              <span className="text-sm opacity-60">在下方输入消息开始聊天</span>
            </div>
          )
        ) : (
          <>
            {stablePrefixEnd > 0 ? (
              <div
                ref={virtualPrefixRef}
                data-virtual-prefix="true"
                className="relative w-full"
                style={{ height: virtualTotalSize, rowGap: "inherit" }}
              >
                {virtualItems.map((virtualItem) => {
                  const block = renderBlocks[virtualItem.index]
                  return block
                    ? renderMeasuredRow(block, virtualItem.index, virtualItem)
                    : null
                })}
              </div>
            ) : null}
            {renderBlocks
              .slice(stablePrefixEnd)
              .map((block, residentIndex) =>
                renderMeasuredRow(block, stablePrefixEnd + residentIndex),
              )}
          </>
        )}
        {sessionStatus === "interrupted" && !hasInterruptedTurn ? (
          <div className="flex">
            <div className="rounded-full border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-2.5 py-1 text-[10px] font-medium text-[hsl(var(--swf-warning))]">
              已中断
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** 历史消息还在路上时的占位：大会话要等几秒，空白页面会被误认为是空对话。 */
function HistoryLoadingPlaceholder() {
  return (
    <div className="flex flex-col gap-9" aria-busy="true" aria-live="polite">
      <div className="flex items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
        <span>正在加载对话记录…</span>
      </div>
      {[0, 1].map((index) => (
        <div key={index} className="flex flex-col gap-4">
          <div className="flex justify-end">
            <div className="h-10 w-2/5 animate-pulse rounded-2xl bg-[hsl(var(--muted))]" />
          </div>
          <div className="flex flex-col gap-2.5">
            <div className="h-4 w-1/3 animate-pulse rounded bg-[hsl(var(--muted))]" />
            <div className="h-4 w-4/5 animate-pulse rounded bg-[hsl(var(--muted))]" />
            <div className="h-4 w-3/5 animate-pulse rounded bg-[hsl(var(--muted))]" />
          </div>
        </div>
      ))}
    </div>
  )
}

function ScrollToBottomButton({ onBeforeScroll }: { onBeforeScroll?: () => void }) {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext()
  if (isAtBottom) return null

  return (
    <button
      type="button"
      onClick={() => {
        // 先释放“最新发言顶置”：否则流式期间 spacer 维护会每帧 stopScroll，
        // 把滚动库的到底动画掐死在半路（只往下滚一点就停）。
        onBeforeScroll?.()
        scrollToBottom()
      }}
      aria-label="滚动到底部"
      part="scroll-bottom"
      className="blade-chat-scroll-bottom absolute bottom-4 right-4 flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-[var(--swf-shadow-overlay)] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
    >
      <ChevronDown size={14} />
      <span className="blade-chat-scroll-bottom-label">滚动到底部</span>
    </button>
  )
}

function PlanningDivider({ kind }: { kind: "enter" | "exit" }) {
  const isEnter = kind === "enter"

  return (
    <div className="flex items-center gap-3 py-1">
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-amber-400/40 to-transparent" />
      <div className="inline-flex items-center gap-1.5 rounded-full border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-3 py-1 text-[11px] text-[hsl(var(--swf-warning))]">
        <Lightbulb size={12} />
        <span>{isEnter ? "进入规划模式" : "规划完成"}</span>
      </div>
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-amber-400/40 to-transparent" />
    </div>
  )
}

function ContextDivider() {
  return <div aria-hidden="true" className="h-px w-full bg-[hsl(var(--border)/0.55)]" />
}

/**
 * 消息列表。单独使用时（方案布局、开发调试页）没有聊天面板提供的「当前会话」，这里按传入的
 * 会话补上，用户消息里的附件预览、工具卡的文件入口据此找到会话文件。
 */
export function MessageList(props: MessageListProps) {
  return (
    <CurrentChatSessionProvider sessionId={props.sessionId || null}>
      <MessageListBody {...props} />
    </CurrentChatSessionProvider>
  )
}
