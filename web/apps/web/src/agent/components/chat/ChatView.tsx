import { CircleAlert } from "lucide-react"
import { Eye } from "lucide-react"
import { useCallback, useMemo, type ReactNode } from "react"
import { useChat } from "../../hooks/use-chat"
import type { MessageContent } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import {
  latestPostChatFollowup,
  useChatStore,
} from "../../stores/chat-store"
import { useUiBridgeStore } from "../../stores/ui-bridge-store"
import { ChatInput } from "./ChatInput"
import { ConnectionBanner } from "./ConnectionBanner"
import { CurrentPlanPanel } from "./CurrentPlanPanel"
import { MessageList } from "./MessageList"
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
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "executing")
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
      />
      {postChatFollowup && (
        <div className="border-t border-[hsl(var(--border)/0.6)] px-4 py-3">
          <div className="mx-auto flex max-w-[748px] flex-col gap-2">
            {postChatFollowup.recaption && (
              <p className="text-sm leading-6 text-[hsl(var(--foreground))]">
                {postChatFollowup.recaption}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {postChatFollowup.suggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  disabled={isViewer}
                  onClick={() =>
                    useUiBridgeStore
                      .getState()
                      .addDraftAppend(sessionId, suggestion, true)
                  }
                  className="rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-left text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--muted))] disabled:cursor-default disabled:opacity-70"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      <CurrentPlanPanel
        sessionId={sessionId}
        className={isViewer ? "pb-3" : undefined}
        innerClassName={classNames?.chatInputInner}
      />
      {!isViewer && (
        <Composer
          onSend={(msg, options) =>
            send(msg, mode, undefined, {
              model: options?.model || undefined,
              thinkingOverride: options?.thinkingOverride,
              reasoningLevel: options?.reasoningLevel,
            })
          }
          onAppend={append}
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
  )
}
