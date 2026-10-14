import { CircleAlert, Eye } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react"
import {
  chatErrorForDisplay,
  latestPostChatFollowup,
  type MessageContent,
  type QueuedMessage,
  type ResultFeedback,
} from "@blade-hq/agent-client/internal"
import { SessionQueuePanel } from "../components/SessionQueuePanel"
import { McpAppMessageContext } from "../components/McpAppCard"
import { useBladeClient } from "../context"
import { cn } from "../lib/utils"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { ConnectionBanner } from "./ConnectionBanner"
import { CurrentPlanPanel } from "./CurrentPlanPanel"
import {
  ChatCustomizationProvider,
  type ChatSendOptions,
  type ChatViewCustomization,
  type ComposerProps,
} from "./customization"
import { FollowupInteractionProvider, type FollowupInteractionEvent } from "./followup-interaction"
import { LightComposer } from "./LightComposer"
import { LiteMessageList } from "./LiteMessageList"
import { MessageList as FullMessageList } from "./MessageList"
import {
  ChatEnvironmentProvider,
  type ChatRenderMode,
  useChatEnvironment,
  useChatRenderMode,
  useChatSessionDetail,
  useComposerBridge,
} from "./runtime/environment"
import { useChatActions } from "./runtime/use-chat-actions"
import { useSessionReplay } from "./runtime/use-session-replay"
import {
  CurrentChatSessionProvider,
  useIsSessionHistoryLoading,
  useSessionHandle,
  useSessionState,
} from "./runtime/session-source"
import { SessionReplayBar } from "./SessionReplayBar"

/**
 * 队列条目上移 / 下移后的完整 pending 顺序；越界或条目不在 pending 里返回 null。
 *
 * 服务端要求 `ordered_ids` 是当前 pending 条目的完整集合（顺序任意），所以这里
 * 始终提交全量，而不是只报移动的那一条；`delivering` 条目固定位置、不参与。
 */
export function nextQueuedOrder(
  items: QueuedMessage[],
  itemId: string,
  delta: -1 | 1,
): string[] | null {
  const pending = items.filter((item) => item.status === "pending")
  const index = pending.findIndex((item) => item.id === itemId)
  const target = index + delta
  if (index < 0 || target < 0 || target >= pending.length) return null
  const ordered = [...pending]
  const [moved] = ordered.splice(index, 1)
  ordered.splice(target, 0, moved)
  return ordered.map((item) => item.id)
}

export interface ChatPanelProps extends ChatViewCustomization {
  sessionId: string
  /** 配色主题；宿主已经在祖先元素上写了 data-theme 时不用传。 */
  theme?: "light" | "dark"
  /** 下一条消息的模式与切换（内置 Web 由会话 store 管）；不传时用会话自己的模式、不给切换。 */
  mode?: "planning" | "executing"
  onToggleMode?: () => void
  /** 连接状态条下方的横幅（插件选择、回放冲突提示等）。 */
  banner?: ReactNode
  /** 消息列表上方 / 输入框下方的自定义区域，无消息时的空状态。 */
  header?: ReactNode
  footer?: ReactNode
  emptyState?: ReactNode
  /**
   * 回放条的「退出回放」。SDK 外壳用 `useReplay` 接管了「输入对不上录制内容」的决定，退出要先了结
   * 待定的那次决定，所以由它传入；不传时回放条直接退出回放。
   */
  onExitReplay?: () => void
  /** 额外的出错说明（例如 SDK 外壳的连接失败），显示在出错条里。 */
  errorMessage?: string | null
  placeholder?: string
  onFollowupInteraction?: (event: FollowupInteractionEvent) => void
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent | Promise<MessageContent>
  onCommand?: (commandId: string) => void | Promise<void>
  /** 宿主是否接住了「创建后台任务」；见输入框上的说明。 */
  canCreateBoardTask?: boolean
  canShareSession?: boolean
  /** 打开技能页；由宿主导航。 */
  onOpenSkills?: () => void
  inputLabel?: string
  onDoubleEscape?: (anchorRect: DOMRect | null) => void
  composerHint?: ReactNode
  composerBanner?: ReactNode
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
  initialDraft?: string
  initialDraftKey?: string
  renderMode?: ChatRenderMode
  /**
   * 开发者视图专用的输入框底部统计插槽。宿主（内置 Web 页面）注入；普通与精简视图不会调用它，
   * 因此也不会发出统计请求。
   */
  renderComposerStats?: (sessionId: string) => ReactNode
}

