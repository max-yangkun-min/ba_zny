import { CompletionNoticeRow } from "./RelatedWork"
import { ChatLoadingIndicator, isPreparingReply } from "./ChatLoadingIndicator"
import { completionNotice, isBackgroundWakeMessage, readPlanDocument } from "@blade-hq/agent-client/internal"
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
import { PackEventNotice } from "../components/PackEventNotice"
import { packEventTitle } from "@blade-hq/agent-client/internal"
import { turnNavItemsFromMessages, useTurnNavigation } from "../hooks/use-turn-navigation"
import { useTypewriterReveal } from "../hooks/use-typewriter-reveal"
import { CurrentChatSessionProvider, useSessionHandle, useSessionState } from "./runtime/session-source"
import { PlanHistoryCard } from "./plan/PlanSurface"
import { getPlanUpdateDisplayState, isPlanUpdateTool, PlanUpdateBlock } from "../components/PlanUpdateBlock"
import { PlanSummaryCard } from "./plan/PlanSummaryCard"
import { extractPlanMessagesForTurn } from "./plan/extract-plan-messages"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { lastChatRun } from "./chat-run"
import { AssistantTurnBlock } from "./AssistantTurnBlock"
import { ContextGroupCard } from "../components/ContextCard"
import { PostChatFollowupBlock } from "./PostChatFollowupBlock"
import { HistoricalResultFeedback } from "./ResultFeedback"
import { RenderErrorBoundary } from "./RenderErrorBoundary"
import { TurnNavRail } from "./TurnNavRail"
import { turnLocateChannel, useTurnLocateRequest } from "./turn-locate-channel"
import type { TurnNavItem } from "../hooks/use-turn-navigation"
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
  if (isStopping) return false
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
    if (isStopping) {
      contentReveal.flushNow()
      reasoningReveal.flushNow()
    }
  }, [isStopping])

  const renderBlocks = useMemo(() => {
    const blocks = buildMessageListBlocks({
      messages: messages.filter((message) => message.kind !== "compaction"),
      agentLoopNames: agentLoopNameSet,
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
          (block.type === "message" && block.unansweredLabel && block.message.chat_run?.status === "cancelled") ||
          (block.type === "assistant_turn" && (lastChatRun(block.messages)?.status === "cancelled" ||
            block.messages.some(message => message.status === "interrupted"))),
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
  const preparingRun = latestUserBlock?.message.chat_run ??
    (isPreparing && latestUserBlock?.message.entry_id?.startsWith("local-user-")
      ? lastChatRun(messages) : undefined)
  const preparingStart = preparingRun?.status === "incomplete" ? preparingRun.started_at : undefined
  const latestUserStartedAtMs = useMemo(() => {
    const ts = preparingStart ?? latestUserBlock?.message.timestamp
    if (!ts) return null
    const parsed = Date.parse(ts)
    return Number.isFinite(parsed) ? parsed : null
  }, [latestUserBlock, preparingStart])
  const latestUserAnchorId = latestUserBlock?.anchorId ?? null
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
  const heldStickToBottomRef = useRef(false)
  const pinnedScrollTopRef = useRef<number | null>(null)
  const newTurnPinActiveRef = useRef(false)
  const appliedNewUserMessageKeyRef = useRef<string | null>(null)
  const observedLatestUserAnchorRef = useRef<string | null>(
    latestUserIsOptimistic ? null : latestUserAnchorId,
  )
  const observedLatestUserStableIdRef = useRef<string | null>(
    latestUserIsOptimistic ? null : latestUserStableId,
  )
  const [activeTurnId, setActiveTurnId] = useState<string | null>(lastTurnId)
  const [virtualScrollMargin, setVirtualScrollMargin] = useState(0)
  const [scrollContainerElement, setScrollContainerElement] = useState<HTMLElement | null>(null)
  const loadingOlderRef = useRef(false)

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

  const {
    items: turnNavItems,
    activeEntryId: activeNavEntryId,
    loadingEntryId: navLoadingEntryId,
    error: navError,
    failedEntryId: navFailedEntryId,
    selectEntry: selectNavEntry,
  } = useTurnNavigation({
    sessionId,
    reloadKey: latestUserSpeechEntryId(messages),
    rewriteKey: historyRewriteRevision,
    loadTurnIndex: isSharedSession
      ? undefined
      : session
        ? () => session.loadTurnIndex()
        : undefined,
    fallbackItems: sharedNavItems,
    locateEntry: (entryId) => session?.locateEntry(entryId) ?? Promise.resolve(false),
    cancelPendingLocate: () => session?.cancelPendingLocate(),
    getLoadedEntryElement: (entryId) => {
      const root = containerRef.current
      return root ? findEntryAnchor(root, entryId) : null
    },
    isEntryLoaded: (entryId) => entryIdToBlockIndex.has(entryId),
    revealEntry: (entryId) => {
      const blockIndex = entryIdToBlockIndex.get(entryId)
      if (blockIndex === undefined || blockIndex >= stablePrefixEnd) return
      virtualizer.scrollToIndex(blockIndex, { align: "start" })
    },
    beforeSeek: () => {
      stopNewTurnScrollAnimation()
      stickContextRef.current?.stopScroll()
    },
  })

  // 右侧脉络面板点击某条发言：通过 turnLocateChannel 发信令，由这里的完整
  // 定位（含虚拟列表 revealEntry）执行。seq 变化即视为一条新请求。
  const outlineLocateRequest = useTurnLocateRequest(isSharedSession ? null : sessionId)
  const consumedLocateSeq = useRef(0)
  const outlineLocateRef = useRef<{ seq: number; entryId: string } | null>(null)
  // effect 里的闭包读不到最新值，用 ref 让 rAF 回调能看到当前 loading 态。
  const navLoadingEntryIdRef = useRef(navLoadingEntryId)
  navLoadingEntryIdRef.current = navLoadingEntryId
  useEffect(() => {
    if (!outlineLocateRequest) return
    if (outlineLocateRequest.seq <= consumedLocateSeq.current) return
    consumedLocateSeq.current = outlineLocateRequest.seq
    const { seq } = outlineLocateRequest
    outlineLocateRef.current = { seq, entryId: outlineLocateRequest.entryId }
    selectNavEntry(outlineLocateRequest.entryId)
    turnLocateChannel.consume(sessionId, seq)
    // 目标已在当前窗口时 selectNavEntry 同步滚完，navLoadingEntryId/navError 从头到尾
    // 都是 null，下面那个 effect 不会重跑；这里补一发，等它异步分支稳定后再收尾。
    const frame = window.requestAnimationFrame(() => {
      if (outlineLocateRef.current?.seq !== seq) return
      if (navLoadingEntryIdRef.current !== null) return
      turnLocateChannel.clearStatus(sessionId, seq)
      outlineLocateRef.current = null
    })
    return () => window.cancelAnimationFrame(frame)
  }, [outlineLocateRequest, selectNavEntry, sessionId])

  // 把定位结果回传面板：面板自己那份 useTurnNavigation 从不执行定位，
  // 不回传就永远显示不出「正在定位」/失败提示。
  // selectEntry 是同步起步、异步加载的，紧接着的那次渲染里 loading/error 还都是
  // 初始值，所以延一帧再读，避免把「刚开始」当成「已完成」。
  useEffect(() => {
    const pending = outlineLocateRef.current
    if (!pending) return
    if (navError) {
      turnLocateChannel.report(sessionId, pending.seq, "failed")
      outlineLocateRef.current = null
      return
    }
    const frame = window.requestAnimationFrame(() => {
      if (outlineLocateRef.current?.seq !== pending.seq) return
      if (navLoadingEntryId !== null) return
      turnLocateChannel.clearStatus(sessionId, pending.seq)
      outlineLocateRef.current = null
    })
    return () => window.cancelAnimationFrame(frame)
  }, [navError, navLoadingEntryId, sessionId])

  // 列表卸载/切渲染模式时，在途的定位结果没人再回传：把状态清掉，
  // 否则面板会对这个会话一直转圈（信令已被 consume，重挂载也没法续上）。
  useEffect(() => {
    return () => {
      const pending = outlineLocateRef.current
      if (!pending) return
      turnLocateChannel.clearStatus(sessionId, pending.seq)
      outlineLocateRef.current = null
    }
  }, [sessionId])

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
        (postChatFollowup?.final_artifacts ?? [])
          .map((artifact) => artifact.target)
          .join(",")
      }|${[...resultFeedbackByEntry.values()]
        .map((feedback) => `${feedback.assistant_entry_id}:${feedback.updated_at}`)
        .join(",")}`,
    [messages, postChatFollowup, resultFeedbackByEntry],
  )

  const followupTurnId = useMemo(() => {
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
    const visibleTurns = Array.from(mountedTurnElementsRef.current, ([turnId, element]) => {
      const rect = element.getBoundingClientRect()
      return { turnId, top: rect.top, bottom: rect.bottom }
    })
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: restoreBoundaryAnchor 是 Effect Event，React 要求不放进依赖数组。
  useLayoutEffect(() => {
    const previousStablePrefixEnd = previousStablePrefixEndRef.current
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
    const stick = stickContextRef.current
    if (spacerHeight > 0) {
      if (stick?.state.isAtBottom) stick.stopScroll()
      heldStickToBottomRef.current = true
    } else if (heldStickToBottomRef.current) {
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

  const animateNewTurnScroll = useEffectEvent(
    (container: HTMLElement, anchorId: string, targetScrollTop: number) => {
      stopNewTurnScrollAnimation()
      const fromScrollTop = container.scrollTop
      const startedAt = performance.now()
      isAnimatingNewTurnRef.current = true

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
        if (
          writtenScrollTop !== null &&
          Math.abs(container.scrollTop - writtenScrollTop) > MANUAL_SCROLL_TOLERANCE_PX
        ) {
          stopNewTurnScrollAnimation()
          return
        }
        const nextTarget = updateNewTurnSpacer(anchorId)?.targetScrollTop ?? latestTarget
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: placeLatestUserAtTop 是 Effect Event，React 要求不放进依赖数组。
  useEffect(() => {
    if (!effectiveNewUserMessageKey) {
      const acknowledgedSameTarget =
        newTurnPinActiveRef.current &&
        latestUserStableId != null &&
        observedLatestUserStableIdRef.current === latestUserStableId
      observedLatestUserStableIdRef.current = latestUserStableId
      observedLatestUserAnchorRef.current = latestUserAnchorId
      if (!acknowledgedSameTarget || (!sessionIsStreaming && !isRevealingAny)) releaseNewTurnPin()
      return
    }
    if (appliedNewUserMessageKeyRef.current === effectiveNewUserMessageKey) {
      observedLatestUserAnchorRef.current = latestUserAnchorId
      observedLatestUserStableIdRef.current = latestUserStableId
      return
    }
    if (!latestUserAnchorId || observedLatestUserAnchorRef.current === latestUserAnchorId) return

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
            <div className="mx-auto mt-3 max-w-[var(--blade-chat-width,780px)] px-4">
              <ChatLoadingIndicator preparing startedAtMs={latestUserStartedAtMs} useRunClock={Boolean(preparingStart)} />
            </div>
          ) : null}
          <div ref={newTurnSpacerRef} aria-hidden="true" className="pointer-events-none w-full" />
        </StickToBottom.Content>
        <ScrollToBottomButton onBeforeScroll={releaseNewTurnPin} />
      </StickToBottom>
    </div>
  )
}

function isLegacyPlanSubmission(blocks: RenderBlock[], index: number): boolean {
  const block = blocks[index]
  if (block.type !== "assistant_turn") return false
  if (block.messages.some((message) => message.tool_calls?.some((call) =>
    formatToolName(call.name) === "ExitPlanMode" && call.status !== "error" && call.status !== "cancelled",
  ))) return true
  const divider = blocks[index + 1]
  const afterDivider = blocks[index + 2]
  return divider?.type === "planning_divider" && divider.kind === "exit" &&
    !(afterDivider?.type === "message" && afterDivider.message.kind === "plan_update")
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
  const activePlan = useSessionState(sessionId, (state) => state.activePlan)
  const currentLegacyProgressId = useMemo(() =>
    activePlan ? undefined : getPlanUpdateDisplayState(messages).current?.id, [activePlan, messages])
  const waitingForQuestion = sessionStatus === "waiting_for_input" && messages.some((message) =>
    message.tool_calls?.some((call) => call.status === "awaiting_answer" &&
      formatToolName(call.name) === "AskUserQuestion" && !askAnswers?.[call.id]))
  const latestPlanCardBlockIndex = useMemo(() => {
    for (let index = renderBlocks.length - 1; index >= 0; index -= 1) {
      if (isLegacyPlanSubmission(renderBlocks, index)) return index
    }
    return -1
  }, [renderBlocks])
  const applyReveal = (message: ChatMessage): ChatMessage => {
    if (message !== revealTargetMessage) return message
    const content = typeof message.content === "string" ? revealedContentText : message.content
    const reasoning = message.reasoning != null ? revealedReasoningText : message.reasoning
    const toolCalls = isRevealingAny ? undefined : message.tool_calls
    return { ...message, content, reasoning, tool_calls: toolCalls }
  }

  const RenderBlockView = (block: RenderBlock, globalBlockIndex: number) => {
    if (block.type === "message") {
      if (block.message.kind === "plan_update") {
        const plan = readPlanDocument(block.message.blocks?.find((content) => content.type === "plan_update")?.content)
        return plan ? <PlanHistoryCard plan={plan} /> : null
      }
      if (block.message.kind === "plan_status") {
        return <PlanSummaryCard messages={[block.message]} isHistorical />
      }
      const sourceTitle = packEventTitle(block.message)
      const notice = completionNotice(block.message.blocks)
      return (
        <div
          id={block.anchorId ?? undefined}
          data-entry-id={block.message.entry_id}
          className="msg-animate scroll-mt-6"
        >
          {sourceTitle && <PackEventNotice title={sourceTitle} />}
          {notice ? <CompletionNoticeRow notice={notice} /> : isBackgroundWakeMessage(block.message) ? (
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
          {block.unansweredLabel && <div className="mt-2 text-xs text-muted-foreground">{block.unansweredLabel}</div>}
        </div>
      )
    }

    if (block.type === "assistant_turn") {
      const displayMessages = revealTargetMessage && block.messages.includes(revealTargetMessage)
        ? block.messages.map(applyReveal)
        : block.messages
      const showPlanCard = isLegacyPlanSubmission(renderBlocks, globalBlockIndex)
      const isHistoricalPlan = globalBlockIndex !== latestPlanCardBlockIndex || sessionStatus !== "waiting_for_input" || isViewer || waitingForQuestion
      const planMessages = showPlanCard ? extractPlanMessagesForTurn(messages, block.messages.at(-1)!) : []
      const legacyUpdates = block.isStreaming ? [] : block.messages.flatMap((message) =>
        (message.tool_calls ?? []).filter((call) =>
          call.id !== currentLegacyProgressId && call.status === "done" && isPlanUpdateTool(call)))
      const blockFeedback = displayMessages
        .map((message) => message.entry_id && resultFeedbackByEntry.get(message.entry_id))
        .find((feedback): feedback is ResultFeedback => feedback != null)
      const isActiveFollowup = block.anchorId === followupTurnId
      const finalArtifacts = postChatFollowup?.final_artifacts
      const excludeDeliveredPaths =
        isActiveFollowup && finalArtifacts && finalArtifacts.length > 0
          ? new Set(
              finalArtifacts
                .filter((artifact) => artifact.kind === "file")
                .map((artifact) => artifact.target),
            )
          : undefined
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
                excludeDeliveredPaths={excludeDeliveredPaths}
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
                messages={planMessages.length ? planMessages : block.messages}
                sessionStatus={isHistoricalPlan ? undefined : sessionStatus}
                onConfirmPlan={isHistoricalPlan ? undefined : onConfirmPlan}
                isHistorical={isHistoricalPlan}
                sessionId={sessionId}
              />
            </RenderErrorBoundary>
          ) : null}
          {legacyUpdates.map((call) => <PlanUpdateBlock key={call.id} toolCall={call} />)}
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

    if (block.type === "compaction") return null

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
        {isVirtual && globalBlockIndex < stablePrefixEnd - 1 ? (
          <div aria-hidden="true" className="h-0 shrink-0" />
        ) : null}
      </div>
    )
  }

  return (
    <div
      part="messages-content"
      className={`blade-chat-messages-content mx-auto max-w-[var(--blade-chat-width,780px)] ${customization?.classNames?.messageListContent ?? ""}`}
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
