import {
  useChat,
  useRuntimeStore,
  useSessionStore,
  type MessageContent,
  type RuntimeEvent,
} from "@agent/core"
import { ChatInput, MessageList } from "@agent/core/chat"
import { ChevronDown, ChevronUp } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { usePhaseSync } from "../hooks/use-phase-sync"
import { PlanProgressBar } from "./PlanProgressBar"
import { ResultList } from "./ResultList"

const EMPTY_EVENTS: RuntimeEvent[] = []
const STATUS_LABELS: Record<string, string> = {
  info: "信息",
  running: "运行中",
  done: "完成",
  error: "错误",
}

export function LeftPanel() {
  const fetchSessions = useSessionStore((s) => s.fetchSessions)
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const createSession = useSessionStore((s) => s.createSession)
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  const mode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? "planning") : "planning"))
  const toggleMode = useCallback(
    () => sessionId && useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )

  const [resultListCollapsed, setResultListCollapsed] = useState(false)
  const [creating, setCreating] = useState(false)
  const chatWrapperRef = useRef<HTMLDivElement>(null)

  // Resolve effective sessionId for useChat (empty string if none — useChat handles gracefully)
  const effectiveSessionId = sessionId ?? ""
  const {
    messages,
    isStreaming,
    streamingText,
    streamingReasoning,
    streamingLoopName,
    send,
    stop,
  } = useChat(effectiveSessionId)

  const events = useRuntimeStore((s) =>
    sessionId ? (s.events[sessionId] ?? EMPTY_EVENTS) : EMPTY_EVENTS,
  )
  const latestEvent = events[events.length - 1]

  useEffect(() => {
    void fetchSessions()
  }, [fetchSessions])

  // Phase sync — connects scroll position to active phase
  usePhaseSync(sessionId, chatWrapperRef)

  const handleSend = useCallback(
    async (message: MessageContent) => {
      let targetId = sessionId
      if (!targetId) {
        setCreating(true)
        try {
          const text = typeof message === "string" ? message : "新对话"
          targetId = await createSession(text)
        } finally {
          setCreating(false)
        }
      }
      if (targetId) {
        if (targetId === sessionId) {
          send(message, mode)
        } else {
          // After session creation, send directly via socket
          const { getSocket } = await import("@agent/core")
          getSocket().send(targetId, message, mode)
        }
      }
    },
    [sessionId, createSession, send, mode],
  )

  const onConfirmPlan = useCallback(
    (action: "execute" | "revise", text?: string) => {
      if (action === "execute") {
        send("计划已确认，开始执行", "executing")
      } else if (text) {
        send(text, "planning")
      }
    },
    [send],
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* 成果表区域 */}
      <div
        className="flex flex-col bg-secondary/30"
        style={{ height: resultListCollapsed ? "auto" : "30%" }}
      >
        <div className="flex-shrink-0 border-b">
          <div className="flex items-center gap-2 bg-background p-4 pb-3">
            <h3 className="font-semibold text-sm">成果表</h3>
            <button
              type="button"
              onClick={() => setResultListCollapsed(!resultListCollapsed)}
              className="flex h-5 w-5 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              {resultListCollapsed ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronUp className="w-3 h-3" />
              )}
            </button>
          </div>
        </div>
        {!resultListCollapsed && (
          <div className="flex-1 overflow-auto px-4 pb-4">
            <div className="space-y-2 pr-2">
              <ResultList />
            </div>
          </div>
        )}
      </div>

      {/* 对话窗区域 */}
      <div className="flex-1 overflow-hidden p-4">
        <div className="flex items-center gap-2 mb-3">
          <h3 className="font-semibold text-sm">对话窗</h3>
        </div>
        <div
          ref={chatWrapperRef}
          className="flex h-[calc(100%-2rem)] flex-col overflow-hidden rounded-lg border"
        >
          {/* Status bar */}
          {latestEvent && (
            <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5">
              <div className="flex items-center gap-2 text-[11px]">
                <span className="rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[hsl(var(--muted-foreground))]">
                  {STATUS_LABELS[latestEvent.status] ?? latestEvent.status}
                </span>
                <span className="truncate font-medium text-[hsl(var(--foreground))]">
                  {latestEvent.title}
                </span>
                {latestEvent.detail && (
                  <span className="truncate text-[hsl(var(--muted-foreground))]">
                    {latestEvent.detail}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Real message list */}
          <MessageList
            sessionId={effectiveSessionId}
            messages={messages}
            streamingText={streamingText}
            streamingReasoning={streamingReasoning}
            streamingLoopName={streamingLoopName}
            isStreaming={isStreaming}
            onAnswer={(msg) => send(msg, mode)}
            sessionStatus={session?.status}
            onConfirmPlan={onConfirmPlan}
          />

          {/* Plan progress bar */}
          <PlanProgressBar />

          {/* Real chat input */}
          <ChatInput
            onSend={handleSend}
            onStop={stop}
            isStreaming={isStreaming || creating}
            mode={mode}
            onToggleMode={toggleMode}
          />
        </div>
      </div>
    </div>
  )
}
