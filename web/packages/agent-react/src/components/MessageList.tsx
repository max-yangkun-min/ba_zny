import { BackgroundWakeNotice } from "./BackgroundWakeNotice"
import type {
  AskUserAnswerData,
  ChatMessage,
  PostChatFollowup,
  ResultFeedback,
} from "@blade-hq/agent-client/internal"
import { isBackgroundWakeMessage, isHiddenInternalMessage } from "@blade-hq/agent-client/internal"
import { ChevronDown, Layers, Lightbulb, MessageSquare } from "lucide-react"
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom"
import {
  useTurnNavigation,
  type TurnNavItem,
  type TurnNavigationSource,
} from "../hooks/use-turn-navigation"
import { TurnNavRail } from "./TurnNavRail"
import { cn } from "../lib/utils"
import { useMessagePin } from "../hooks/use-message-pin"
import { useTypewriterReveal } from "../hooks/use-typewriter-reveal"
import { AssistantTurnBlock } from "./AssistantTurnBlock"
import { RenderErrorBoundary } from "./RenderErrorBoundary"
import {
  HistoricalResultFeedback,
  PostChatFollowupBlock,
  type FollowupInteractionEvent,
} from "./PostChatFollowupBlock"
import type { ChatViewClassNames, ChatViewRenderers } from "./ChatSurface"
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
  hidePlanUpdateTools?: boolean
  /** 无消息时替换默认空状态。 */
  emptyState?: ReactNode
  /** 各可见区块的 className 落点；键与元素上的 `blade-chat-*` 锚点一一对应。 */
  classNames?: ChatViewClassNames
  /** 区块级渲染器；返回 null 走默认渲染。 */
  renderers?: ChatViewRenderers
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
  /**
   * 消息导航的数据源（目录 + 定位）。不传就没有导航轨道，也不会请求目录——
   * 纯 LLM 会话与自带入口的宿主都属于这种。
   */
  turnNavigation?: TurnNavigationSource
  /**
   * 用户点了停止（还没等服务端确认）——打字机式显示节流要在这一刻立刻整段
   * 显示已到达内容，不能等 chat:stop 的服务端回包才响应。跟 isStreaming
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
  hidePlanUpdateTools = false,
  emptyState,
  classNames,
  renderers,
  sessionId,
  isViewer = false,
  onFollowupInteraction,
  resultFeedbackByEntry = new Map(),
  onResultFeedbackSaved,
  historyPaging,
  turnNavigation,
  isStopping = false,
  onRevealingChange,
  isReplay = false,
}: Props) {
  // messages 只在服务端真的推来新内容时才变——记成 useMemo 而不是每次渲染
  // 直接 filter，是为了让下面 renderBlocks 的 useMemo 能在打字机节流逐帧
  // 推进（只有 contentReveal.displayedText 变化）时正确判定"结构没变，不用
  // 重算"，不然这里每次都是新数组，renderBlocks 的依赖判断形同虚设。
  const visibleRootMessages = useMemo(
    () =>
      messages.filter((message) => {
        if ((message.loop_name ?? "root") !== "root") return false
        if (isHiddenInternalMessage(message) && !isBackgroundWakeMessage(message)) return false
        if (message.kind === "context") return false
        return message.role !== "tool" || getPlanningDividerKind(message) !== null
      }),
    [messages],
  )

  // 打字机式显示节流：服务端到达速率天然不均匀（一次推 5 个字、一次推 20
  // 个字），直接原样渲染会显得忽快忽慢。只对"当前最新一条助手消息"生效——
  // 历史里更早的消息内容早就定型了，不会再变化，谈不上节流的必要。
  const latestAssistantIndex = (() => {
    for (let i = visibleRootMessages.length - 1; i >= 0; i -= 1) {
      if (visibleRootMessages[i].role === "assistant") return i
    }
    return -1
  })()
  const latestAssistantMessage =
    latestAssistantIndex >= 0 ? visibleRootMessages[latestAssistantIndex] : undefined
  // 纯 LLM 模式的消息没有 entry_id/render_id（不经过 AgentSession 投影），
  // 光靠这两个字段区分不出"换了一条全新的消息"——两条消息都取不到值时
  // resetKey 会一直是同一个 null，hook 会误以为是同一段内容在续播，把新
  // 消息也当成"从已显示 0 个字开始追赶"而不是"第一批立即整段显示"。落到
  // 数组下标兜底：消息只会追加不会重排，下标本身就能唯一区分"这是第几条"。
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

  // 打字机内容覆盖只在渲染这一帧的 JSX 里对当前活跃消息现算现用（见下面
  // applyReveal），不再经过这条 useMemo 链路。之前这里把每帧变化的
  // displayedText 烤进 revealedMessages 数组、再喂给 renderBlocks，等于
  // 节流每推进一帧就要对全部历史重新分组一遍——历史越长单帧越贵，长会话下
  // 就是"打字卡一下吐一坨"的根子。renderBlocks 现在直接建在结构稳定的
  // visibleRootMessages 上，只有服务端真的推来新内容时才重算。
  const applyReveal = useCallback(
    (message: ChatMessage): ChatMessage => {
      if (message !== latestAssistantMessage) return message
      const content = typeof message.content === "string" ? contentReveal.displayedText : message.content
      const reasoning = message.reasoning != null ? reasoningReveal.displayedText : message.reasoning
      // 同一条助手消息可以既有正文又带 tool_calls（比如问答卡片）——tool_calls
      // 不走这层节流，一到达就整段渲染。模型只会在写完正文之后才发起工具
      // 调用，如果正文还没播完就把 tool_calls 原样透出去，会出现"正文还在
      // 慢慢打字，工具卡片却已经完整弹出来"这种跟生成顺序倒挂的观感。这里
      // 不是把正文强行贴平去迁就 tool_calls（那样闪一大段更难看），而是反过来
      // 按住 tool_calls，等正文/推理都按正常节奏播完了再放出来。
      const toolCalls = isRevealingAny ? undefined : message.tool_calls
      return { ...message, content, reasoning, tool_calls: toolCalls }
    },
    [latestAssistantMessage, contentReveal.displayedText, reasoningReveal.displayedText, isRevealingAny],
  )

  const userMessages = visibleRootMessages.filter((message) => isUserMessage(message))
  const latestUserMessage = userMessages.at(-1)
  // AgentSession 的真实发送会先插入 local-user 乐观消息；历史加载是服务端 ID，
  // 仍应落到底部。纯 LLM 消息没有 entry_id，永远等不到"服务端确认"这个释放
  // 信号，只能靠 isStreaming 自己决定还要不要继续顶置——否则回复一说完，
  // 顶置和留白会一直挂着到下一轮或用户手动滚动才放手。
  const shouldPinLatestUser =
    latestUserMessage != null &&
    (latestUserMessage.entry_id == null
      ? isStreaming
      : latestUserMessage.entry_id.startsWith("local-user-"))
  const renderBlocks = useMemo(() => {
    const visible = visibleRootMessages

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
    // isRevealingAny 也要算进来：服务端可能已经说完了（isStreaming 变
    // false），但打字机节流还没把最后这点内容追平——AssistantTurnBlock 的
    // 折叠/展开、思考过程是否显示等一大批行为都是照着这个 isStreaming 走的，
    // 提前把它关掉，会出现"字还没打完，这堆状态已经按完成态收起来了"这种
    // 跟视觉进度对不上的观感。
    const last = blocks[blocks.length - 1]
    if (isStreaming || isRevealingAny) {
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
  }, [visibleRootMessages, isStreaming, isRevealingAny])

  const rootRef = useRef<HTMLDivElement>(null)
  // 「跟随到底」与"新发言顶置"会继续写 scrollTop，把视口从目标行上拽走：
  // 定位一开始就先让它们松手。句柄由 StickToBottom 子树里的桥接组件填进来。
  const stopAutoScrollRef = useRef<(() => void) | null>(null)
  const {
    items: turnNavItems,
    activeEntryId: activeNavTurnId,
    loadingEntryId: navLoadingTurnId,
    error: turnNavError,
    failedEntryId: navFailedTurnId,
    selectEntry,
  } = useTurnNavigation({
    sessionId,
    ...turnNavigation,
    // 没有导航数据源的宿主不会渲染轨道，也就点不到；给个不会成功的空实现，
    // 免得任何调用路径把它当成可选。
    locateEntry: turnNavigation?.locateEntry ?? (() => Promise.resolve(false)),
    cancelPendingLocate: turnNavigation?.cancelPendingLocate,
    getLoadedEntryElement: (entryId) => findEntryRow(rootRef.current, entryId),
    // SDK 的列表不做虚拟化：行没挂出来就是消息不在窗口里。
    isEntryLoaded: (entryId) => findEntryRow(rootRef.current, entryId) !== null,
    beforeSeek: () => stopAutoScrollRef.current?.(),
  })
  // 视口所在的轮（由下面那个桥接组件按滚动位置报上来）优先——用户手动滚到别处后，刻度要跟着走，
  // 不能一直停在刚才定位/选中的那条；测量还没出来时退回 hook 里的活动目标，最后才是最新一条发言。
  // 内置 Web 同样以自己测出来的视口为准。
  const [viewportNavTurnId, setViewportNavTurnId] = useState<string | null>(null)
  const latestNavTurnId = turnNavItems.at(-1)?.id ?? null

  return (
    <div
      ref={rootRef}
      part="messages"
      className={cn("blade-chat-messages relative min-h-0 flex-1", classNames?.messageList)}
    >
      {isStreaming || isRevealingAny ? <output className="sr-only">正在生成回复</output> : null}
      {/* 刻度轨绝对定位在列表右侧，不占消息宽度；少于两条发言时它自己不渲染。 */}
      <TurnNavRail
        items={turnNavItems}
        activeTurnId={viewportNavTurnId ?? activeNavTurnId ?? latestNavTurnId}
        loadingTurnId={navLoadingTurnId}
        error={turnNavError}
        failedTurnId={navFailedTurnId}
        onSelectTurn={selectEntry}
      />
      <StickToBottom
        key={sessionId ?? "no-session"}
        className="h-full overflow-y-hidden"
        initial="instant"
        resize="instant"
      >
        <StickToBottom.Content part="messages-scroll" className={cn("blade-chat-messages-scroll", classNames?.messagesScroll)}>
          <div part="messages-content" className={cn("blade-chat-messages-content mx-auto max-w-[748px]", classNames?.messagesContent)}>
            {historyPaging && (historyPaging.hasOlder || historyPaging.loading)
              ? <LoadOlderSentinel {...historyPaging} />
              : null}
            <div className="flex min-w-0 flex-col">
              {renderBlocks.length === 0
                ? (emptyState ?? (
                    <div part="empty" className={cn("blade-chat-empty", classNames?.empty)}>
                      <MessageSquare size={40} strokeWidth={1.5} />
                      <span className="text-base font-medium">开始对话</span>
                      <span className="text-sm opacity-60">在下方输入消息开始聊天</span>
                    </div>
                  ))
                : renderBlocks.map((block) => {
                    if (block.type === "message") {
                      return (
                        <div key={block.key} data-entry-id={block.message.entry_id}>
                          {isBackgroundWakeMessage(block.message) ? (
                            <BackgroundWakeNotice />
                          ) : isUserMessage(block.message) ? (
                            <UserMessageBubble
                              message={block.message}
                              classNames={classNames}
                              renderers={renderers}
                            />
                          ) : isErrorMessage(block.message) ? (
                            <ErrorMessageBlock
                              message={block.message}
                              className={classNames?.errorMessage}
                            />
                          ) : null}
                        </div>
                      )
                    }

                    if (block.type === "assistant_turn") {
                      // 只有包含当前活跃消息的这一个 block 才需要现算打字机
                      // 覆盖；其余 block 的 messages 引用保持不变，不会因为
                      // 别的 block 在吐字就跟着重新渲染。
                      const displayMessages =
                        latestAssistantMessage && block.messages.includes(latestAssistantMessage)
                          ? block.messages.map(applyReveal)
                          : block.messages
                      const blockFeedback = displayMessages
                        .map((message) =>
                          message.entry_id
                            ? resultFeedbackByEntry.get(message.entry_id)
                            : undefined,
                        )
                        .find((feedback): feedback is ResultFeedback => feedback != null)
                      // 跟 tool_calls 一样：本轮小结是"这轮说完之后"才有意义的
                      // 东西，正文还在打字的时候就冒出来，会显得比正文本身先
                      // 说完，等正文/推理都追平了再放出来。
                      const hasActiveFollowup = Boolean(
                        !isRevealingAny &&
                          postChatFollowup &&
                          displayMessages.some(
                            (message) => message.entry_id === postChatFollowup.assistant_entry_id,
                          ),
                      )
                      return (
                        <div key={block.key} data-entry-id={displayMessages[0]?.entry_id}>
                          <RenderErrorBoundary
                            label="助手消息"
                            details={block.key}
                            resetKey={getMessageResetSignature(displayMessages)}
                          >
                            <AssistantTurnBlock
                              messages={displayMessages}
                              isStreaming={block.isStreaming}
                              askAnswers={askAnswers}
                              onAnswer={onAnswer}
                              sessionStatus={sessionStatus}
                              classNames={classNames}
                              renderers={renderers}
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
                                className={classNames?.followup}
                                suggestionClassName={classNames?.followupAction}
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
          // 服务端可能已经说完了（isStreaming 变 false），但打字机节流还在慢慢
          // 播最后那点差量——useMessagePin 的 !isStreaming 释放分支不知道这件
          // 事，会把 spacer 立刻清零，重新引发"顶到最上面又弹下去"这个 bug，
          // 只是触发条件从"服务端还在吐字"变成了"节流还没追平"。
          isStreaming={isStreaming || isRevealingAny}
          targetKey={
            latestUserMessage?.render_id ??
            latestUserMessage?.entry_id ??
            (latestUserMessage ? `user:${userMessages.length}` : null)
          }
        />
        <ScrollToBottomButton className={classNames?.scrollToBottom} />
        <StopAutoScrollBridge stopRef={stopAutoScrollRef} />
        <ViewportTurnBridge
          rootRef={rootRef}
          items={turnNavItems}
          onActiveChange={setViewportNavTurnId}
        />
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
  isStreaming,
  targetKey,
}: {
  userMessageCount: number
  shouldPinLatestUser: boolean
  isStreaming: boolean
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
      const previousHeight = spacerHeightRef.current
      spacerHeightRef.current = height
      const content = contentRef.current
      if (!content) return
      if (height > 0) {
        content.style.setProperty("--blade-chat-pin-spacer", `${height}px`)
        return
      }
      if (previousHeight > 0) {
        // 回复很短、还没等到空白自然收完就说完时，直接把这个 CSS 变量瞬间
        // 清零会让它撑着的 padding-bottom 在同一帧骤降，scrollHeight 跟着
        // 骤降，浏览器会把 scrollTop 硬夹到新的可滚动范围，观感是页面"哗"
        // 一下弹走（跟内置 Web 版本的 releaseNewTurnPin 是同一个 bug）。
        // 自定义属性本身不能直接 transition（未注册的 CSS 变量不支持插值），
        // 改成给消费它的 padding-bottom 补一个一次性过渡——浏览器发现
        // padding-bottom 的计算值在这次变化前后不同、又有 transition 声明，
        // 会按这个过渡逐帧动画，不需要变量本身可动画。
        content.style.transition = "padding-bottom 220ms ease-out"
        content.style.removeProperty("--blade-chat-pin-spacer")
        window.setTimeout(() => {
          if (contentRef.current === content) content.style.transition = ""
        }, 240)
        return
      }
      content.style.removeProperty("--blade-chat-pin-spacer")
    },
    [contentRef],
  )

  useMessagePin({
    targetKey,
    pinTarget: shouldPinLatestUser,
    isStreaming,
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

function ScrollToBottomButton({ className }: { className?: string }) {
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
      part="scroll-bottom"
      className={cn(
        "blade-chat-scroll-bottom absolute bottom-4 right-4 flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
        className,
      )}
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

/** 行上的 `data-entry-id` 是稳定 id：用户发言就是它自己的 entry_id，据此找目标行。 */
function findEntryRow(root: HTMLElement | null, entryId: string): HTMLElement | null {
  if (!root) return null
  for (const row of root.querySelectorAll<HTMLElement>("[data-entry-id]")) {
    if (row.dataset.entryId === entryId) return row
  }
  return null
}

/**
 * 把 StickToBottom 的 `stopScroll` 交给列表外层：定位前要先停掉自动滚动，
 * 否则它会在滚动过程中把视口拽回底部。只在 StickToBottom 子树里才拿得到这个句柄。
 */
/**
 * 滚动时报告"视口最上面那条用户发言"，供刻度轨标记当前所在轮。
 *
 * 少了它，用户手动往回滚之后刻度还停在刚才定位的那条——明明已经看到别处了，轨道却指着旧位置
 * （内置 Web 由自己的滚动测量给出同一个口径）。
 */
function ViewportTurnBridge({
  rootRef,
  items,
  onActiveChange,
}: {
  rootRef: RefObject<HTMLElement | null>
  items: TurnNavItem[]
  onActiveChange: (entryId: string | null) => void
}) {
  const { scrollRef } = useStickToBottomContext()
  const itemsRef = useRef(items)
  const updateRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    itemsRef.current = items
    // 目录是异步到的：用户可能在它到位之前就滚过了（那次测量拿的是空列表）。到位后要按
    // 当前位置重新量一次，否则刻度会一直停在"最新一条发言"上，直到用户再滚一下。
    updateRef.current?.()
  }, [items])

  useEffect(() => {
    const scroller = scrollRef.current
    const root = rootRef.current
    if (!scroller || !root) return
    let frame = 0
    const update = () => {
      frame = 0
      const viewportTop = scroller.getBoundingClientRect().top
      // 每次更新只扫一遍挂载中的行、按 entry id 建表：长会话里目录和消息行都可能有几千条，
      // 逐条 querySelectorAll 会让滚动变成平方级 DOM 操作。
      const rowsByEntry = new Map<string, HTMLElement>()
      for (const row of root.querySelectorAll<HTMLElement>("[data-entry-id]")) {
        const entryId = row.dataset.entryId
        if (entryId) rowsByEntry.set(entryId, row)
      }
      let active: string | null = null
      let firstVisible: string | null = null
      for (const item of itemsRef.current) {
        const row = rowsByEntry.get(item.id)
        if (!row) continue
        // 已经滚出视口上方的那一条就是"正在看的那一轮"；贴边留一点余量。
        if (row.getBoundingClientRect().top - viewportTop <= VIEWPORT_ACTIVE_OFFSET) {
          active = item.id
        } else if (firstVisible === null) {
          firstVisible = item.id
        }
      }
      // 一条都没越过上沿（滚到最顶上、首行被内边距顶下去）时用第一条可见的，
      // 否则会退回"最新一条发言"，刻度在最顶上突然跳到最后一轮。
      onActiveChange(active ?? firstVisible)
    }
    const onScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(update)
    }
    updateRef.current = update
    update()
    scroller.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      updateRef.current = null
      scroller.removeEventListener("scroll", onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [scrollRef, rootRef, onActiveChange])
  return null
}

/** 判定"这一轮已经滚过视口上沿"的余量（px）。 */
const VIEWPORT_ACTIVE_OFFSET = 8

function StopAutoScrollBridge({ stopRef }: { stopRef: RefObject<(() => void) | null> }) {
  const { stopScroll } = useStickToBottomContext()
  useEffect(() => {
    stopRef.current = stopScroll
    return () => {
      stopRef.current = null
    }
  }, [stopRef, stopScroll])
  return null
}
