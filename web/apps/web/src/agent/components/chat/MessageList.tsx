import { ChevronDown, Lightbulb, MessageSquare } from "lucide-react"
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  StickToBottom,
  type GetTargetScrollTop,
  type StickToBottomContext,
  useStickToBottomContext,
} from "use-stick-to-bottom"
import { contentPreview, isHiddenInternalMessage } from "../../lib/chat"
import type { ChatMessage } from "../../schemas/message"
import type { PostChatFollowup } from "../../schemas/projection"
import { useChatStore } from "../../stores/chat-store"
import { PlanSummaryCard } from "../plan/PlanSummaryCard"
import { extractLatestPlanMessages } from "../plan/extract-plan-messages"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { AssistantTurnBlock } from "./AssistantTurnBlock"
import { CompactionCard } from "./CompactionCard"
import { PostChatFollowupBlock } from "./PostChatFollowupBlock"
import { RenderErrorBoundary } from "./RenderErrorBoundary"
import { StickyStatusBar } from "./StickyStatusBar"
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
  calculateAnchoredScrollTop,
  calculateStickyAwareMargin,
  calculateTrailingSpacerHeight,
  normalizeScrollEntryKey,
  resolveNewUserMessageKey,
} from "./scroll-anchor"

type AssistantTurnRenderBlock = {
  type: "assistant_turn"
  messages: ChatMessage[]
  key: string
  anchorId: string
  isStreaming: boolean
  railTitle: string
}

type RenderBlock =
  | { type: "message"; message: ChatMessage; key: string; anchorId: string | null }
  | AssistantTurnRenderBlock
  | { type: "compaction"; message: ChatMessage; key: string }
  | { type: "planning_divider"; kind: "enter" | "exit"; key: string }

export function shouldAppendPendingAssistantTurn(
  sessionIsStreaming: boolean,
  lastMessage: ChatMessage | undefined,
) {
  return sessionIsStreaming && lastMessage !== undefined && isUserMessage(lastMessage)
}

function parseModeChange(message: ChatMessage): { from: string; to: string } | null {
  if (message.kind !== "mode_change" || typeof message.content !== "string") {
    return null
  }
  try {
    const parsed = JSON.parse(message.content) as { from?: unknown; to?: unknown }
    if (typeof parsed.from === "string" && typeof parsed.to === "string") {
      return { from: parsed.from, to: parsed.to }
    }
  } catch {}
  return null
}

function getPlanningDividerKind(message: ChatMessage): "enter" | "exit" | null {
  const modeChange = parseModeChange(message)
  if (modeChange?.to === "planning") {
    return "enter"
  }
  if (modeChange?.from === "planning") {
    return "exit"
  }
  return null
}

function getMessagePreview(message: ChatMessage) {
  return contentPreview(message.content, 42)
}

function getAssistantTurnPreview(messages: ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const preview = getMessagePreview(messages[index])
    if (preview) {
      return preview
    }
  }
  return "本轮回复"
}

