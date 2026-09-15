import { CircleAlert, Eye } from "lucide-react"
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { chatErrorForDisplay, type QueuedMessage, type ResultFeedback } from "@blade-hq/agent-client"
import { SessionQueuePanel } from "@blade-hq/agent-react"
import { useChat } from "../../hooks/use-chat"
import { useSessionReplay } from "../../hooks/use-session-replay"
import { useIsSessionHistoryLoading } from "../../hooks/use-session-history"
import type { MessageContent } from "../../schemas/message"
import type { TurnProjection } from "../../schemas/projection"
import { useSessionStore } from "../../stores/session-store"
import { cn } from "@/lib/utils"
import {
  latestPostChatFollowup,
  useChatStore,
} from "../../stores/chat-store"
import { ChatInput, type ChatSendOptions } from "./ChatInput"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { ConnectionBanner } from "./ConnectionBanner"
import { SessionReplayBar } from "./SessionReplayBar"
import { CurrentPlanPanel } from "./CurrentPlanPanel"
import { DeveloperMessageList } from "./DeveloperMessageList"
import { LiteMessageList } from "./LiteMessageList"
import { MessageList as FullMessageList } from "./MessageList"
import type { ChatViewCustomization } from "./customization"
import {
  type RenderMode,
  useRenderModeStore,
} from "../../../stores/render-mode-store"
import { useBladeClient } from "../../provider"

// zustand v5 用 Object.is 比较快照，selector 每次返回新数组会导致无限重渲染。
const EMPTY_TURNS: TurnProjection[] = []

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

export interface ChatViewProps extends ChatViewCustomization {
  sessionId: string
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent | Promise<MessageContent>
  onCommand?: (commandId: string) => void | Promise<void>
  /** 宿主是否接住了「创建后台任务」；见 ChatInput 上的说明。 */
  canCreateBoardTask?: boolean
  canShareSession?: boolean
  onResyncSkills?: () => void
  isResyncingSkills?: boolean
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
  renderMode?: RenderMode
  /**
   * 开发者视图专用的输入框底部统计插槽。宿主（内置 Web 页面）注入，`agent/`
   * 不 import 任何 Web 专属的 stats client 或 query hook（#2581 C2/I5）。
   * 普通与精简视图不会调用它，因此也不会发出统计请求。
   */
  renderComposerStats?: (sessionId: string) => ReactNode
}

