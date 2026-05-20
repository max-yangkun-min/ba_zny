import { useChat, useSession } from "@blade-hq/agent-kit/react"
import { useState } from "react"

export function ChatColumn() {
  const { activeSessionId } = useSession()

  if (!activeSessionId) {
    return (
      <main className="flex items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        Create or select a session
      </main>
    )
  }

  return <ChatColumnActive sessionId={activeSessionId} />
}

function ChatColumnActive({ sessionId }: { sessionId: string }) {
  const { messages, isStreaming, send, stop } = useChat(sessionId)
  const [draft, setDraft] = useState("")

  const handleSubmit = () => {
    const text = draft.trim()
    if (!text) return
    send(text)
    setDraft("")
  }

  return (
    <main className="flex min-h-0 flex-col border-r border-[hsl(var(--border))]">
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {messages.length === 0 ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))]">Send a message to start.</p>
        ) : null}
        {messages.map((message, index) => (
          <article
            key={message.entry_id ?? `${message.role}-${index}`}
            className={`mb-3 rounded border p-3 text-sm ${
              message.role === "user"
                ? "ml-auto max-w-[80%] bg-[hsl(var(--secondary))]"
                : "mr-auto max-w-[88%] bg-[hsl(var(--card))]"
            }`}
          >
            <div className="mb-1 text-[10px] font-medium uppercase text-[hsl(var(--muted-foreground))]">
              {message.role}
            </div>
            <pre className="whitespace-pre-wrap font-sans">{messageText(message.content)}</pre>
          </article>
        ))}
      </div>
      <div className="border-t p-3">
        <textarea
          className="min-h-24 w-full resize-none rounded border bg-transparent p-2 text-sm outline-none focus:ring-2 focus:ring-[hsl(var(--ring))]"
          value={draft}
          placeholder="Message Blade Agent..."
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              handleSubmit()
            }
          }}
        />
        <div className="mt-2 flex justify-end gap-2">
          <button
            type="button"
            className="rounded border px-3 py-1 text-sm disabled:opacity-50"
            disabled={!isStreaming}
            onClick={stop}
          >
            Stop
          </button>
          <button
            type="button"
            className="rounded bg-[hsl(var(--primary))] px-3 py-1 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
            disabled={!draft.trim() || isStreaming}
            onClick={handleSubmit}
          >
            Send
          </button>
        </div>
      </div>
    </main>
  )
}

function messageText(content: unknown): string {
  if (typeof content === "string") {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object" && "type" in part && part.type === "text") {
          return "text" in part && typeof part.text === "string" ? part.text : ""
        }
        return JSON.stringify(part)
      })
      .filter(Boolean)
      .join("\n")
  }
  return JSON.stringify(content, null, 2)
}
