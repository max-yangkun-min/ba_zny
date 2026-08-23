import { ArrowUp, Loader2, Square } from "lucide-react"
import type { KeyboardEvent } from "react"
import { cn } from "../lib/utils"

interface Props {
  /** 受控输入内容（由 ChatView 持有，便于 attach/insertText 注入）。 */
  value: string
  onValueChange: (value: string) => void
  onSend: (text: string) => boolean | Promise<boolean>
  onStop: () => void
  isStreaming: boolean
  isStopping?: boolean
  placeholder?: string
  className?: string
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
  placeholder = "输入消息…",
  className,
}: Props) {
  const trimmed = value.trim()
  const canSend = trimmed.length > 0 && !isStreaming

  const handleSend = async () => {
    if (!canSend) return
    const accepted = await onSend(trimmed)
    if (!accepted) return
    onValueChange("")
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
          <button
            type="button"
            onClick={onStop}
            disabled={isStopping}
            aria-label={isStopping ? "正在停止" : "停止回复"}
            title={isStopping ? "正在停止" : "停止回复"}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[hsl(var(--foreground))] transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            {isStopping ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Square size={12} fill="currentColor" />
            )}
          </button>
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
