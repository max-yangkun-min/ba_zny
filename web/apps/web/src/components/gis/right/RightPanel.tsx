import { ChatView } from "@/agent/chat-host/ChatView"

export function RightPanel({ sessionId }: { sessionId: string }) {
  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <ChatView sessionId={sessionId} />
    </div>
  )
}
