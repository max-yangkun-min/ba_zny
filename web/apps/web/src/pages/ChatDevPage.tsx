/**
 * Standalone development page for Chat UI components.
 * Access at /chat-dev
 *
 * Plays mock event sequences into stores to render MessageList
 * without a real backend connection.
 */
import type { ChatMessage } from "@agent/core"
import { useChatStore } from "@agent/core"
import { MessageList } from "@agent/core/chat"
import { useCallback, useRef, useState } from "react"
import { MOCK_SESSION_ID, mockScenarios } from "../fixtures/chat-mock"
import { playEvents } from "../fixtures/mock-event-player"

const EMPTY_MESSAGES: ChatMessage[] = []

export function ChatDevPage() {
  const [activeScenario, setActiveScenario] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const messages = useChatStore((s) => s.messages[MOCK_SESSION_ID] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[MOCK_SESSION_ID] ?? false)
  const streamingText = useChatStore((s) => s.streamingText[MOCK_SESSION_ID] ?? "")
  const streamingReasoning = useChatStore((s) => s.streamingReasoning[MOCK_SESSION_ID] ?? "")
  const streamingLoopName = useChatStore((s) => s.streamingLoopName[MOCK_SESSION_ID] ?? "root")

  const play = useCallback(async (scenarioKey: string) => {
    // Abort any previous playback
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac

    // Reset store for this session
    useChatStore.getState().clearMessages(MOCK_SESSION_ID)
    useChatStore.getState().setStreaming(MOCK_SESSION_ID, false)
    useChatStore.getState().setAgentLoops(MOCK_SESSION_ID, {})

    setActiveScenario(scenarioKey)
    setPlaying(true)

    const scenario = mockScenarios[scenarioKey]
    if (scenario) {
      await playEvents(MOCK_SESSION_ID, scenario.events, ac.signal)
    }

    setPlaying(false)
  }, [])

  const reset = useCallback(() => {
    abortRef.current?.abort()
    useChatStore.getState().clearMessages(MOCK_SESSION_ID)
    useChatStore.getState().setStreaming(MOCK_SESSION_ID, false)
    useChatStore.getState().setAgentLoops(MOCK_SESSION_ID, {})
    setActiveScenario(null)
    setPlaying(false)
  }, [])

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      {/* Header */}
      <header className="flex items-center justify-between border-b border-[hsl(var(--border))] px-6 py-3">
        <h1 className="text-sm font-semibold">Chat UI Dev</h1>
        <div className="flex items-center gap-3">
          {Object.entries(mockScenarios).map(([key, { label }]) => (
            <button
              key={key}
              type="button"
              onClick={() => play(key)}
              disabled={playing}
              className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                activeScenario === key
                  ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              } disabled:opacity-50`}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={reset}
            className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            重置
          </button>
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            {playing ? "播放中..." : `${messages.length} messages`}
          </span>
        </div>
      </header>

      {/* Message area */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <MessageList
          sessionId={MOCK_SESSION_ID}
          messages={messages}
          streamingText={streamingText}
          streamingReasoning={streamingReasoning}
          streamingLoopName={streamingLoopName}
          isStreaming={isStreaming}
        />
      </div>
    </div>
  )
}
