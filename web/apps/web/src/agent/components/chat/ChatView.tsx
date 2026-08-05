import { CircleAlert, Eye } from "lucide-react"
import { useCallback, useMemo, useState, type ReactNode } from "react"
import { useChat } from "../../hooks/use-chat"
import { useIsSessionHistoryLoading } from "../../hooks/use-session-history"
import type { MessageContent } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { cn } from "../../lib/utils"
import {
  latestPostChatFollowup,
  useChatStore,
} from "../../stores/chat-store"
import { ChatInput, type ChatSendOptions } from "./ChatInput"
import { ConnectionBanner } from "./ConnectionBanner"
import { CurrentPlanPanel } from "./CurrentPlanPanel"
import { MessageList } from "./MessageList"
import { ChatThemeProvider, type ChatTheme } from "./chat-theme"
import type { ChatViewCustomization } from "./customization"

export interface ChatViewProps extends ChatViewCustomization {
  sessionId: string
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent | Promise<MessageContent>
  onCommand?: (commandId: string) => void | Promise<void>
  canShareSession?: boolean
  onResyncSkills?: () => void
  isResyncingSkills?: boolean
  inputLabel?: string
  onDoubleEscape?: (anchorRect: DOMRect | null) => void
  composerHint?: ReactNode
  composerBanner?: ReactNode
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
  initialDraft?: string
  initialDraftKey?: string
  /** 配色主题；软件工厂传 factory 走中性灰，默认是智能助手的彩色语义。 */
  theme?: ChatTheme
}

export function ChatView({
  sessionId,
  renderAttachments,
  onBeforeSend,
  onCommand,
  canShareSession = false,
  onResyncSkills,
  isResyncingSkills = false,
  inputLabel,
  onDoubleEscape,
  composerHint,
  composerBanner,
  scrollToStartKey,
  scrollToEntryKey,
  initialDraft,
  initialDraftKey,
  theme = "assistant",
  classNames,
  components,
  renderers,
}: ChatViewProps) {
  const {
    messages,
    isStreaming,
    isStopping,
    send,
    append,
    stop,
  } = useChat(sessionId)
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  const errorMessage = useSessionStore((s) => s.errorMessages[sessionId])
  const isLoadingHistory = useIsSessionHistoryLoading(sessionId)
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "executing")
  const [newUserMessageKey, setNewUserMessageKey] = useState(0)
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )
  const sessionStatus = session?.status
  const isViewer = session?.viewer_role === "viewer"
  const turns = useChatStore((s) => s.turns[sessionId])
  const isCompacting = useChatStore(
    (s) =>
      s.activeCompactions[sessionId] != null || s.pendingCompactions[sessionId] === true,
  )
  const postChatFollowup = useMemo(
    () => latestPostChatFollowup(turns ?? []),
    [turns],
  )
  const onConfirmPlan = useCallback(
    (action: "execute" | "revise", text?: string) => {
      if (action === "execute") {
        send("计划已确认，开始执行", "executing")
      } else if (text) {
        send(text, "planning")
      }
    },
    [send],
  )
  const sendNewUserMessage = useCallback(
    async (
      message: MessageContent,
      options?: ChatSendOptions,
    ) => {
      const accepted = await send(message, mode, undefined, {
        model: options?.model || undefined,
        thinkingOverride: options?.thinkingOverride,
        reasoningLevel: options?.reasoningLevel,
      })
      if (accepted) setNewUserMessageKey((key) => key + 1)
      return accepted
    },
    [mode, send],
  )
  const appendNewUserMessage = useCallback(
    (message: string) => {
      setNewUserMessageKey((key) => key + 1)
      append(message)
    },
    [append],
  )

  const customization = useMemo(
    () => ({ classNames, components, renderers }),
    [classNames, components, renderers],
  )
  const SkillStatus = components?.SkillStatusBar
  const Composer = components?.Composer ?? ChatInput

  return (
    <ChatThemeProvider theme={theme}>
    <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${classNames?.root ?? ""}`}>
      {isViewer && (
        <div className={`flex items-center justify-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] py-2 text-xs text-[hsl(var(--muted-foreground))] ${classNames?.viewerBanner ?? ""}`}>
          <Eye size={14} />
          你正在查看分享的会话（只读）
        </div>
      )}
      {!isViewer && <ConnectionBanner />}
      {errorMessage && (
        <div className="flex items-start gap-2 border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-800/30 dark:bg-red-950/30 dark:text-red-300">
          <CircleAlert size={16} className="mt-0.5 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}
      <MessageList
        key={sessionId}
        sessionId={sessionId}
        messages={messages}
        onAnswer={
          isViewer
            ? undefined
            : (msg, toolCallId, answerData) =>
                send(msg, mode, {
                  tool_call_id: toolCallId,
                  ...answerData,
                })
        }
        sessionStatus={sessionStatus}
        onConfirmPlan={isViewer ? undefined : onConfirmPlan}
        customization={customization}
        scrollToStartKey={scrollToStartKey}
        scrollToEntryKey={scrollToEntryKey}
        newUserMessageKey={newUserMessageKey}
        postChatFollowup={postChatFollowup}
        isViewer={isViewer}
        isLoadingHistory={isLoadingHistory}
      />
      {isViewer ? (
        <CurrentPlanPanel
          sessionId={sessionId}
          className={cn("mx-auto w-full max-w-3xl px-5 pb-3", classNames?.chatInputInner)}
        />
      ) : null}
      {!isViewer && (
        <Composer
          onSend={sendNewUserMessage}
          onAppend={appendNewUserMessage}
          onStop={stop}
          isStreaming={isStreaming}
          isCompacting={isCompacting}
          isStopping={isStopping}
          mode={mode}
          onToggleMode={toggleMode}
          renderAttachments={renderAttachments}
          onBeforeSend={onBeforeSend}
          onCommand={onCommand}
          canShareSession={canShareSession}
          planPanel={
            sessionId ? (
              <CurrentPlanPanel
                sessionId={sessionId}
                className="border-b border-[hsl(var(--border))] px-4"
              />
            ) : null
          }
          className={classNames?.chatInputRoot}
          innerClassName={classNames?.chatInputInner}
          SkillStatusBarComponent={SkillStatus}
          skillStatusBarClassName={classNames?.skillStatusBarRoot}
          skillStatusBarInnerClassName={classNames?.skillStatusBarInner}
          onResyncSkills={onResyncSkills}
          isResyncingSkills={isResyncingSkills}
          inputLabel={inputLabel}
          onDoubleEscape={onDoubleEscape}
          composerHint={composerHint}
          statusBarAddon={composerBanner}
          initialDraft={initialDraft}
          initialDraftKey={initialDraftKey}
        />
      )}
    </div>
    </ChatThemeProvider>
  )
}
