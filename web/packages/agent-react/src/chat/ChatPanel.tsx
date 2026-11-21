import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { CircleAlert, Eye } from "lucide-react"
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  chatErrorForDisplay,
  isReadOnlySession,
  latestPostChatFollowup,
  type MessageContent,
  type QueuedMessage,
  type ResultFeedback,
} from "@blade-hq/agent-client/internal"
import { useAgentSession } from "../hooks/use-agent-session"
import { BackgroundLogDialog, type RelatedWork, RelatedWorkContext } from "./RelatedWork"
import { SessionQueuePanel } from "../components/SessionQueuePanel"
import { McpAppMessageContext } from "../components/mcp-app-context"
import { useBladeClient } from "../context"
import { cn } from "../lib/utils"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { ConnectionBanner } from "./ConnectionBanner"
import { CurrentPlanPanel } from "./CurrentPlanPanel"
import {
  ChatColumnResizeRails,
  clampChatColumnWidth,
  useChatColumnWidth,
  useObservedContainerWidth,
} from "./chat-column-width"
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
  ReadOnlyChatProvider,
  SessionSourceProvider,
  useSingleSessionSource,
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
  /** 显示完整执行过程时隐藏写入操作。 */
  readOnly?: boolean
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
  /** 是否允许在全宽桌面容器中拖拽对话栏左右导轨调宽（侧栏/浮窗/外部嵌入默认关闭）。 */
  resizableColumns?: boolean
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
  readOnly = false,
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
  resizableColumns = false,
  renderComposerStats,
  classNames,
  components,
  renderers,
}: ChatPanelProps) {
  const client = useBladeClient()
  const environment = useChatEnvironment()
  const globalRenderMode = useChatRenderMode()
  const requested = requestedRenderMode ?? globalRenderMode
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
  const childReadonly = useSessionState(sessionId, (state) => state.subagentReadonly)
  const [relatedWork, setRelatedWork] = useState<RelatedWork | null>(null)
  const stateError = useSessionState(sessionId, (state) => state.errorMessage)
  const preparationError = useSessionState(sessionId, (state) => state.preparationError)
  const nextBefore = useSessionState(sessionId, (state) => state.nextBefore)
  const historyLoadingOlder = useSessionState(sessionId, (state) => state.loadingOlder)
  const historyLoadRevision = useSessionState(sessionId, (state) => state.historyRevision)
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
  const isStreamingDisplay = isStreaming || isRevealing
  const detail = useChatSessionDetail(sessionId)
  const { isReplay } = useSessionReplay(sessionId)
  const isLoadingHistory = useIsSessionHistoryLoading(sessionId)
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
  const onLoadOlder =
    paginationActivation.sessionId === sessionId && paginationActivation.activated
      ? loadOlder
      : undefined
  const [localMode, setLocalMode] = useState<{ sessionId: string; baseline: typeof stateMode; mode: "planning" | "executing" }>()
  const mode = providedMode ?? (localMode?.sessionId === sessionId && localMode.baseline === stateMode
    ? localMode.mode : stateMode) ?? "executing"
  const sessionStatus = stateStatus ?? detail?.status
  const isChild = childReadonly || detail?.subagent_readonly === true
  const isViewer = readOnly || isReadOnlySession({ viewerRole, subagentReadonly: childReadonly }, detail)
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
        void send("计划已确认，开始执行", "executing", undefined, { modeOverride: "executing" }).catch(() => undefined)
      } else if (text) {
        void sendUserMessage(text, "planning")
      }
    },
    [send, sendUserMessage],
  )
  const sendNewUserMessage = useCallback(
    (message: MessageContent, options?: ChatSendOptions) =>
      sendUserMessage(message, mode, undefined, options),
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
  const moveQueuedMessage = useCallback(
    (item: QueuedMessage, delta: -1 | 1) => {
      const ordered = nextQueuedOrder(queue.items, item.id, delta)
      if (!ordered) return
      void reorderQueuedMessages(queue.revision, ordered)
    },
    [queue, reorderQueuedMessages],
  )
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
  const errorMessage = externalError ?? stateError ?? preparationError?.message
  const messagesAreaRef = useRef<HTMLDivElement>(null)
  const columnsResizable = Boolean(resizableColumns) && !developer && !lite
  const { width: chatColumnWidth, setWidth: setChatColumnWidth, resetWidth: resetChatColumnWidth } =
    useChatColumnWidth(columnsResizable)
  const observedContainerWidth = useObservedContainerWidth(messagesAreaRef, columnsResizable)
  const effectiveChatWidth = clampChatColumnWidth(chatColumnWidth, observedContainerWidth)
  const rootStyle = useMemo(
    () =>
      columnsResizable
        ? (({ "--blade-chat-width": `${effectiveChatWidth}px` }) as CSSProperties)
        : undefined,
    [columnsResizable, effectiveChatWidth],
  )
  const composerProps: ComposerProps = {
    sessionId,
    onSend: sendNewUserMessage,
    onStop: stop,
    isStreaming: isStreamingDisplay || (!developer && isCompacting),
    queueWhileRunning: true,
    isCompacting,
    isStopping,
    mode,
    onToggleMode: onToggleMode ?? (() => setLocalMode({
      sessionId, baseline: stateMode, mode: mode === "planning" ? "executing" : "planning",
    })),
    renderAttachments,
    onBeforeSend,
    onCommand,
    canCreateBoardTask,
    canShareSession,
    planPanel: !lite ? (
      <CurrentPlanPanel sessionId={sessionId} className="border-b border-[hsl(var(--border))] px-4" />
    ) : null,
    maxWidthClassName: cn("max-w-[var(--blade-chat-width,780px)]", classNames?.chatInputInner),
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
    slotBelowActions: renderComposerStats ? renderComposerStats(sessionId) : null,
    initialDraft,
    initialDraftKey,
    lite,
  }

  return (
    <ChatEnvironmentProvider value={scopedEnvironment}>
    <CurrentChatSessionProvider sessionId={sessionId || null}>
      <ReadOnlyChatProvider value={isViewer}>
      <RelatedWorkContext.Provider value={setRelatedWork}>
      <ChatCustomizationProvider value={customization}>
      <FollowupInteractionProvider value={onFollowupInteraction}>
        <McpAppMessageContext.Provider value={handleMcpAppMessage}>
          <div
            data-theme={theme}
            part="root"
            style={rootStyle}
            className={cn("blade-chat flex min-h-0 flex-1 flex-col overflow-hidden", classNames?.root)}
          >
            {isViewer && !readOnly && !isChild && (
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
            {!isViewer && <SessionReplayBar sessionId={sessionId} onExit={onExitReplay} />}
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
            <div ref={messagesAreaRef} className="relative flex min-h-0 flex-1 flex-col">
              {columnsResizable ? (
                <ChatColumnResizeRails
                  containerRef={messagesAreaRef}
                  effectiveWidth={effectiveChatWidth}
                  onWidthChange={setChatColumnWidth}
                  onReset={resetChatColumnWidth}
                />
              ) : null}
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
            </div>
            {isViewer && !lite ? (
              <CurrentPlanPanel
                sessionId={sessionId}
                readOnly
                className={cn("mx-auto w-full max-w-[var(--blade-chat-width,780px)] px-5 pb-3", classNames?.chatInputInner)}
              />
            ) : null}
            {!isViewer && (
              <>
                <SessionQueuePanel
                  key={sessionId}
                  snapshot={queue}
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
                  mergesWithInputBelow={!composerBanner}
                  contentWidthClassName={cn("max-w-[var(--blade-chat-width,780px)]", classNames?.chatInputInner)}
                  rootClassName={classNames?.queuePanelRoot}
                  onVisibleChange={setQueuePanelVisible}
                />
                <Composer {...composerProps} />
              </>
            )}
            {(isChild || readOnly) && (
              <div className="border-t border-[hsl(var(--border))] px-4 py-3 text-center text-xs text-[hsl(var(--muted-foreground))]">
                如需补充要求或继续推进，请在主对话中回复
              </div>
            )}
            {footer}
          </div>
          {relatedWork && ("taskId" in relatedWork ? (
            <BackgroundLogDialog {...relatedWork} onClose={() => setRelatedWork(null)} />
          ) : (
            <SessionHistoryDialog key={relatedWork.sessionId} {...relatedWork} onClose={() => setRelatedWork(null)} />
          ))}
        </McpAppMessageContext.Provider>
      </FollowupInteractionProvider>
      </ChatCustomizationProvider>
      </RelatedWorkContext.Provider>
      </ReadOnlyChatProvider>
    </CurrentChatSessionProvider>
    </ChatEnvironmentProvider>
  )
}


function SessionHistoryDialog({
  sessionId,
  title,
  onClose,
}: { sessionId: string; title: string; onClose: () => void }) {
  const { session, error } = useAgentSession(sessionId)
  const source = useSingleSessionSource(session, !session && !error)
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent aria-describedby={undefined} className="flex h-[min(80dvh,52rem)] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <DialogTitle className="truncate border-b border-[hsl(var(--border))] px-4 py-4 pr-14">{title} · 只读查看</DialogTitle>
        <SessionSourceProvider source={source}>
          <ChatPanel sessionId={sessionId} readOnly renderMode="normal"
            errorMessage={error ? "执行记录暂时无法查看" : null} />
        </SessionSourceProvider>
      </DialogContent>
    </Dialog>
  )
}
