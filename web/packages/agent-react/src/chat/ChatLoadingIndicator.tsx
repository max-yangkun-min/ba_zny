import { Loader2 } from "lucide-react"

// Preparation uses the same local indicator in Web, extensions and embedded chat.
export function isPreparingReply(messages: readonly { role: string; kind?: string }[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.kind === "context") continue
    if (message.role === "assistant") return false
    if (message.role === "user") return true
  }
  return true
}

export function ChatLoadingIndicator({ preparing = false }: { preparing?: boolean }) {
  return (
    <output className="flex h-[38px] items-center gap-2 px-1 text-xs text-[hsl(var(--muted-foreground))]" aria-live="polite">
      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
      <span>{preparing ? "正在准备可用工具…" : "正在生成中…"}</span>
    </output>
  )
}