/**
 * 聊天面板：消息流 + 队列 + 输入框。数据只来自 SessionSourceProvider 提供的会话实例与 props；
 * 内置 Web、浏览器插件与 SDK 的 ChatView / `<blade-chat>` 渲染的都是它。
 */
export function ChatPanel({
  sessionId,
  theme,
  mode: providedMode,
  onToggleMode,
  banner,
  header,
  footer,
  emptyState,
  errorMessage: externalError,
  onExitReplay,
  placeholder,
  onFollowupInteraction,
  renderAttachments,
  onBeforeSend,
  onCommand,
  canCreateBoardTask,
  canShareSession = false,
  onOpenSkills,
  inputLabel,
  onDoubleEscape,
  composerHint,
  composerBanner,
  scrollToStartKey,
  scrollToEntryKey,
  initialDraft,
  initialDraftKey,
  renderMode: requestedRenderMode,
  renderComposerStats,
  classNames,
  components,
  renderers,
}: ChatPanelProps) {
  const client = useBladeClient()
  const environment = useChatEnvironment()
  const globalRenderMode = useChatRenderMode()
  const requested = requestedRenderMode ?? globalRenderMode
  // 精简模式要虚拟列表，开发者视图要宿主注入的组件；缺了就按普通模式显示
  const renderMode: ChatRenderMode =
    requested === "lite" && !environment.useVirtualizer
      ? "normal"
      : requested === "developer" && !environment.DeveloperMessageList
        ? "normal"
        : requested
  const lite = renderMode === "lite"
  const developer = renderMode === "developer"
  const scopedEnvironment = useMemo(() => ({ ...environment, renderMode }), [environment, renderMode])
  const DeveloperMessageList = environment.DeveloperMessageList
  const agentSession = useSessionHandle(sessionId)
  const messages = useSessionState(sessionId, (state) => state.messages)
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const queue = useSessionState(sessionId, (state) => state.queue)
  const turns = useSessionState(sessionId, (state) => state.turns)
  const stateMode = useSessionState(sessionId, (state) => state.mode)
  const connection = useSessionState(sessionId, (state) => state.connection)
  const stateStatus = useSessionState(sessionId, (state) => state.status)
  const viewerRole = useSessionState(sessionId, (state) => state.viewerRole)
  const stateError = useSessionState(sessionId, (state) => state.errorMessage)
  const nextBefore = useSessionState(sessionId, (state) => state.nextBefore)
  // 往前翻页时列表顶部要有反馈（加载中状态由会话实例给出）。
  const historyLoadingOlder = useSessionState(sessionId, (state) => state.loadingOlder)
  const historyLoadRevision = useSessionState(sessionId, (state) => state.historyRevision)
  // 外部改写 timeline（rewind / checkout / 修复重载）只推进这个计数：消息导航目录
  // 要据此当场作废，而定位自己换窗口不算改写。
  const historyRewriteRevision = useSessionState(sessionId, (state) => state.timelineRevision)
  const activeCompaction = useSessionState(sessionId, (state) => state.activeCompaction)
  const compactionPending = useSessionState(sessionId, (state) => state.compactionPending)
  const {
    isStopping,
    send,
    stop,
    queueNotice,
    pendingQueueItemId,
    queueMessage,
    updateQueuedMessage,
    reorderQueuedMessages,
    cancelQueuedMessage,
    deliverQueuedMessage,
    resumeQueue,
  } = useChatActions(sessionId)
  const [isRevealing, setIsRevealing] = useState(false)
  // 服务端已经说完了（isStreaming 已经是 false），但打字机式显示节流还没把
  // 已到达的内容播完时，输入框也要继续保持"运行中"——不能只看 isStreaming，
  // 否则输入框会先于文字完成而翻回可输入状态，跟屏幕上"还在打字"的观感
  // 不一致。只影响输入框展示，FullMessageList 内部的实时判断不受影响。
  const isStreamingDisplay = isStreaming || isRevealing
  const detail = useChatSessionDetail(sessionId)
  // 回放期间即使内容在增长也不进入打字机式节流，直接整段显示：这是"流式
  // 与历史必须产生相同结果"这条硬规则的一部分，节流只在真正的实时直播里
  // 生效。判定规则跟回放条共用同一个 useSessionReplay。
  const { isReplay } = useSessionReplay(sessionId)
  const isLoadingHistory = useIsSessionHistoryLoading(sessionId)
  // 队列面板自己上报它是否占位。不能用 isQueuePanelVisible 在宿主侧复算：
  // 面板还有本地 editing 状态（编辑到一半、那条等待消息被服务端拿走时仍要
  // 留在原地保住草稿），宿主看不到它，复算会在那个窗口把输入框上角恢复成
  // 圆角、接缝上露出尖角。
  const [queuePanelVisible, setQueuePanelVisible] = useState(false)
  const loadOlder = useCallback(
    async (beforeCommit?: () => void) => {
      if (!agentSession) return false
      const before = agentSession.getState().nextBefore
      await agentSession.loadOlderHistory({ beforeCommit })
      return agentSession.getState().nextBefore !== before
    },
    [agentSession],
  )
  const [paginationActivation, setPaginationActivation] = useState(() => ({
    sessionId,
    activated: Boolean(nextBefore),
  }))
  useEffect(() => {
    setPaginationActivation((current) => {
      if (current.sessionId !== sessionId) {
        return { sessionId, activated: Boolean(nextBefore) }
      }
      if (!current.activated && nextBefore) {
        return { sessionId, activated: true }
      }
      return current
    })
  }, [nextBefore, sessionId])
  // Mount the sentinel when the first cursor arrives, then keep its loader
  // stable even when subsequent commits advance or exhaust that cursor.
  const onLoadOlder =
    paginationActivation.sessionId === sessionId && paginationActivation.activated
      ? loadOlder
      : undefined
  const mode = providedMode ?? stateMode ?? "executing"
  const sessionStatus = stateStatus ?? detail?.status
  const isViewer = (viewerRole ?? detail?.viewer_role) === "viewer"
  // 手动整理从点击到结束事件之间一直算「正在整理」：确认前由占位 activeCompaction 表示，
  // 确认后到开始事件之间由 compactionPending 表示。
  const isCompacting = activeCompaction != null || compactionPending
  const postChatFollowup = useMemo(() => latestPostChatFollowup(turns), [turns])
  const [resultFeedback, setResultFeedback] = useState<ResultFeedback[]>([])
  useEffect(() => {
    setResultFeedback([])
    if (isViewer || !sessionId) return
    let cancelled = false
    void client.sessions.listResultFeedback(sessionId).then(
      (items) => {
        if (cancelled) return
        setResultFeedback((current) => {
          const merged = new Map(items.map((item) => [item.assistant_entry_id, item]))
          for (const item of current) {
            const fetched = merged.get(item.assistant_entry_id)
            if (!fetched || fetched.updated_at < item.updated_at) {
              merged.set(item.assistant_entry_id, item)
            }
          }
          return [...merged.values()]
        })
      },
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [client, isViewer, sessionId])
  const resultFeedbackByEntry = useMemo(
    () => new Map(resultFeedback.map((item) => [item.assistant_entry_id, item])),
    [resultFeedback],
  )
  const handleResultFeedbackSaved = useCallback((saved: ResultFeedback) => {
    setResultFeedback((current) => [
      ...current.filter((item) => item.assistant_entry_id !== saved.assistant_entry_id),
      saved,
    ])
  }, [])
  const sendUserMessage = useCallback(
    (
      message: MessageContent,
      targetMode: string,
      answerData?: Record<string, unknown>,
      options?: ChatSendOptions,
    ) => {
      return send(message, targetMode, answerData, {
        model: options?.model || undefined,
        thinkingOverride: options?.thinkingOverride,
        reasoningLevel: options?.reasoningLevel,
        refs: options?.refs,
        contextAttachments: options?.contextAttachments,
        topicAssetRefs: options?.topicAssetRefs,
        queueWhenRunning: options?.queueWhenRunning,
      })
    },
    [send],
  )
  const onConfirmPlan = useCallback(
    (action: "execute" | "revise", text?: string) => {
      if (action === "execute") {
        void sendUserMessage("计划已确认，开始执行", "executing")
      } else if (text) {
        void sendUserMessage(text, "planning")
      }
    },
    [sendUserMessage],
  )
  const sendNewUserMessage = useCallback(
    // 输入框提交走服务端排队；这个面板渲染了队列面板，等待消息看得见。
    (message: MessageContent, options?: ChatSendOptions) =>
      sendUserMessage(message, mode, undefined, { ...options, queueWhenRunning: true }),
    [mode, sendUserMessage],
  )
  const answerQuestion = useCallback(
    (msg: string, toolCallId: string, answerData: AskUserAnswerData) => {
      void sendUserMessage(msg, mode, {
        tool_call_id: toolCallId,
        ...answerData,
      })
    },
    [mode, sendUserMessage],
  )
  // 上移/下移最终都提交完整 pending 顺序（服务端按 ordered_ids 整体替换）。
  const moveQueuedMessage = useCallback(
    (item: QueuedMessage, delta: -1 | 1) => {
      const ordered = nextQueuedOrder(queue.items, item.id, delta)
      if (!ordered) return
      void reorderQueuedMessages(queue.revision, ordered)
    },
    [queue, reorderQueuedMessages],
  )
  // MCP 应用发来的消息放进输入框，随下一条消息发送；只读身份与切走的会话不接收
  const composer = useComposerBridge(sessionId)
  const handleMcpAppMessage = useCallback(
    (message: { sessionId: string; label: string; content: string }) => {
      if (message.sessionId !== sessionId || isViewer) throw new Error("当前会话不能接收应用消息")
      composer.addContext({ label: message.label, content: message.content })
    },
    [composer, isViewer, sessionId],
  )

  const customization = useMemo(
    () => ({ classNames, components, renderers }),
    [classNames, components, renderers],
  )
  const SkillStatus = components?.SkillStatusBar
  const Composer = components?.Composer ?? environment.Composer ?? LightComposer
  const errorMessage = externalError ?? stateError
  const composerProps: ComposerProps = {
    sessionId,
    onSend: sendNewUserMessage,
    onStop: stop,
    isStreaming: isStreamingDisplay || (!developer && isCompacting),
    queueWhileRunning: true,
    isCompacting,
    isStopping,
    mode,
    onToggleMode,
    renderAttachments,
    onBeforeSend,
    onCommand,
    canCreateBoardTask,
    canShareSession,
    planPanel: !lite ? (
      <CurrentPlanPanel sessionId={sessionId} className="border-b border-[hsl(var(--border))] px-4" />
    ) : null,
    maxWidthClassName: cn("max-w-3xl", classNames?.chatInputInner),
    // 队列面板此刻占位时，输入框上两角改直角，跟它拼成一条完整轮廓。
    // 用面板自己上报的状态，不在宿主侧复算。
    //
    // 必须真的**相邻**才算：`composerBanner`（走 statusBarAddon）渲染在
    // 面板与圆角框之间，两张卡片并不挨着，这时去掉圆角只会让输入框看起来
    // 缺了个角，却没有东西跟它对上。
    mergesWithPanelAbove: queuePanelVisible && !composerBanner,
    className: classNames?.chatInputRoot,
    innerClassName: classNames?.chatInputInner,
    SkillStatusBarComponent: SkillStatus,
    skillStatusBarClassName: classNames?.skillStatusBarRoot,
    skillStatusBarInnerClassName: classNames?.skillStatusBarInner,
    onOpenSkills,
    inputLabel,
    placeholderText: placeholder,
    onDoubleEscape,
    composerHint,
    statusBarAddon: composerBanner,
    slotBelowActions: developer ? renderComposerStats?.(sessionId) : null,
    initialDraft,
    initialDraftKey,
    lite,
  }

  return (
    <ChatEnvironmentProvider value={scopedEnvironment}>
    <CurrentChatSessionProvider sessionId={sessionId || null}>
      <ChatCustomizationProvider value={customization}>
      <FollowupInteractionProvider value={onFollowupInteraction}>
        <McpAppMessageContext.Provider value={handleMcpAppMessage}>
          <div
            data-theme={theme}
            part="root"
            className={cn("blade-chat flex min-h-0 flex-1 flex-col overflow-hidden", classNames?.root)}
          >
            {isViewer && (
              <div
                className={cn(
                  "flex items-center justify-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] py-2 text-xs text-[hsl(var(--muted-foreground))]",
                  classNames?.viewerBanner,
                )}
              >
                <Eye size={14} />
                你正在查看分享的会话（只读）
              </div>
            )}
            {!isViewer && <ConnectionBanner connection={connection} />}
            {banner}
            {/* 所有会话界面都经过这里，逐个布局挂会漏。只读身份也要显示——"这是一场回放"是会话事实，
                藏起来会让分享出去的回放看着像真实运行；控件由 canControl 禁用。 */}
            <SessionReplayBar sessionId={sessionId} onExit={onExitReplay} />
            {errorMessage && (
              <div
                part="error-bar"
                className="blade-chat-error-bar flex items-start gap-2 border-b border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-4 py-3 text-sm text-[hsl(var(--swf-danger))]"
              >
                <CircleAlert size={16} className="mt-0.5 shrink-0" />
                <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                  {chatErrorForDisplay(errorMessage, developer)}
                </span>
              </div>
            )}
            {header}
            {developer && DeveloperMessageList ? (
              <DeveloperMessageList
                key={sessionId}
                sessionId={sessionId}
                turns={turns}
                isViewer={isViewer}
                isLoadingHistory={isLoadingHistory}
                onLoadOlder={onLoadOlder}
                isLoadingOlder={historyLoadingOlder}
                historyLoadRevision={historyLoadRevision}
                isStreaming={isStreaming}
                sessionStatus={sessionStatus ?? undefined}
                postChatFollowup={postChatFollowup}
                resultFeedbackByEntry={resultFeedbackByEntry}
                onResultFeedbackSaved={handleResultFeedbackSaved}
                onAnswer={isViewer ? undefined : (msg, toolCallId, answerData) =>
                  void send(msg, mode, { tool_call_id: toolCallId, ...answerData })}
                isStopping={isStopping}
                onRevealingChange={setIsRevealing}
                isReplay={isReplay}
              />
            ) : lite ? (
              <LiteMessageList
                key={sessionId}
                sessionId={sessionId}
                messages={messages}
                followup={postChatFollowup}
                isViewer={isViewer}
                isLoadingHistory={isLoadingHistory}
                onLoadOlder={onLoadOlder}
                historyLoadRevision={historyLoadRevision}
                isStreaming={isStreaming}
                sessionStatus={sessionStatus ?? undefined}
                resultFeedbackByEntry={resultFeedbackByEntry}
                onResultFeedbackSaved={handleResultFeedbackSaved}
                onAnswer={isViewer ? undefined : answerQuestion}
              />
            ) : (
              <FullMessageList
                key={sessionId}
                sessionId={sessionId}
                messages={messages}
                onAnswer={isViewer ? undefined : answerQuestion}
                sessionStatus={sessionStatus ?? undefined}
                onConfirmPlan={isViewer ? undefined : onConfirmPlan}
                customization={customization}
                emptyState={emptyState}
                scrollToStartKey={scrollToStartKey}
                scrollToEntryKey={scrollToEntryKey}
                postChatFollowup={postChatFollowup}
                resultFeedbackByEntry={resultFeedbackByEntry}
                onResultFeedbackSaved={handleResultFeedbackSaved}
                isViewer={isViewer}
                isLoadingHistory={isLoadingHistory}
                onLoadOlder={onLoadOlder}
                historyLoadRevision={historyLoadRevision}
                historyRewriteRevision={historyRewriteRevision}
                isStopping={isStopping}
                onRevealingChange={setIsRevealing}
                isReplay={isReplay}
              />
            )}
            {isViewer && !lite ? (
              <CurrentPlanPanel
                sessionId={sessionId}
                className={cn("mx-auto w-full max-w-3xl px-5 pb-3", classNames?.chatInputInner)}
              />
            ) : null}
            {!isViewer && (
              <>
                {/* 队列面板贴在输入框上方：等待消息只在这里呈现，不再混进聊天记录。 */}
                <SessionQueuePanel
                  key={sessionId}
                  snapshot={queue}
                  // 只有正在运行的任务能接收「立刻发送」；服务端在没有可接收任务时返回冲突。
                  canDeliver={isStreaming}
                  pendingItemId={pendingQueueItemId}
                  notice={queueNotice}
                  onResume={() => void resumeQueue()}
                  onCancel={(item) => void cancelQueuedMessage(item.id, item.version)}
                  onEdit={(item, content) => updateQueuedMessage(item.id, item.version, content)}
                  onRequeue={queueMessage}
                  onMove={moveQueuedMessage}
                  onReorder={(orderedIds) => void reorderQueuedMessages(queue.revision, orderedIds)}
                  onDeliver={(item) => void deliverQueuedMessage(item.id, item.version)}
                  // 中间夹着 banner 时面板下两角不该切平：那段横线渲染在面板与圆角框
                  // 之间，两者并不相接。判据和输入框的 mergesWithPanelAbove 同源。
                  mergesWithInputBelow={!composerBanner}
                  // 宽度必须跟下面输入框是同一个来源：输入框内层是
                  // `mx-auto ${maxWidthClassName} ${innerClassName}`，其中
                  // maxWidthClassName 默认 max-w-3xl、软件工厂通过 chatInputInner
                  // 覆盖成 max-w-[748px]!。
                  contentWidthClassName={cn("max-w-3xl", classNames?.chatInputInner)}
                  // 面板的左右内边距必须跟输入框根节点一致（默认 px-5）。
                  rootClassName={classNames?.queuePanelRoot}
                  onVisibleChange={setQueuePanelVisible}
                />
                <Composer {...composerProps} />
              </>
            )}
            {footer}
          </div>
        </McpAppMessageContext.Provider>
      </FollowupInteractionProvider>
      </ChatCustomizationProvider>
    </CurrentChatSessionProvider>
    </ChatEnvironmentProvider>
  )
}
