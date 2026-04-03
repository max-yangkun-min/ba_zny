import {
  type MessageContent,
  type RuntimeEvent,
  useChat,
  useRuntimeStore,
  useSessionStore,
} from "@agent/core"
import { ChatInput } from "@agent/core/chat"
import { ChevronDown, ChevronUp, Clock, MessageSquare } from "lucide-react"
import { useCallback, useState } from "react"
import { SteppedMessageView } from "../center/SteppedMessageView"
import { useMessageStepMap } from "../hooks/use-message-step-map"
import { useShipAttackStore } from "../store"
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
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const createSession = useSessionStore((s) => s.createSession)
  const storeMode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? null) : null))
  const [localMode, setLocalMode] = useState<"planning" | "executing">("executing")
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
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          alert(`创建对话失败: ${message}`)
          setCreating(false)
          return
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
    [sessionId, createSession, send, mode, localMode],
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Session list — collapsible */}
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))] bg-secondary/30">
        <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] bg-background px-4 py-3">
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
          <div className="max-h-[200px] overflow-auto px-4 pb-4 pt-2">
            <div className="space-y-2 pr-2">
              <ResultList />
            </div>
          </div>
        )}
      </div>

      {/* Section title */}
      <div className="flex-shrink-0 border-b border-[hsl(var(--border))]">
        <div className="flex items-center gap-2 bg-background px-4 py-3">
          <h3 className="font-semibold text-sm">对话窗</h3>
        </div>
      </div>

      {/* Stepped message view — flex-1, scrollable (only in executing mode) */}
      {mode === "executing" && sessionId ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <SteppedMessageView
            sessionId={sessionId}
            messages={messages}
            stepRanges={stepRanges}
            steps={steps}
            streamingText={streamingText}
            streamingReasoning={streamingReasoning}
            streamingLoopName={streamingLoopName}
            isStreaming={isStreaming}
            onAnswer={(msg, toolCallId, answerData) => send(msg, mode, { tool_call_id: toolCallId, ...answerData })}
            sessionStatus={session?.status}
          />
        </div>
      ) : (
        <PanelEmptyState hasSession={sessionId != null} hasSteps={steps.length > 0} />
      )}

      {/* Horizontal step bar — fixed below conversation */}
      {steps.length > 0 && (
        <div className="flex-shrink-0 border-t border-[hsl(var(--border))]">
          <HorizontalStepBar />
        </div>
      )}

      {/* Status bar */}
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
  hasSession,
  hasSteps,
}: {
  hasSession: boolean
  hasSteps: boolean
}) {
  const waiting = hasSession && !hasSteps
  const Icon = waiting ? Clock : MessageSquare
  const title = !hasSession
    ? "发送首条消息后创建会话"
    : waiting
      ? "等待执行流程"
      : "规划阶段暂不显示执行消息"
  const description = !hasSession
    ? "新会话准备完成后，这里会展示按步骤组织的执行内容。"
    : waiting
      ? "确认计划并切换到执行后，这里会按步骤展示回答与工具产出。"
      : "切换到执行模式后，这里会按步骤展示回答与工具产出。"

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="max-w-xs rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center">
        <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
          <Icon size={20} />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}
