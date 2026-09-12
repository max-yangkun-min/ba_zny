import { ArrowUp, Loader2, Square } from "lucide-react"
import { useRef, useState, type KeyboardEvent } from "react"
import { cn } from "../lib/utils"

interface Props {
  /** 受控输入内容（由 ChatView 持有，便于 attach/insertText 注入）。 */
  value: string
  onValueChange: (value: string) => void
  onSend: (text: string) => boolean | Promise<boolean>
  onStop: () => void
  isStreaming: boolean
  isStopping?: boolean
  /**
   * 宿主是否渲染了队列面板。没有面板时不给"运行中提交"入口：消息进了队列却看不见，
   * 比明确提示用户等一等更糟。ChatSurface 按 queuePanel 是否存在传入。
   */
  queueWhileRunning?: boolean
  placeholder?: string
  className?: string
  queueKey?: string
  hasAttachments?: boolean
}

interface ChatInputKeyboardEvent {
  key: string
  shiftKey: boolean
  isComposing: boolean
  keyCode?: number
}

// Keep these predicates in sync with apps/web/src/agent/components/chat/input-keyboard.ts.
// They intentionally stay local to this package so the SDK remains independently buildable.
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
  isStopping = false,
  queueWhileRunning = false,
  placeholder = "输入消息…",
  className,
  queueKey,
  hasAttachments = false,
}: Props) {
  const trimmed = value.trim()
  const latestValue = useRef(value)
  latestValue.current = value
  const sending = useRef(false)
  const [isSending, setIsSending] = useState(false)
  void queueKey
  // 运行中提交交给服务端排队：只有宿主有队列面板、且带附件时不能排队（队列条目只存正文）。
  const canSend =
    !isSending &&
    (trimmed.length > 0 || hasAttachments) &&
    (!isStreaming || (queueWhileRunning && !hasAttachments && !isStopping))

  const handleSend = async () => {
    if (!canSend || sending.current) return
    sending.current = true
    setIsSending(true)
    const submitted = value
    try {
      const accepted = await onSend(trimmed)
      if (accepted === false) return
      if (latestValue.current === submitted) onValueChange("")
    } finally {
      sending.current = false
      setIsSending(false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 输入法组合中回车用于选字，不能触发发送。
    if (shouldSubmitChatInput({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.nativeEvent.keyCode,
    }, false)) {
      event.preventDefault()
      void handleSend()
    }
  }

  return (
    <div className={cn("blade-chat-input border-t border-[hsl(var(--border))] py-3", className)}>
      <div className="blade-chat-input-inner mx-auto flex max-w-[748px] items-end gap-2 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
        <textarea
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onInput={(event) => {
            // 内容驱动的高度自适应：先复位再按 scrollHeight 撑开，上限约 8 行
            const el = event.currentTarget
            el.style.height = "auto"
            el.style.height = `${Math.min(el.scrollHeight, 192)}px`
          }}
          rows={1}
          placeholder={placeholder}
          aria-label="聊天输入"
          className="blade-chat-textarea max-h-48 min-h-[28px] flex-1 resize-none bg-transparent py-1 text-sm leading-6 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground)/0.6)]"
        />
        {isStreaming ? (
          <>
            {queueWhileRunning ? (
              <button type="button" onClick={handleSend} disabled={!canSend} aria-label="加入排队" title="加入排队" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] disabled:opacity-40"><ArrowUp size={15} /></button>
            ) : null}
            <button type="button" onClick={onStop} disabled={isStopping} aria-label={isStopping ? "正在停止" : "停止回复"} title={isStopping ? "正在停止" : "停止回复"} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[hsl(var(--foreground))] transition-opacity hover:opacity-90 disabled:opacity-60">{isStopping ? <Loader2 size={14} className="animate-spin" /> : <Square size={12} fill="currentColor" />}</button>
          </>
        ) : (
          <button
            type="button"
            onClick={handleSend}
            disabled={!canSend}
            aria-label="发送消息"
            title="发送消息"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ArrowUp size={15} />
          </button>
        )}
      </div>
    </div>
  )
}
