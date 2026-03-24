import {
  useChat,
  useRuntimeStore,
  useSessionStore,
  type MessageContent,
  type RuntimeEvent,
} from "@agent/core"
import { ChatInput } from "@agent/core/chat"
import { ChevronDown, ChevronUp, Lightbulb, MessageSquare } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { useMessageStepMap } from "../hooks/use-message-step-map"
import { useStepSync } from "../hooks/use-step-sync"
import { useShipAttackStore } from "../store"
import { SteppedMessageView } from "../center/SteppedMessageView"
import { HorizontalStepBar } from "./HorizontalStepBar"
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
  const {
    messages,
    isStreaming,
    streamingText,
    streamingReasoning,
    streamingLoopName,
    send,
    stop,
  } = useChat(effectiveSessionId)

  const steps = useShipAttackStore((s) => s.steps)
  const stepRanges = useMessageStepMap(messages, steps)

  const session = useSessionStore((s) =>
    sessionId ? s.sessions.find((ss) => ss.id === sessionId) : undefined,
  )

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
          // Sync pre-session local mode so UI stays consistent with the sent mode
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
      {/* Session list — collapsible */}
      <div className="flex-shrink-0 border-b bg-secondary/30">
        <div className="flex items-center gap-2 bg-background px-4 py-3">
          <h3 className="font-semibold text-sm">成果表</h3>
          <button
            type="button"
            onClick={() => setResultListCollapsed(!resultListCollapsed)}
            className={
              "flex h-5 w-5 items-center justify-center rounded-md " +
              "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] " +
              "hover:text-[hsl(var(--foreground))]"
            }
          >
            {resultListCollapsed ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronUp className="w-3 h-3" />
            )}
          </button>
        </div>
        {!resultListCollapsed && (
          <div className="max-h-[200px] overflow-auto px-4 pb-4">
            <div className="space-y-2 pr-2">
              <ResultList />
            </div>
          </div>
        )}
      </div>

      {/* Horizontal step bar — fixed height */}
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))]">
        <HorizontalStepBar />
      </div>

      {/* Stepped message view — flex-1, scrollable (only in executing mode) */}
      {mode === "executing" && sessionId ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <SteppedMessageView
            messages={messages}
            stepRanges={stepRanges}
            steps={steps}
            streamingText={streamingText}
            streamingReasoning={streamingReasoning}
            streamingLoopName={streamingLoopName}
            isStreaming={isStreaming}
            onAnswer={(msg) => send(msg, mode)}
            sessionStatus={session?.status}
          />
        </div>
      ) : (
        <PanelEmptyState mode={mode} hasSession={sessionId != null} />
      )}

      {/* Status bar */}
      {latestEvent && (
        <div
          className="flex-shrink-0 border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5"
        >
          <div className="flex items-center gap-2 text-[11px]">
            <span
              className="shrink-0 rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[hsl(var(--muted-foreground))]"
            >
              {STATUS_LABELS[latestEvent.status] ?? latestEvent.status}
            </span>
            <span className="truncate font-medium text-[hsl(var(--foreground))]">
              {latestEvent.title}
            </span>
          </div>
        </div>
      )}

      {/* Chat input */}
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

function PanelEmptyState({
  mode,
  hasSession,
}: {
  mode: "planning" | "executing"
  hasSession: boolean
}) {
  const Icon = hasSession && mode === "planning" ? Lightbulb : MessageSquare
  const title = hasSession ? "规划阶段暂不显示执行消息" : "发送首条消息后创建会话"
  const description = hasSession
    ? "确认计划并切换到执行后，这里会按步骤展示回答与工具产出。"
    : "新会话准备完成后，这里会展示按步骤组织的执行内容。"

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div
        className="max-w-xs rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center"
      >
        <div
          className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]"
        >
          <Icon size={20} />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          {description}
        </p>
      </div>
    </div>
  )
}
