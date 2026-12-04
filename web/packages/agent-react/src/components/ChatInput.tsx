import { ArrowUp, Loader2, Square } from "lucide-react"
import { useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from "react"
import { isQueueShortcut, queueShortcutLabel } from "../lib/message-shortcuts"
import { cn } from "../lib/utils"

interface Props {
  value: string
  onValueChange: (value: string) => void
  onSend: (text: string, queueWhenRunning?: boolean) => boolean | Promise<boolean>
  onStop: () => void
  isStreaming: boolean
  isWaitingForInput?: boolean
  isStopping?: boolean
  queueWhileRunning?: boolean
  mergesWithPanelAbove?: boolean
  placeholder?: string
  className?: string
  innerClassName?: string
  textareaClassName?: string
  textareaRef?: Ref<HTMLTextAreaElement>
  toolbarClassName?: string
  queueKey?: string
  hasAttachments?: boolean
  attachmentsBlocked?: boolean
  attachmentPicker?: ReactNode
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
}

interface ChatInputKeyboardEvent {
  key: string
  shiftKey: boolean
  isComposing: boolean
  keyCode?: number
}

function isImeCompositionKey(event: ChatInputKeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}

function shouldSubmitChatInput(
  event: ChatInputKeyboardEvent,
  menuOpen: boolean,
): boolean {
  return event.key === "Enter" && !event.shiftKey && !menuOpen && !isImeCompositionKey(event)
}

/**
 * 轻量聊天输入框：textarea（Enter 发送 / Shift+Enter 换行）+ 发送/停止按钮。
 * 不含第一方版本的富文本编辑、@ 补全、技能菜单、语音输入与模型选择。
 * 内容受控，session.attach() / insertText() 通过 ChatView 注入到这里。
 */
export function ChatInput({
  value,
  onValueChange,
  onSend,
  onStop,
  isStreaming,
  isWaitingForInput = false,
  isStopping = false,
  queueWhileRunning = false,
  mergesWithPanelAbove = false,
  placeholder = "输入消息…",
  className,
  innerClassName,
  textareaClassName,
  textareaRef,
  toolbarClassName,
  queueKey,
  hasAttachments = false,
  attachmentsBlocked = false,
  attachmentPicker,
  onKeyDown,
}: Props) {
  const trimmed = value.trim()
  const latestValue = useRef(value)
  latestValue.current = value
  const sending = useRef(false)
  const [isSending, setIsSending] = useState(false)
  void queueKey
  const canSend =
    !isSending && !attachmentsBlocked &&
    (trimmed.length > 0 || hasAttachments) &&
    (!isStreaming || (queueWhileRunning && !hasAttachments && !isStopping))

  const handleSend = async (queueWhenRunning = false) => {
    if (!canSend || sending.current) return
    sending.current = true
    setIsSending(true)
    const submitted = value
    try {
      const accepted = await onSend(trimmed, queueWhenRunning)
      if (accepted === false) return
      if (latestValue.current === submitted) onValueChange("")
    } finally {
      sending.current = false
      setIsSending(false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    onKeyDown?.(event)
    if (event.defaultPrevented) return
    if (shouldSubmitChatInput({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.nativeEvent.keyCode,
    }, false)) {
      event.preventDefault()
      void handleSend(isQueueShortcut(event))
    }
  }

  return (
    <div
      style={
        mergesWithPanelAbove
          ? ({ "--blade-chat-input-top-border": "0" } as CSSProperties)
          : undefined
      }
      part="input"
      className={cn(
        "blade-chat-input py-3",
        // 上留白没有这个问题：它是 Tailwind 的 `py-3`，与 `pt-0` 同在 utilities 层，
        // 按源码顺序后者胜。
        mergesWithPanelAbove && "pt-0",
        className,
      )}
    >
      <div
        part="input-inner"
        className={cn(
          "blade-chat-input-inner mx-auto flex max-w-[var(--blade-chat-width,780px)] items-end gap-2 border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2",
          mergesWithPanelAbove ? "rounded-b-[28px]" : "rounded-[28px]",
          innerClassName,
        )}
      >
        {attachmentPicker}
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onInput={(event) => {
            const el = event.currentTarget
            el.style.height = "auto"
            el.style.height = `${Math.min(el.scrollHeight, 192)}px`
          }}
          rows={1}
          placeholder={placeholder}
          aria-label="聊天输入"
          part="textarea"
          className={cn(
            "blade-chat-textarea max-h-48 min-h-[28px] flex-1 resize-none bg-transparent py-1 text-sm leading-6 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground)/0.6)]",
            textareaClassName,
          )}
        />
        <div part="input-toolbar" className={cn("blade-chat-input-toolbar flex shrink-0 items-center gap-2", toolbarClassName)}>
          {isStreaming ? (
            <>
              {queueWhileRunning ? (
                <button type="button" onClick={() => void handleSend()} disabled={!canSend} aria-label="发送引导消息" title="发送引导消息" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] disabled:opacity-40"><ArrowUp size={15} /></button>
              ) : null}
              <button type="button" onClick={onStop} disabled={isStopping} aria-label={isStopping ? "正在停止" : "停止回复"} title={isStopping ? "正在停止" : "停止回复"} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[hsl(var(--foreground))] transition-opacity hover:opacity-90 disabled:opacity-60">{isStopping ? <Loader2 size={14} className="animate-spin" /> : <Square size={12} fill="currentColor" />}</button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={!canSend}
              aria-label="发送引导消息"
              title="发送引导消息"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ArrowUp size={15} />
            </button>
          )}
        </div>
      </div>
      {(isStreaming || isWaitingForInput) && queueWhileRunning && !isStopping && trimmed && canSend && !hasAttachments && <div className="mx-auto mt-1 max-w-[var(--blade-chat-width,780px)] text-right text-[11px] text-[hsl(var(--muted-foreground))]">{queueShortcutLabel()} · 排队消息</div>}
    </div>
  )
}
