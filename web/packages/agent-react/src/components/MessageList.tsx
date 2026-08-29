import type {
  AskUserAnswerData,
  ChatMessage,
  PostChatFollowup,
  ResultFeedback,
} from "@blade-hq/agent-client"
import { isHiddenInternalMessage } from "@blade-hq/agent-client"
import { ChevronDown, Layers, Lightbulb, MessageSquare } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom"
import { cn } from "../lib/utils"
import { useMessagePin } from "../hooks/use-message-pin"
import { AssistantTurnBlock } from "./AssistantTurnBlock"
import { RenderErrorBoundary } from "./RenderErrorBoundary"
import {
  HistoricalResultFeedback,
  PostChatFollowupBlock,
  type FollowupInteractionEvent,
} from "./PostChatFollowupBlock"
import type { ToolCallRenderer } from "./ToolCallBlock"
import {
  ErrorMessageBlock,
  UserMessageBubble,
  isErrorMessage,
  isUserMessage,
} from "./UserMessageBubble"

type RenderBlock =
  | { type: "message"; message: ChatMessage; key: string }
  | { type: "assistant_turn"; messages: ChatMessage[]; key: string; isStreaming: boolean }
  | { type: "compaction"; key: string }
  | { type: "planning_divider"; kind: "enter" | "exit"; key: string }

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
  if (modeChange?.to === "planning") return "enter"
  if (modeChange?.from === "planning") return "exit"
  return null
}

function getMessageResetSignature(messages: ChatMessage[]): string {
  return messages
    .map((message) => {
      const contentSize =
        typeof message.content === "string" ? message.content.length : message.content.length
      const toolSignature =
        message.tool_calls
          ?.map((toolCall) => `${toolCall.id}:${toolCall.status ?? ""}`)
          .join(",") ?? ""
      return [
        message.entry_id ?? message.timestamp ?? message.role,
        message.status ?? "",
        contentSize,
        toolSignature,
      ].join(":")
    })
    .join("|")
}

interface Props {
  messages: ChatMessage[]
  postChatFollowup?: PostChatFollowup | null
  onSuggestion?: (value: string) => void
  isStreaming: boolean
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  toolCallRenderer?: ToolCallRenderer
  hidePlanUpdateTools?: boolean
  emptyState?: ReactNode
  className?: string
  /** 会话 id；传给助手消息的统一上下文。 */
  sessionId?: string
  isViewer?: boolean
  onFollowupInteraction?: (event: FollowupInteractionEvent) => void
  resultFeedbackByEntry?: ReadonlyMap<string, ResultFeedback>
  onResultFeedbackSaved?: (feedback: ResultFeedback) => void
  historyPaging?: {
    hasOlder: boolean
    loading: boolean
    /** Resolves true only when the paging cursor advanced. */
    loadOlder: (beforeCommit?: () => void) => Promise<boolean>
  }
}

/**
 * 消息列表：use-stick-to-bottom 自动滚动 + 按轮次分组渲染。
 * 相比第一方版本去掉了轮次导航栏、吸顶状态条与规划摘要卡片。
 */