function getMessageMeasureSignature(message: ChatMessage) {
  const contentSize =
    typeof message.content === "string"
      ? message.content.length
      : message.content.length

  return [
    message.entry_id ?? message.timestamp ?? message.role,
    message.status ?? "",
    message.reasoning?.length ?? 0,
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

function findEntryAnchor(root: HTMLElement, entryId: string) {
  return Array.from(root.querySelectorAll<HTMLElement>("[data-entry-id]")).find(
    (el) => el.dataset.entryId === entryId,
  ) ?? null
}

interface Props {
  sessionId: string
  messages: ChatMessage[]
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  onConfirmPlan?: (action: "execute" | "revise", text?: string) => void
  customization?: ChatViewCustomization
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
  newUserMessageKey?: number
  postChatFollowup?: PostChatFollowup | null
  isViewer?: boolean
  /** 历史消息还在加载中（大会话要等几秒）。 */
  isLoadingHistory?: boolean
}

export function MessageList({
  sessionId,
  messages: rawMessages,
  onAnswer,
  sessionStatus,
  onConfirmPlan,
  customization,
  scrollToStartKey,
  scrollToEntryKey,
  newUserMessageKey = 0,
  postChatFollowup = null,
  isViewer = false,
  isLoadingHistory = false,
}: Props) {
  const messages = Array.isArray(rawMessages) ? rawMessages : []
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId])
  const askAnswers = useChatStore((state) => state.askAnswers[sessionId])
  const sessionIsStreaming = useChatStore((state) => !!state.isStreaming[sessionId])
  const agentLoopNameSet = useMemo(() => new Set(Object.keys(agentLoops ?? {})), [agentLoops])
  const assistantMessagesCacheRef = useRef(new Map<string, ChatMessage[]>())
  const stickContextRef = useRef<StickToBottomContext | null>(null)

  const renderBlocks = useMemo(() => {
    const stableAssistantMessages = (key: string, buffer: ChatMessage[]) => {
      const previous = assistantMessagesCacheRef.current.get(key)
      if (
        previous &&
        previous.length === buffer.length &&
        previous.every((message, index) => message === buffer[index])
      ) {
        return previous
      }
      const next = [...buffer]
      assistantMessagesCacheRef.current.set(key, next)
      return next
    }

    const visible = messages.filter((message) => {
      const loopName = message.loop_name ?? "root"
      if (loopName !== "root") return false
      if (agentLoopNameSet.has(loopName)) return false
      if (isHiddenInternalMessage(message)) return false
      if (message.kind === "compaction") return true
      return message.role !== "tool" || getPlanningDividerKind(message) !== null
    })

    const blocks: RenderBlock[] = []
    let assistantBuffer: ChatMessage[] = []
    let assistantTurnCount = 0
    let lastUserPreview = ""

    const flushAssistant = () => {
      if (assistantBuffer.length === 0) return

      assistantTurnCount += 1
      const first = assistantBuffer[0]
      const isStreaming = assistantBuffer.some((message) => message.status === "streaming")
      const key = first.entry_id ?? `assistant-${assistantTurnCount}`
      const stableMessages = stableAssistantMessages(key, assistantBuffer)

      blocks.push({
        type: "assistant_turn",
        messages: stableMessages,
        key,
        anchorId: `chat-turn-${assistantTurnCount}`,
        isStreaming,
        railTitle: lastUserPreview || getAssistantTurnPreview(stableMessages),
      })
      assistantBuffer = []
    }

    for (const message of visible) {
      const dividerKind = getPlanningDividerKind(message)
      if (dividerKind) {
        flushAssistant()
        blocks.push({
          type: "planning_divider",
          kind: dividerKind,
          key: message.entry_id ?? `${dividerKind}-${blocks.length}`,
        })
        continue
      }

      if (message.kind === "compaction") {
        flushAssistant()
        blocks.push({
          type: "compaction",
          message,
          key: message.entry_id ?? `compaction-${blocks.length}`,
        })
        continue
      }

      if (message.role === "assistant") {
        assistantBuffer.push(message)
        continue
      }

      flushAssistant()
      if (isUserMessage(message)) {
        lastUserPreview = getMessagePreview(message)
      }
      blocks.push({
        type: "message",
        message,
        key: message.entry_id ?? `${message.role}-${blocks.length}`,
        anchorId: message.entry_id ? `chat-entry-${message.entry_id}` : null,
      })
    }

    flushAssistant()

    if (sessionIsStreaming) {
      const last = blocks[blocks.length - 1]
      if (last?.type === "assistant_turn") {
        ;(last as AssistantTurnRenderBlock).isStreaming = true
      } else if (
        shouldAppendPendingAssistantTurn(
          sessionIsStreaming,
          last?.type === "message" ? last.message : undefined,
        )
      ) {
        assistantTurnCount += 1
        const pendingKey = `pending-assistant-${last.key}`
        blocks.push({
          type: "assistant_turn",
          messages: [
            {
              role: "assistant",
              content: "",
              entry_id: pendingKey,
              status: "streaming",
              loop_name: "root",
            },
          ],
          key: pendingKey,
          anchorId: `chat-turn-${assistantTurnCount}`,
          isStreaming: true,
          railTitle: lastUserPreview || "本轮回复",
        })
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
  }, [agentLoopNameSet, messages, sessionIsStreaming])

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

  const turnNavItems = useMemo<TurnNavItem[]>(
    () =>
      renderBlocks
        .filter((block): block is AssistantTurnRenderBlock => block.type === "assistant_turn")
        .map((block) => ({
          id: block.anchorId,
          title: block.railTitle,
        })),
    [renderBlocks],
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
  const latestUserIsOptimistic = latestUserBlock?.message.entry_id?.startsWith("local-user-") ?? false
  const effectiveNewUserMessageKey = resolveNewUserMessageKey({
    requestedKey: newUserMessageKey,
    latestEntryId: latestUserBlock?.message.entry_id,
  })

  const containerRef = useRef<HTMLDivElement>(null)
  const scrollContainerRef = useRef<HTMLElement | null>(null)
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
  const appliedNewUserMessageKeyRef = useRef(0)
  const observedLatestUserAnchorRef = useRef<string | null>(
    latestUserIsOptimistic ? null : latestUserAnchorId,
  )
  const [activeTurnId, setActiveTurnId] = useState<string | null>(lastTurnId)

  const layoutSignature = useMemo(
    () =>
      `${getMessagesMeasureSignature(messages)}|${
        postChatFollowup
          ? `${postChatFollowup.assistant_entry_id}:${postChatFollowup.recaption ?? ""}:${postChatFollowup.suggestions.join("\u0001")}`
          : ""
      }`,
    [messages, postChatFollowup],
  )

  const followupTurnId = useMemo(() => {
    if (!postChatFollowup) return null
    if (postChatFollowup?.assistant_entry_id) {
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
  }, [lastTurnId, postChatFollowup, renderBlocks])

  const measureActiveTurn = useEffectEvent(() => {
    const container = scrollContainerRef.current
    const root = containerRef.current
    if (!container || !root) {
      setActiveTurnId(lastTurnId)
      return
    }
    const turnElements = Array.from(root.querySelectorAll<HTMLElement>("[data-turn-id]"))
    if (turnElements.length === 0) {
      setActiveTurnId(lastTurnId)
      return
    }
    const containerRect = container.getBoundingClientRect()
    const targetY = containerRect.top + containerRect.height * 0.15
    let bestId = lastTurnId
    let bestDistance = Number.POSITIVE_INFINITY
    for (const el of turnElements) {
      const rect = el.getBoundingClientRect()
      if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) continue
      const turnId = el.dataset.turnId
      if (!turnId) continue
      const distance = Math.abs(rect.top - targetY)
      if (distance < bestDistance) {
        bestDistance = distance
        bestId = turnId
      }
    }
    setActiveTurnId(bestId)
  })

  const scheduleMeasure = useEffectEvent(() => {
    if (frameRef.current != null) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      measureActiveTurn()
    })
  })

  useEffect(() => {
    scrollContainerRef.current =
      stickContextRef.current?.scrollRef.current ?? findScrollContainer(containerRef.current)
    const sc = scrollContainerRef.current
    if (!sc) return
    sc.addEventListener("scroll", scheduleMeasure, { passive: true })
    window.addEventListener("resize", scheduleMeasure)
    scheduleMeasure()
    return () => {
      sc.removeEventListener("scroll", scheduleMeasure)
      window.removeEventListener("resize", scheduleMeasure)
      if (frameRef.current != null) {
        window.cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    }
  }, [scheduleMeasure])

  // biome-ignore lint/correctness/useExhaustiveDependencies: lastTurnId and layoutSignature are intentional triggers to re-measure
  useEffect(() => {
    scheduleMeasure()
  }, [lastTurnId, layoutSignature, scheduleMeasure])

  const scrollToSessionStart = useEffectEvent(() => {
    const container = scrollContainerRef.current ?? findScrollContainer(containerRef.current)
    if (!container) return
    container.scrollTo({ top: 0, behavior: "auto" })
    setActiveTurnId(null)
  })

  const updateNewTurnSpacer = useEffectEvent((anchorId: string) => {
    const root = containerRef.current
    const spacer = newTurnSpacerRef.current
    if (!root || !spacer) return null
    const target = Array.from(root.querySelectorAll<HTMLElement>("[id]")).find(
      (element) => element.id === anchorId,
    )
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
    })
    spacer.style.height = `${spacerHeight}px`
    return { container, targetScrollTop }
  })

  const placeLatestUserAtTop = useEffectEvent((anchorId: string) => {
    const placement = updateNewTurnSpacer(anchorId)
    if (!placement) return false
    stickContextRef.current?.stopScroll()
    placement.container.scrollTo({ top: placement.targetScrollTop, behavior: "auto" })
    setActiveTurnId(null)
    return true
  })

  useEffect(() => {
    if (effectiveNewUserMessageKey <= 0) {
      observedLatestUserAnchorRef.current = latestUserAnchorId
      return
    }
    if (appliedNewUserMessageKeyRef.current === effectiveNewUserMessageKey) {
      observedLatestUserAnchorRef.current = latestUserAnchorId
      return
    }
    if (!latestUserAnchorId || observedLatestUserAnchorRef.current === latestUserAnchorId) return

    appliedNewUserMessageKeyRef.current = effectiveNewUserMessageKey
    observedLatestUserAnchorRef.current = latestUserAnchorId
    if (newTurnScrollFrameRef.current != null) {
      window.cancelAnimationFrame(newTurnScrollFrameRef.current)
    }
    if (newTurnScrollTimeoutRef.current != null) {
      window.clearTimeout(newTurnScrollTimeoutRef.current)
    }
    newTurnScrollFrameRef.current = window.requestAnimationFrame(() => {
      newTurnScrollFrameRef.current = null
      if (placeLatestUserAtTop(latestUserAnchorId)) return
      newTurnScrollTimeoutRef.current = window.setTimeout(() => {
        newTurnScrollTimeoutRef.current = null
        placeLatestUserAtTop(latestUserAnchorId)
      }, 80)
    })
    return () => {
      if (newTurnScrollFrameRef.current != null) {
        window.cancelAnimationFrame(newTurnScrollFrameRef.current)
        newTurnScrollFrameRef.current = null
      }
      if (newTurnScrollTimeoutRef.current != null) {
        window.clearTimeout(newTurnScrollTimeoutRef.current)
        newTurnScrollTimeoutRef.current = null
      }
    }
  }, [effectiveNewUserMessageKey, latestUserAnchorId, placeLatestUserAtTop])

  // 回复增长时逐步收回多余空白，但不改变用户当前的手动阅读位置。
  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutSignature intentionally triggers spacer re-measurement
  useEffect(() => {
    const anchorId = observedLatestUserAnchorRef.current
    if (appliedNewUserMessageKeyRef.current <= 0 || !anchorId) return
    if (newTurnSpacerFrameRef.current != null) {
      window.cancelAnimationFrame(newTurnSpacerFrameRef.current)
    }
    newTurnSpacerFrameRef.current = window.requestAnimationFrame(() => {
      newTurnSpacerFrameRef.current = null
      updateNewTurnSpacer(anchorId)
    })
    return () => {
      if (newTurnSpacerFrameRef.current != null) {
        window.cancelAnimationFrame(newTurnSpacerFrameRef.current)
        newTurnSpacerFrameRef.current = null
      }
    }
  }, [layoutSignature, updateNewTurnSpacer])

  useEffect(() => {
    if (!scrollToStartKey || !hasMessages) return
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
    return () => {
      if (startScrollFrameRef.current != null) {
        window.cancelAnimationFrame(startScrollFrameRef.current)
        startScrollFrameRef.current = null
      }
      if (startScrollTimeoutRef.current != null) {
        window.clearTimeout(startScrollTimeoutRef.current)
        startScrollTimeoutRef.current = null
      }
    }
  }, [hasMessages, scrollToSessionStart, scrollToStartKey])


  const scrollToEntry = useEffectEvent((entryId: string) => {
    const root = containerRef.current
    if (!root) return false
    const target = findEntryAnchor(root, entryId)
    if (!target) return false
    stickContextRef.current?.stopScroll()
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

  useEffect(() => {
    if (!scrollEntryId || !hasMessages) return
    const entryId = scrollEntryId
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
    return () => {
      if (entryScrollFrameRef.current != null) {
        window.cancelAnimationFrame(entryScrollFrameRef.current)
        entryScrollFrameRef.current = null
      }
      for (const timeoutId of entryScrollTimeoutRefs.current) {
        window.clearTimeout(timeoutId)
      }
      entryScrollTimeoutRefs.current = []
    }
  }, [hasMessages, scrollEntryId, scrollToEntry, scrollToSessionStart])

  const handleSelectTurn = useCallback((turnId: string) => {
    document.getElementById(turnId)?.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [])

  return (
    <div
      ref={containerRef}
      className={`relative min-h-0 flex-1 ${customization?.classNames?.messageListRoot ?? ""}`}
    >
      {turnNavItems.length > 1 ? (
        <TurnNavRail
          items={turnNavItems}
          activeTurnId={activeTurnId ?? lastTurnId}
          onSelectTurn={handleSelectTurn}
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
          className={`px-5 pb-7 pt-8 sm:px-10 sm:pt-10 ${
            customization?.classNames?.messageListViewport ?? ""
          }`}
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
            stickyTurn={stickyTurn}
            customization={customization}
            followupTurnId={followupTurnId}
            postChatFollowup={postChatFollowup}
            isViewer={isViewer}
            isLoadingHistory={isLoadingHistory}
          />
          <div ref={newTurnSpacerRef} aria-hidden="true" className="pointer-events-none w-full" />
        </StickToBottom.Content>
        <ScrollToBottomButton />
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
  stickyTurn,
  customization,
  followupTurnId,
  postChatFollowup,
  isViewer,
  isLoadingHistory,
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
  stickyTurn: AssistantTurnRenderBlock | null
  customization?: ChatViewCustomization
  followupTurnId: string | null
  postChatFollowup: PostChatFollowup | null
  isViewer: boolean
  isLoadingHistory: boolean
}) {
  const { scrollToBottom } = useStickToBottomContext()

  const handleJumpToLatest = useCallback(() => {
    if (lastTurnId) {
      document.getElementById(lastTurnId)?.scrollIntoView({ behavior: "smooth", block: "end" })
      return
    }
    scrollToBottom()
  }, [lastTurnId, scrollToBottom])

  return (
    <div className={`mx-auto max-w-[748px] ${customization?.classNames?.messageListContent ?? ""}`}>
      <div className={`min-w-0 flex flex-col gap-9 ${customization?.classNames?.messageListInner ?? ""}`}>
        {stickyTurn ? (
          <StickyStatusBar
            sessionId={sessionId}
            messages={stickyTurn.messages}
            isLastTurn={stickyTurn.anchorId === lastTurnId}
            isStreaming={stickyTurn.isStreaming}
            onJumpToLatest={handleJumpToLatest}
          />
        ) : null}

        {renderBlocks.length === 0 && isLoadingHistory ? (
          <HistoryLoadingPlaceholder />
        ) : renderBlocks.length === 0 ? (
          customization?.components?.EmptyState ? (
            <customization.components.EmptyState />
          ) : (
            <div className={`flex flex-col items-center justify-center gap-3 py-24 text-[hsl(var(--muted-foreground))] ${customization?.classNames?.emptyState ?? ""}`}>
              <MessageSquare size={40} strokeWidth={1.5} />
              <span className="text-base font-medium">开始对话</span>
              <span className="text-sm opacity-60">在下方输入消息开始聊天</span>
            </div>
          )
        ) : (
          renderBlocks.map((block, blockIndex) => {
            if (block.type === "message") {
              return (
                <div
                  key={block.key}
                  id={block.anchorId ?? undefined}
                  data-entry-id={block.message.entry_id}
                  className="msg-animate scroll-mt-6"
                >
                  {isUserMessage(block.message) ? (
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
              const nextBlock = renderBlocks[blockIndex + 1]
              const hasExitPlan = block.messages.some((message) =>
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

              return (
                <div
                  key={block.key}
                  id={block.anchorId}
                  data-turn-id={block.anchorId}
                  data-entry-id={block.messages[0]?.entry_id}
                  className="msg-animate flex scroll-mt-6 flex-col gap-4"
                >
                  <RenderErrorBoundary
                    label="助手消息"
                    details={block.key}
                    resetKey={getMessagesResetSignature(block.messages)}
                  >
                    {customization?.components?.AssistantTurn ? (
                      <customization.components.AssistantTurn
                        turnKey={block.key}
                        sessionId={sessionId}
                        messages={block.messages}
                        isStreaming={block.isStreaming}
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
                      messages={block.messages}
                      isStreaming={block.isStreaming}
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
                        messages={extractLatestPlanMessages(messages)}
                        sessionStatus={sessionStatus}
                        onConfirmPlan={onConfirmPlan}
                      />
                    </RenderErrorBoundary>
                  ) : null}
                  {block.anchorId === followupTurnId ? (
                    <PostChatFollowupBlock
                      sessionId={sessionId}
                      followup={postChatFollowup}
                      isViewer={isViewer}
                    />
                  ) : null}
                </div>
              )
            }

            if (block.type === "compaction") {
              return (
                <div key={block.key} className="msg-animate">
                  <CompactionCard
                    sessionId={sessionId}
                    compaction={block.message.compaction}
                    status={block.message.status}
                  />
                </div>
              )
            }

            return <PlanningDivider key={block.key} kind={block.kind} />
          })
        )}

        {sessionStatus === "interrupted" && !hasInterruptedTurn ? (
          <div className="flex">
            <div className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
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

function PlanningDivider({ kind }: { kind: "enter" | "exit" }) {
  const isEnter = kind === "enter"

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
