import { ChatInput, getSocket, useChatStore, useSessionStore, type MessageContent } from "@agent/core"
import { useCallback } from "react"

export function SkillTestPanel() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const mode = useSessionStore((state) => state.modes[activeSessionId ?? ""] ?? "executing")
  const isStreaming = useChatStore((state) => state.isStreaming[activeSessionId ?? ""] ?? false)
  const toggleMode = useSessionStore((state) => state.togglePlanningMode)

  const handleSend = useCallback(
    (message: MessageContent) => {
      if (!activeSessionId) return
      getSocket().send(activeSessionId, message, mode)
    },
    [activeSessionId, mode],
  )

  const handleStop = useCallback(() => {
    if (!activeSessionId) return
    getSocket().stop(activeSessionId)
  }, [activeSessionId])

  const handleToggleMode = useCallback(() => {
    if (!activeSessionId) return
    toggleMode(activeSessionId)
  }, [activeSessionId, toggleMode])

  if (!activeSessionId) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-[hsl(var(--muted-foreground))]">
        <p>选择一个会话以测试 SKILL</p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col justify-end bg-[hsl(var(--background))] p-4">
      <div className="mb-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
        <div className="mb-2 text-xs font-medium text-[hsl(var(--muted-foreground))] uppercase tracking-[0.12em]">
          测试 SKILL
        </div>
        <ChatInput
          onSend={handleSend}
          onStop={handleStop}
          isStreaming={isStreaming}
          mode={mode}
          onToggleMode={handleToggleMode}
        />
      </div>
    </div>
  )
}
