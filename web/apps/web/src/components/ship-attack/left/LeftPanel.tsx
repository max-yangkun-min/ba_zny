import {
  useChat,
  useRuntimeStore,
  useSessionStore,
  type MessageContent,
  type RuntimeEvent,
} from "@agent/core"
import { ChatInput } from "@agent/core/chat"
import { ChevronDown, ChevronUp } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { useStepSync } from "../hooks/use-step-sync"
import { ResultList } from "./ResultList"
import { StepFlowView } from "./StepFlowView"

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
  const storeMode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? null) : null))
  const [localMode, setLocalMode] = useState<"planning" | "executing">("planning")
  const mode = storeMode ?? localMode

  const toggleMode = useCallback(() => {
    if (sessionId) {
      useSessionStore.getState().togglePlanningMode(sessionId)
    } else {
      setLocalMode((prev) => (prev === "planning" ? "executing" : "planning"))
    }
  }, [sessionId])

  const [resultListCollapsed, setResultListCollapsed] = useState(false)
  const [creating, setCreating] = useState(false)

  const effectiveSessionId = sessionId ?? ""
  const { isStreaming, send, stop } = useChat(effectiveSessionId)

  const events = useRuntimeStore((s) =>
    sessionId ? (s.events[sessionId] ?? EMPTY_EVENTS) : EMPTY_EVENTS,
  )
  const latestEvent = events[events.length - 1]

  useEffect(() => {
    void fetchSessions()
  }, [fetchSessions])

  // Step sync — maps tasks → steps in store
  useStepSync(sessionId)

  const handleSend = useCallback(
    async (message: MessageContent) => {
      let targetId = sessionId
      if (!targetId) {
        setCreating(true)
        try {
          const text = typeof message === "string" ? message : "新对话"
          targetId = await createSession(text)
          // Sync local mode to the new session
          useSessionStore.getState().setMode(targetId, localMode)
        } finally {
          setCreating(false)
        }
      }
      if (targetId) {
        if (targetId === sessionId) {
          send(message, mode)
        } else {
          const { getSocket } = await import("@agent/core")
          getSocket().send(targetId, message, mode)
        }
      }
    },
    [sessionId, createSession, send, mode],
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Resizable area: session list + step flow */}
      <div className="min-h-0 flex-1">
        <PanelGroup direction="vertical" className="h-full">
          {/* Top: Session list */}
          <Panel defaultSize={40} minSize={15}>
            <div className="flex h-full flex-col overflow-hidden bg-secondary/30">
              <div className="flex-shrink-0 border-b">
                <div className="flex items-center gap-2 bg-background px-4 py-3">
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
          </Panel>

          <PanelResizeHandle className="h-px bg-[hsl(var(--border))] hover:bg-[hsl(var(--ring)/0.6)] transition-colors duration-150 cursor-row-resize" />

          {/* Bottom: Step flow */}
          <Panel defaultSize={60} minSize={20}>
            <div className="flex h-full flex-col overflow-hidden">
              <div className="flex-shrink-0 border-b">
                <div className="flex items-center gap-2 bg-background px-4 py-3">
                  <h3 className="font-semibold text-sm">执行流程</h3>
                </div>
              </div>
              <div className="flex-1 overflow-auto px-3">
                <StepFlowView />
              </div>
            </div>
          </Panel>
        </PanelGroup>
      </div>

      {/* Fixed footer: status bar + chat input — always visible */}
      {latestEvent && (
        <div className="flex-shrink-0 border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5">
          <div className="flex items-center gap-2 text-[11px]">
            <span className="shrink-0 rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[hsl(var(--muted-foreground))]">
              {STATUS_LABELS[latestEvent.status] ?? latestEvent.status}
            </span>
            <span className="truncate font-medium text-[hsl(var(--foreground))]">
              {latestEvent.title}
            </span>
          </div>
        </div>
      )}
      <div className="flex-shrink-0 border-t border-[hsl(var(--border))]">
        <ChatInput
          onSend={handleSend}
          onStop={stop}
          isStreaming={isStreaming || creating}
          mode={mode}
          onToggleMode={toggleMode}
        />
      </div>
    </div>
  )
}
