import {
  Bot,
  FilePenLine,
  FileSearch,
  Globe,
  LoaderCircle,
  MessageSquareText,
  Search,
  TerminalSquare,
  WandSparkles,
  type LucideIcon,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import { useRuntimeStore } from "../../stores/runtime-store"
import { formatToolName, getToolDisplayLabel } from "./display-utils"

const EMPTY_EVENTS = [] as const

function formatElapsedDuration(durationMs: number | null) {
  if (durationMs == null) return null

  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
  }

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}

function getToolIcon(toolCall: ToolCallInfo): LucideIcon {
  switch (formatToolName(toolCall.name)) {
    case "Agent":
      return Bot
    case "Bash":
    case "BgBash":
      return TerminalSquare
    case "Read":
      return FileSearch
    case "Write":
    case "Edit":
      return FilePenLine
    case "Ls":
    case "Glob":
    case "Grep":
      return Search
    case "WebSearch":
    case "WebFetch":
      return Globe
    case "AskUserQuestion":
      return MessageSquareText
    default:
      return WandSparkles
  }
}

function getLatestPendingTool(messages: ChatMessage[]) {
  const toolCalls = messages.flatMap((message) => message.tool_calls ?? [])
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    if (toolCalls[index].status === "pending" || toolCalls[index].status === "awaiting_answer") {
      return toolCalls[index]
    }
  }
  return null
}

function getCurrentAction(messages: ChatMessage[]) {
  const pendingTool = getLatestPendingTool(messages)
  if (pendingTool) {
    return {
      Icon: getToolIcon(pendingTool),
      label:
        pendingTool.status === "awaiting_answer"
          ? `等待你回答：${getToolDisplayLabel(pendingTool)}`
          : `正在${getToolDisplayLabel(pendingTool)}`,
    }
  }

  const lastMessage = messages[messages.length - 1]
  if (lastMessage?.reasoning?.trim()) {
    return {
      Icon: WandSparkles,
      label: "正在整理思路",
    }
  }

  return {
    Icon: LoaderCircle,
    label: "正在生成回复",
  }
}

function getTurnStartedAt(events: readonly { type: string; timestamp: string }[]) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type !== "chat:start") continue
    const timestamp = new Date(events[index].timestamp).getTime()
    if (!Number.isNaN(timestamp)) {
      return timestamp
    }
  }
  return null
}

function useElapsedDuration(startedAt: number | null, active: boolean) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active || startedAt == null) {
      return
    }

    setNow(Date.now())
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, 1000)

    return () => window.clearInterval(timer)
  }, [active, startedAt])

  if (!active || startedAt == null) {
    return null
  }

  return Math.max(0, now - startedAt)
}

interface StickyStatusBarProps {
  sessionId: string
  messages: ChatMessage[]
  isStreaming: boolean
  isLastTurn: boolean
  onJumpToLatest: () => void
  promptPreview?: string | null
}

export function StickyStatusBar({
  sessionId,
  messages,
  isStreaming,
  isLastTurn,
  onJumpToLatest,
  promptPreview = null,
}: StickyStatusBarProps) {
  const events = useRuntimeStore((state) => state.events[sessionId] ?? EMPTY_EVENTS)
  const startedAt = useMemo(() => getTurnStartedAt(events), [events])
  const elapsedDuration = useElapsedDuration(startedAt, isStreaming && isLastTurn)
  const action = useMemo(() => getCurrentAction(messages), [messages])

  if (!isStreaming || !isLastTurn) {
    return null
  }

  const elapsedLabel = formatElapsedDuration(elapsedDuration)
  const Icon = action.Icon

  return (
    <button
      data-sticky-status-bar="true"
      type="button"
      onClick={onJumpToLatest}
      className="status-sweep relative isolate sticky top-0 z-20 mb-4 flex w-full items-center gap-3 overflow-hidden rounded-2xl border border-[hsl(var(--primary)/0.2)] bg-[hsl(var(--background)/0.92)] px-4 py-3 text-left shadow-[0_12px_32px_-24px_hsl(var(--foreground)/0.6)] backdrop-blur"
    >
      <span className="relative z-10 flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))]">
        <Icon size={18} className={Icon === LoaderCircle ? "animate-spin" : undefined} />
      </span>
      <div className="relative z-10 min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
          {promptPreview || action.label}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
          {elapsedLabel ? <span className="font-mono">已持续 {elapsedLabel}</span> : null}
          <span>{promptPreview ? "点击跳到当前提问" : "点击跳到最新位置"}</span>
        </div>
      </div>
    </button>
  )
}