export function ChatView({
  sessionId,
  renderAttachments,
  onBeforeSend,
  onCommand,
  canCreateBoardTask,
  canShareSession = false,
  onResyncSkills,
  isResyncingSkills = false,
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
}: ChatViewProps) {
  const client = useBladeClient()
  const globalRenderMode = useRenderModeStore((state) => state.renderMode)
  const renderMode = requestedRenderMode ?? globalRenderMode
  const lite = renderMode === "lite"
  const developer = renderMode === "developer"
  const {
    messages,
    isStreaming,
    isStopping,
    send,
    stop,
    queue,
    queueNotice,
    pendingQueueItemId,
    queueMessage,
    updateQueuedMessage,
    reorderQueuedMessages,
    cancelQueuedMessage,
    deliverQueuedMessage,
    resumeQueue,
  } = useChat(sessionId)
  const [isRevealing, setIsRevealing] = useState(false)
  // 服务端已经说完了（isStreaming 已经是 false），但打字机式显示节流还没把
  // 已到达的内容播完时，输入框也要继续保持"运行中"——不能只看 isStreaming，
  // 否则输入框会先于文字完成而翻回可输入状态，跟屏幕上"还在打字"的观感
  // 不一致。只影响输入框展示，FullMessageList 内部的实时判断不受影响。
  const isStreamingDisplay = isStreaming || isRevealing
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  // 回放期间即使内容在增长也不进入打字机式节流，直接整段显示：这是"流式
  // 与历史必须产生相同结果"这条硬规则的一部分，节流只在真正的实时直播里
  // 生效。判定规则跟 SessionReplayBar 共用同一个 useSessionReplay。
  const { isReplay } = useSessionReplay(session ?? null)
  const errorMessage = useSessionStore((s) => s.errorMessages[sessionId])
  const isLoadingHistory = useIsSessionHistoryLoading(sessionId)
  const nextBefore = useSessionStore((s) => s.historyNextBefore[sessionId] ?? null)
  // 往前翻页时列表顶部要有反馈：`loadOlderHistory` 只是把 olderHistoryRequests
  // 里的 ref 置位，不触发任何渲染——用户看到的是"列表不动了"，像是卡住。
  const historyLoadingOlder = useSessionStore(
    (s) => s.historyLoadingOlder[sessionId] ?? false,
  )
  const historyLoadRevision = useSessionStore(
    (s) => s.historyWindowRevision[sessionId] ?? 0,
  )
  // 外部改写 timeline（rewind / checkout / 修复重载）只推进这个计数：消息导航目录
  // 要据此当场作废，而定位自己换窗口不算改写。
  const historyRewriteRevision = useSessionStore(
    (s) => s.historyRewriteRevision[sessionId] ?? 0,
  )
  // 队列面板自己上报它是否占位。不能用 isQueuePanelVisible 在宿主侧复算：
  // 面板还有本地 editing 状态（编辑到一半、那条等待消息被服务端拿走时仍要
  // 留在原地保住草稿），宿主看不到它，复算会在那个窗口把输入框上角恢复成
  // 圆角、接缝上露出尖角。
  const [queuePanelVisible, setQueuePanelVisible] = useState(false)
  const loadOlder = useCallback(
    (beforeCommit?: () => void) =>
      useSessionStore.getState().loadOlderHistory(sessionId, { beforeCommit }),
    [sessionId],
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
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "executing")
  const turns = useChatStore((s) => s.turns[sessionId] ?? EMPTY_TURNS)
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )
  const sessionStatus = session?.status
  const isViewer = session?.viewer_role === "viewer"
  const isCompacting = useChatStore(
    (s) =>
      s.activeCompactions[sessionId] != null || s.pendingCompactions[sessionId] === true,
  )
  const postChatFollowup = useChatStore((state) =>
    latestPostChatFollowup(state.turns[sessionId] ?? []),
  )
  const [resultFeedback, setResultFeedback] = useState<ResultFeedback[]>([])
  useEffect(() => {
    setResultFeedback([])
    if (isViewer) return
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
        kbIds: options?.kbIds,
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
    // 输入框提交走服务端排队；这个宿主渲染了队列面板，等待消息看得见。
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

  const customization = useMemo(
    () => ({ classNames, components, renderers }),
    [classNames, components, renderers],
  )
  const SkillStatus = components?.SkillStatusBar
  const Composer = components?.Composer ?? ChatInput
  return (
    <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${classNames?.root ?? ""}`}>
      {isViewer && (
        <div className={`flex items-center justify-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] py-2 text-xs text-[hsl(var(--muted-foreground))] ${classNames?.viewerBanner ?? ""}`}>
          <Eye size={14} />
          你正在查看分享的会话（只读）
        </div>
      )}
      {!isViewer && <ConnectionBanner />}
      {/* 放在 ChatView 而不是各个布局里：所有会话界面（AppShell、软件工厂、
          方案草稿、BladeCoaLayout）都经过这里，逐个布局挂会漏。
          只读身份也要显示——"这是一场回放"是会话事实，藏起来会让分享出去的
          回放看着像真实运行；控件由 canControl 禁用。 */}
      <SessionReplayBar sessionId={sessionId} />
      {errorMessage && (
        <div className="flex items-start gap-2 border-b border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] px-4 py-3 text-sm text-[hsl(var(--swf-danger))]">
          <CircleAlert size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
            {chatErrorForDisplay(errorMessage, developer)}
          </span>
        </div>
      )}
      {developer ? (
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
          sessionStatus={sessionStatus}
          postChatFollowup={postChatFollowup}
          resultFeedbackByEntry={resultFeedbackByEntry}
          onResultFeedbackSaved={handleResultFeedbackSaved}
          onAnswer={isViewer ? undefined : (msg, toolCallId, answerData) =>
            send(msg, mode, { tool_call_id: toolCallId, ...answerData })}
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
          sessionStatus={sessionStatus}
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
          sessionStatus={sessionStatus}
          onConfirmPlan={isViewer ? undefined : onConfirmPlan}
          customization={customization}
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
          {/* 队列面板贴在输入框上方：等待消息只在这里呈现，不再混进聊天记录。
              面板自带 border-top 与居中容器（与 SDK 侧的用法一致）。 */}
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
            // 之间，两者并不相接。判据和下面输入框的 mergesWithPanelAbove 同源。
            mergesWithInputBelow={!composerBanner}
            // 宽度必须跟下面输入框是同一个来源：输入框内层是
            // `mx-auto ${maxWidthClassName} ${innerClassName}`，其中
            // maxWidthClassName 默认 max-w-3xl、软件工厂通过 chatInputInner
            // 覆盖成 max-w-[748px]!。这里把同一个组合传下去，队列就不再自己
            // 猜宽度——写死一个值的话，只有一种布局是对的。
            contentWidthClassName={cn("max-w-3xl", classNames?.chatInputInner)}
            // 面板的左右内边距必须跟输入框根节点一致（默认 px-5）。软件工厂把
            // 输入框改成了 px-10! / px-2!，由它在这里重设变量来对齐。
            rootClassName={classNames?.queuePanelRoot}
            onVisibleChange={setQueuePanelVisible}
          />
          <Composer
            onSend={sendNewUserMessage}
            onStop={stop}
            isStreaming={isStreamingDisplay}
            queueWhileRunning
            isCompacting={isCompacting}
            isStopping={isStopping}
            mode={mode}
            onToggleMode={toggleMode}
            renderAttachments={renderAttachments}
            onBeforeSend={onBeforeSend}
            onCommand={onCommand}
            canCreateBoardTask={canCreateBoardTask}
            canShareSession={canShareSession}
            planPanel={
              sessionId && !lite ? (
                <CurrentPlanPanel
                  sessionId={sessionId}
                  className="border-b border-[hsl(var(--border))] px-4"
                />
              ) : null
            }
            maxWidthClassName={cn("max-w-3xl", classNames?.chatInputInner)}
            // 队列面板此刻占位时，输入框上两角改直角，跟它拼成一条完整轮廓。
            // 用面板自己上报的状态，不在宿主侧复算。
            //
            // 必须真的**相邻**才算：`composerBanner`（走 statusBarAddon）渲染在
            // 面板与圆角框之间，两张卡片并不挨着，这时去掉圆角只会让输入框看起来
            // 缺了个角，却没有东西跟它对上。
            mergesWithPanelAbove={queuePanelVisible && !composerBanner}
            className={classNames?.chatInputRoot}
            innerClassName={classNames?.chatInputInner}
            SkillStatusBarComponent={SkillStatus}
            skillStatusBarClassName={classNames?.skillStatusBarRoot}
            skillStatusBarInnerClassName={classNames?.skillStatusBarInner}
            onResyncSkills={onResyncSkills}
            isResyncingSkills={isResyncingSkills}
            onOpenSkills={onOpenSkills}
            inputLabel={inputLabel}
            onDoubleEscape={onDoubleEscape}
            composerHint={composerHint}
            statusBarAddon={composerBanner}
            slotBelowActions={developer ? renderComposerStats?.(sessionId) : null}
            initialDraft={initialDraft}
            initialDraftKey={initialDraftKey}
            lite={lite}
          />
        </>
      )}
    </div>
  )
}