export function MessageList({
  messages,
  postChatFollowup,
  onSuggestion,
  isStreaming,
  sessionStatus,
  askAnswers,
  onAnswer,
  toolCallRenderer,
  hidePlanUpdateTools = false,
  emptyState,
  className,
  sessionId,
  isViewer = false,
  onFollowupInteraction,
  resultFeedbackByEntry = new Map(),
  onResultFeedbackSaved,
  historyPaging,
}: Props) {
  const visibleRootMessages = messages.filter((message) => {
    if ((message.loop_name ?? "root") !== "root") return false
    if (isHiddenInternalMessage(message)) return false
    if (message.kind === "context") return false
    return message.role !== "tool" || getPlanningDividerKind(message) !== null
  })
  const userMessages = visibleRootMessages.filter((message) => isUserMessage(message))
  const latestUserMessage = userMessages.at(-1)
  const latestPromptText = latestUserMessage
    ? (typeof latestUserMessage.content === "string"
      ? latestUserMessage.content
      : latestUserMessage.content.filter((part) => part.type === "text").map((part) => part.text).join(""))
        .replace(/\s+/g, " ").trim()
    : ""
  const latestPromptPreview = latestPromptText.length > 80 ? `${latestPromptText.slice(0, 80)}…` : latestPromptText
  // AgentSession 的真实发送会先插入 local-user 乐观消息；历史加载是服务端 ID，
  // 仍应落到底部。纯 LLM 消息没有 entry_id，也属于本地即时发送。
  const shouldPinLatestUser =
    latestUserMessage != null &&
    (latestUserMessage.entry_id == null || latestUserMessage.entry_id.startsWith("local-user-"))
  const renderBlocks = useMemo(() => {
    const visible = messages.filter((message) => {
      if ((message.loop_name ?? "root") !== "root") return false
      if (isHiddenInternalMessage(message)) return false
      if (message.kind === "context") return false
      if (message.kind === "compaction") return true
      return message.role !== "tool" || getPlanningDividerKind(message) !== null
    })

    const blocks: RenderBlock[] = []
    let assistantBuffer: ChatMessage[] = []
    let assistantTurnCount = 0

    const flushAssistant = () => {
      if (assistantBuffer.length === 0) return
      assistantTurnCount += 1
      const first = assistantBuffer[0]
      blocks.push({
        type: "assistant_turn",
        messages: assistantBuffer,
        key: first.entry_id ?? `assistant-${assistantTurnCount}`,
        isStreaming: assistantBuffer.some((message) => message.status === "streaming"),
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
        blocks.push({ type: "compaction", key: message.entry_id ?? `compaction-${blocks.length}` })
        continue
      }

      if (message.role === "assistant") {
        assistantBuffer.push(message)
        continue
      }

      flushAssistant()
      blocks.push({
        type: "message",
        message,
        key: message.render_id ?? message.entry_id ?? `${message.role}-${blocks.length}`,
      })
    }

    flushAssistant()

    // 流式中但最后一块还是用户消息：补一个空的助手轮，承载生成状态和后续输出。
    const last = blocks[blocks.length - 1]
    if (isStreaming) {
      if (last?.type === "assistant_turn") {
        last.isStreaming = true
      } else if (last?.type === "message" && isUserMessage(last.message)) {
        blocks.push({
          type: "assistant_turn",
          messages: [
            {
              role: "assistant",
              content: "",
              entry_id: `pending-assistant-${last.key}`,
              status: "streaming",
              loop_name: "root",
            },
          ],
          key: `pending-assistant-${last.key}`,
          isStreaming: true,
        })
      }
    }

    return blocks
  }, [messages, isStreaming])

  return (
    <div className={cn("blade-chat-messages relative min-h-0 flex-1", className)}>
      {isStreaming ? <output className="sr-only">正在生成回复</output> : null}
      <StickToBottom
        key={sessionId ?? "no-session"}
        className="h-full overflow-y-hidden"
        initial="instant"
        resize="instant"
      >
        <StickToBottom.Content className="blade-chat-messages-scroll">
          <div className="blade-chat-messages-content mx-auto max-w-[748px]">
            {historyPaging && (historyPaging.hasOlder || historyPaging.loading)
              ? <LoadOlderSentinel {...historyPaging} />
              : null}
            {isStreaming && latestUserMessage && latestPromptPreview ? (
              <button
                type="button"
                className="sticky top-0 z-20 mb-4 w-full truncate rounded-2xl border border-[hsl(var(--primary)/0.2)] bg-[hsl(var(--background)/0.92)] px-4 py-3 text-left text-sm font-medium shadow-sm backdrop-blur"
                onClick={() => Array.from(document.querySelectorAll<HTMLElement>("[data-entry-id]")).find((el) => el.dataset.entryId === latestUserMessage.entry_id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
                aria-label="跳转到当前提问"
              >
                {latestPromptPreview}
              </button>
            ) : null}
            <div className="flex min-w-0 flex-col">
              {renderBlocks.length === 0
                ? (emptyState ?? (
                    <div className="blade-chat-empty">
                      <MessageSquare size={40} strokeWidth={1.5} />
                      <span className="text-base font-medium">开始对话</span>
                      <span className="text-sm opacity-60">在下方输入消息开始聊天</span>
                    </div>
                  ))
                : renderBlocks.map((block) => {
                    if (block.type === "message") {
                      return (
                        <div key={block.key} data-entry-id={block.message.entry_id}>
                          {isUserMessage(block.message) ? (
                            <UserMessageBubble message={block.message} />
                          ) : isErrorMessage(block.message) ? (
                            <ErrorMessageBlock message={block.message} />
                          ) : null}
                        </div>
                      )
                    }

                    if (block.type === "assistant_turn") {
                      const blockFeedback = block.messages
                        .map((message) =>
                          message.entry_id
                            ? resultFeedbackByEntry.get(message.entry_id)
                            : undefined,
                        )
                        .find((feedback): feedback is ResultFeedback => feedback != null)
                      const hasActiveFollowup = Boolean(
                        postChatFollowup &&
                          block.messages.some(
                            (message) => message.entry_id === postChatFollowup.assistant_entry_id,
                          ),
                      )
                      return (
                        <div key={block.key} data-entry-id={block.messages[0]?.entry_id}>
                          <RenderErrorBoundary
                            label="助手消息"
                            details={block.key}
                            resetKey={getMessageResetSignature(block.messages)}
                          >
                            <AssistantTurnBlock
                              messages={block.messages}
                              isStreaming={block.isStreaming}
                              askAnswers={askAnswers}
                              onAnswer={onAnswer}
                              sessionStatus={sessionStatus}
                              toolCallRenderer={toolCallRenderer}
                              hidePlanUpdateTools={hidePlanUpdateTools}
                              sessionId={sessionId}
                            />
                            {blockFeedback && !hasActiveFollowup ? (
                              <HistoricalResultFeedback feedback={blockFeedback} />
                            ) : null}
                            {hasActiveFollowup && postChatFollowup ? (
                              <PostChatFollowupBlock
                                followup={postChatFollowup}
                                sessionId={sessionId}
                                onSuggestion={onSuggestion}
                                isViewer={isViewer}
                                onInteraction={onFollowupInteraction}
                                savedFeedback={blockFeedback}
                                onFeedbackSaved={onResultFeedbackSaved}
                              />
                            ) : null}
                          </RenderErrorBoundary>
                        </div>
                      )
                    }

                    if (block.type === "compaction") {
                      return (
                        <div
                          key={block.key}
                          className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]"
                        >
                          <Layers size={12} />
                          <span>上下文已压缩</span>
                        </div>
                      )
                    }

                    return <PlanningDivider key={block.key} kind={block.kind} />
                  })}

              {sessionStatus === "interrupted" && !isStreaming ? (
                <div className="flex">
                  <div className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
                    已中断
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </StickToBottom.Content>
        <PinLatestUserMessage
          key={sessionId ?? "no-session"}
          userMessageCount={userMessages.length}
          shouldPinLatestUser={shouldPinLatestUser}
          targetKey={
            latestUserMessage?.render_id ??
            latestUserMessage?.entry_id ??
            (latestUserMessage ? `user:${userMessages.length}` : null)
          }
        />
        <ScrollToBottomButton />
      </StickToBottom>
    </div>
  )
}

function LoadOlderSentinel({
  hasOlder,
  loading,
  loadOlder,
}: {
  hasOlder: boolean
  loading: boolean
  loadOlder: (beforeCommit?: () => void) => Promise<boolean>
}) {
  const { contentRef, scrollRef } = useStickToBottomContext()
  const sentinelRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef({ hasOlder, loading, loadOlder })
  stateRef.current = { hasOlder, loading, loadOlder }

  useEffect(() => {
    const sentinel = sentinelRef.current
    const scroller = scrollRef.current
    if (!sentinel || !scroller || typeof IntersectionObserver === "undefined") return
    let entered = false
    let disposed = false

    const firstVisible = () => {
      const top = scroller.getBoundingClientRect().top
      for (const row of contentRef.current?.querySelectorAll<HTMLElement>("[data-entry-id]") ?? []) {
        const rect = row.getBoundingClientRect()
        if (rect.bottom >= top) return { id: row.dataset.entryId, offset: rect.top - top }
      }
      return null
    }
    const load = async () => {
      if (disposed || !stateRef.current.hasOlder || stateRef.current.loading) return
      const commitSnapshot: {
        anchor: { id: string | undefined; offset: number } | null
        height: number
      } = { anchor: null, height: scroller.scrollHeight }
      let advanced = false
      try {
        advanced = await stateRef.current.loadOlder(() => {
          commitSnapshot.anchor = firstVisible()
          commitSnapshot.height = scroller.scrollHeight
        })
      } catch {
        return
      }
      if (disposed) return
      // The paging controller resolves after publishing its new snapshot, but
      // React may not have committed the prepended rows yet. Anchor against the
      // next layout, never against the old DOM that initiated the request.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      if (disposed) return
      const anchor = commitSnapshot.anchor
      const heightBefore = commitSnapshot.height
      const anchored = anchor?.id
        ? Array.from(contentRef.current?.querySelectorAll<HTMLElement>("[data-entry-id]") ?? [])
          .find((row) => row.dataset.entryId === anchor.id)
        : null
      if (anchored && anchor) {
        scroller.scrollTop += anchored.getBoundingClientRect().top
          - scroller.getBoundingClientRect().top
          - anchor.offset
      } else {
        scroller.scrollTop += scroller.scrollHeight - heightBefore
      }
      if (
        !disposed &&
        advanced &&
        stateRef.current.hasOlder &&
        !stateRef.current.loading &&
        scroller.scrollHeight <= scroller.clientHeight
      ) {
        await load()
      }
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) {
          entered = false
          return
        }
        if (entered) return
        entered = true
        void load()
      },
      { root: scroller, rootMargin: "160px 0px 0px" },
    )
    observer.observe(sentinel)
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [contentRef, scrollRef])

  return (
    <div ref={sentinelRef} data-history-sentinel className="flex h-6 items-center justify-center">
      {loading ? <span className="text-xs text-[hsl(var(--muted-foreground))]">正在加载更早消息…</span> : null}
    </div>
  )
}

/** SDK 与内置 Web 使用相同的新发言契约：把本轮用户消息放到视口顶部。 */
function PinLatestUserMessage({
  userMessageCount,
  shouldPinLatestUser,
  targetKey,
}: {
  userMessageCount: number
  shouldPinLatestUser: boolean
  targetKey: string | null
}) {
  const { contentRef, scrollRef, scrollToBottom, stopScroll } = useStickToBottomContext()
  const previousCountRef = useRef(userMessageCount)
  const spacerHeightRef = useRef(0)
  const getScrollElement = useCallback(() => scrollRef.current, [scrollRef])
  const getContentElement = useCallback(() => contentRef.current, [contentRef])
  const getTargetElement = useCallback(() => {
    const rows = contentRef.current?.querySelectorAll<HTMLElement>(".blade-chat-user-row")
    return rows?.item((rows?.length ?? 0) - 1) ?? null
  }, [contentRef])
  const getSpacerHeight = useCallback(() => spacerHeightRef.current, [])
  const setSpacerHeight = useCallback(
    (height: number) => {
      spacerHeightRef.current = height
      const content = contentRef.current
      if (!content) return
      if (height > 0) content.style.setProperty("--blade-chat-pin-spacer", `${height}px`)
      else content.style.removeProperty("--blade-chat-pin-spacer")
    },
    [contentRef],
  )

  useMessagePin({
    targetKey,
    pinTarget: shouldPinLatestUser,
    getScrollElement,
    getContentElement,
    getTargetElement,
    getSpacerHeight,
    setSpacerHeight,
    stopAutoScroll: stopScroll,
    scrollToBottom,
  })

  useEffect(() => {
    if (
      userMessageCount > previousCountRef.current &&
      !shouldPinLatestUser
    ) {
      scrollToBottom("instant")
    }
    previousCountRef.current = userMessageCount
  }, [scrollToBottom, shouldPinLatestUser, userMessageCount])
  return null
}

function ScrollToBottomButton() {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext()
  const [visible, setVisible] = useState(false)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 防抖：isAtBottom 变为 true 时不立即隐藏，等 300ms 确认稳定后再隐藏
  // 避免流式内容高度变化导致 isAtBottom 在 true/false 之间快速切换闪烁
  useEffect(() => {
    if (isAtBottom) {
      // 启动延迟隐藏定时器
      if (!hideTimerRef.current) {
        hideTimerRef.current = setTimeout(() => {
          setVisible(false)
          hideTimerRef.current = null
        }, 300)
      }
    } else {
      // 不在底部，取消所有待执行的隐藏，立即显示
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current)
        hideTimerRef.current = null
      }
      setVisible(true)
    }

    return () => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current)
        hideTimerRef.current = null
      }
    }
  }, [isAtBottom])

  // hook 必须在任何早退之前调用，否则 visible 变化时 hook 顺序不一致
  const handleClick = useCallback(() => {
    // 点击滚动到底部时立即隐藏按钮，避免闪烁
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
    setVisible(false)
    scrollToBottom()
  }, [scrollToBottom])

  if (!visible) return null

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label="滚动到底部"
      className="blade-chat-scroll-bottom absolute bottom-4 right-4 flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
    >
      <ChevronDown size={14} />
      {/* 窄容器里这行字会横跨近半个宽度，收起来只留图标；可访问名由 aria-label 保住。 */}
      <span className="blade-chat-scroll-bottom-label">滚动到底部</span>
    </button>
  )
}

function PlanningDivider({ kind }: { kind: "enter" | "exit" }) {
  return (
    <div className="flex items-center gap-3 py-1">
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-amber-400/40 to-transparent" />
      <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-300">
        <Lightbulb size={12} />
        <span>{kind === "enter" ? "进入规划模式" : "规划完成"}</span>
      </div>
      <div className="h-px flex-1 bg-gradient-to-r from-transparent via-amber-400/40 to-transparent" />
    </div>
  )
}
