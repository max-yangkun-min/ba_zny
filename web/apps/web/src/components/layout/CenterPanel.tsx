import { useSessionStore } from "@agent/core"
import { ChatView } from "@agent/core/chat"
import { TaskPanel } from "../task/TaskPanel"

export function CenterPanel() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId)

  if (!activeSessionId) {
    return (
      <div className="flex h-full items-center justify-center text-[hsl(var(--muted-foreground))]">
        <p>Select or create a session to start</p>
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
