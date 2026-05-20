import { ChatView } from "@blade-hq/agent-kit/chat"

export function RightPanel({ sessionId }: { sessionId: string }) {
  return (
    <div className="flex h-full flex-col overflow-hidden bg-[hsl(var(--background))]">
      <ChatView sessionId={sessionId} />
    </div>
  )
}
