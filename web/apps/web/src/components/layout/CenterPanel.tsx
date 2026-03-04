import { useSessionStore } from "@agent/core"
import { ChatView } from "@agent/core/chat"
import { MessageSquare } from "lucide-react"
import { TaskPanel } from "../task/TaskPanel"

export function CenterPanel() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId)

  if (!activeSessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <MessageSquare size={22} className="text-[hsl(var(--muted-foreground))]" />
        </div>
        <div className="text-center">
          <p className="text-sm font-medium text-[hsl(var(--foreground))]">No active session</p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            Select or create a session to start
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <TaskPanel sessionId={activeSessionId} />
      <ChatView sessionId={activeSessionId} />
    </div>
  )
}
