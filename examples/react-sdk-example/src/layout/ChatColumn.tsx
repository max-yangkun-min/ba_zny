import { useChat, useSession, useSessionStore } from "@bladeai/agent-kit"
import { extractLatestPlanMessages, PlanVisualization } from "@bladeai/agent-kit/plan"
import { ChatView } from "@bladeai/agent-kit/chat"
import { useMemo } from "react"

export function ChatColumn() {
  const { activeSessionId } = useSession()

  if (!activeSessionId) {
    return (
      <main className="flex items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        选择或新建会话
      </main>
    )
  }

  return <ChatColumnActive sessionId={activeSessionId} />
}

function ChatColumnActive({ sessionId }: { sessionId: string }) {
  const { messages } = useChat(sessionId)
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "executing")

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])

  return (
    <main className="flex min-h-0 flex-col border-r border-[hsl(var(--border))]">
      {mode === "planning" && planMessages.length > 0 ? (
        <div className="max-h-48 shrink-0 overflow-auto border-b p-2">
          <PlanVisualization messages={planMessages} />
        </div>
      ) : null}
      <div className="min-h-0 flex-1">
        <ChatView sessionId={sessionId} />
      </div>
    </main>
  )
}
