import { CustomMessageComponent } from "@mariozechner/pi-coding-agent"

import {
  AgentManager,
  truncate,
  type ActivityEvent,
} from "./agent-manager.js"
import {
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
} from "./pi-shim.js"

const WIDGET_KEY = "agent-activity"
const NOTIFICATION_TYPE = "agent-notification"
const MAX_EVENT_LINES = 9
const MAX_BUFFER_SIZE = MAX_EVENT_LINES * 2
const WIDGET_PLACEMENT = { placement: "belowEditor" as const }
const CLEAR_DELAY_MS = 2000

interface ActivityLine {
  /** Composite key: `agentId:toolCallId` to avoid cross-agent collision */
  lineKey?: string
  pendingResult?: boolean
  text: string
}

interface AgentNotificationDetails {
  agentId: string
  status: "completed" | "failed" | "aborted"
  error?: string
}

export function createActivityFeedExtension(manager: AgentManager): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    let ctx: ExtensionContext | null = null
    let lines: ActivityLine[] = []
    let clearTimer: ReturnType<typeof setTimeout> | undefined
    let rootAgentRunning = false
    let pendingNotifications: ActivityEvent[] = []

    const clearPendingTimer = (): void => {
      if (clearTimer !== undefined) {
        clearTimeout(clearTimer)
        clearTimer = undefined
      }
    }

    /** Track active child agent count locally via activity events, avoiding repeated listAgents() */
    let activeChildCount = 0

    const hasActiveChildAgents = (): boolean => activeChildCount > 0

    const updateActiveCount = (event: ActivityEvent): void => {
      if (event.type === "agent:start") activeChildCount++
      else if (event.type === "agent:end") activeChildCount = Math.max(0, activeChildCount - 1)
    }

    const updateWidget = (): void => {
      if (!ctx?.hasUI) {
        return
      }

      if (activeChildCount === 0 && lines.length === 0) {
        ctx.ui.setWidget(WIDGET_KEY, undefined)
        return
      }

      const header = `── agents (${activeChildCount} active) ──`
      ctx.ui.setWidget(
        WIDGET_KEY,
        [header, ...lines.slice(-MAX_EVENT_LINES).map((line) => line.text)],
        WIDGET_PLACEMENT,
      )
    }

    const resetFeed = (): void => {
      clearPendingTimer()
      lines = []
      activeChildCount = 0
      updateWidget()
    }

    const resetExtensionState = (): void => {
      clearPendingTimer()
      lines = []
      activeChildCount = 0
      pendingNotifications = []
      rootAgentRunning = false
      updateWidget()
    }

    const scheduleClearIfIdle = (): void => {
      if (hasActiveChildAgents()) {
        return
      }

      clearPendingTimer()
      clearTimer = setTimeout(() => {
        lines = []
        updateWidget()
      }, CLEAR_DELAY_MS)
    }

    const pushLine = (line: ActivityLine): void => {
      lines.push(line)
      while (lines.length > MAX_BUFFER_SIZE) {
        const removableIndex = lines.findIndex((candidate) => !candidate.pendingResult)
        lines.splice(removableIndex >= 0 ? removableIndex : 0, 1)
      }
    }

    const makeLineKey = (event: ActivityEvent): string | undefined => {
      if (!event.toolCallId) return undefined
      return `${event.agentId}:${event.toolCallId}`
    }

    const upsertLine = (event: ActivityEvent): void => {
      const key = makeLineKey(event)
      if (event.type === "agent:tool_result" && key) {
        const existingIndex = findLastMatchingLine(lines, key)
        if (existingIndex >= 0) {
          lines[existingIndex] = {
            lineKey: key,
            pendingResult: false,
            text: formatToolResult(event, lines[existingIndex].text),
          }
          return
        }
      }

      pushLine({
        lineKey: key,
        pendingResult: event.type === "agent:tool_call" && key !== undefined,
        text: formatEvent(event),
      })
    }

    const sendNotification = (event: ActivityEvent): void => {
      const status = event.status
      if (!status || status === "aborted") {
        return
      }

      pi.sendMessage<AgentNotificationDetails>(
        {
          customType: NOTIFICATION_TYPE,
          content: buildNotificationText(event),
          display: true,
          details: {
            agentId: event.agentId,
            status,
            error: event.error,
          },
        },
        { triggerTurn: false },
      )
    }

    const flushNotifications = (): void => {
      if (pendingNotifications.length === 0) {
        return
      }

      const nextBatch = pendingNotifications
      pendingNotifications = []
      for (const event of nextBatch) {
        sendNotification(event)
      }
    }

    const enqueueNotification = (event: ActivityEvent): void => {
      const status = event.status
      if (!status || status === "aborted") {
        return
      }

      // 即时 toast 通知（纯 UI，不影响 agent loop）
      if (ctx?.hasUI) {
        const icon = status === "completed" ? "✅" : "❌"
        ctx.ui.notify(`${icon} ${event.agentId} ${status}`, status === "failed" ? "warning" : "info")
      }

      // 对话通知延迟到 root agent 空闲时写入，避免中断流式输出
      pendingNotifications.push(event)
      if (!rootAgentRunning) {
        flushNotifications()
      }
    }

    const unsubscribe = manager.onActivity((event) => {
      if (event.agentId === "root") {
        return
      }

      clearPendingTimer()
      updateActiveCount(event)
      upsertLine(event)
      updateWidget()

      if (event.type === "agent:end") {
        enqueueNotification(event)
        scheduleClearIfIdle()
      }
    })

    pi.registerMessageRenderer<AgentNotificationDetails>(
      NOTIFICATION_TYPE,
      (message) => {
        return new CustomMessageComponent({
          ...message,
          content: extractMessageText(message.content),
        })
      },
    )

    pi.on("context", async (event) => {
      return {
        messages: event.messages.filter((message) => {
          return !(message.role === "custom" && message.customType === NOTIFICATION_TYPE)
        }),
      }
    })

    pi.on("session_start", async (_event, nextCtx) => {
      ctx = nextCtx
      resetExtensionState()
    })

    pi.on("session_switch", async (_event, nextCtx) => {
      ctx = nextCtx
      resetExtensionState()
    })

    pi.on("agent_start", async () => {
      rootAgentRunning = true
      if (!hasActiveChildAgents()) {
        resetFeed()
      }
    })

    pi.on("agent_end", async () => {
      rootAgentRunning = false
      flushNotifications()
    })

    pi.on("session_shutdown", async () => {
      clearPendingTimer()
      pendingNotifications = []
      rootAgentRunning = false
      unsubscribe()
      if (ctx?.hasUI) {
        ctx.ui.setWidget(WIDGET_KEY, undefined)
      }
    })
  }
}

function findLastMatchingLine(lines: ActivityLine[], lineKey: string): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].lineKey === lineKey) {
      return index
    }
  }
  return -1
}

function formatEvent(event: ActivityEvent): string {
  const agentId = formatAgentId(event.agentId)

  switch (event.type) {
    case "agent:start":
      return `[${agentId}] 🚀 ${truncate(event.task ?? "started", 96)}`
    case "agent:tool_call":
      return formatToolCall(event)
    case "agent:tool_result":
      return formatToolResult(event)
    case "agent:end":
      return formatAgentEnd(event)
  }
}

function formatToolCall(event: ActivityEvent): string {
  const agentId = formatAgentId(event.agentId)
  const toolName = event.toolName ?? "tool"
  const suffix = event.toolArgs ? ` ${event.toolArgs}` : ""
  return truncate(`[${agentId}] 🔧 ${toolName}${suffix}`, 120)
}

function formatToolResult(event: ActivityEvent, existingLine?: string): string {
  const prefix = existingLine
    ? replaceToolIcon(existingLine, event.isError === true ? "❌" : "✅")
    : formatToolCall({
        ...event,
        type: "agent:tool_call",
      })
  const summary = event.resultSummary ? ` -> ${event.resultSummary}` : ""
  return truncate(`${prefix}${summary}`, 120)
}

function formatAgentEnd(event: ActivityEvent): string {
  const agentId = formatAgentId(event.agentId)
  const status = event.status ?? "aborted"
  const icon = status === "completed" ? "✅" : status === "failed" ? "❌" : "⏹"
  const suffix = event.error ? `: ${truncate(event.error, 64)}` : ""
  return truncate(`[${agentId}] ${icon} ${status}${suffix}`, 120)
}

function buildNotificationText(event: ActivityEvent): string {
  const status = event.status ?? "completed"
  const suffix = event.error ? `: ${truncate(event.error, 120)}` : ""
  return `agent ${event.agentId} ${status}${suffix}`
}

function extractMessageText(content: ActivityMessageContent): string {
  if (typeof content === "string") {
    return content
  }

  return content
    .filter((item): item is { type: "text"; text: string } => {
      return item.type === "text" && typeof item.text === "string"
    })
    .map((item) => item.text)
    .join(" ")
}

function replaceToolIcon(text: string, icon: string): string {
  return text.replace(/^(\[[^\]]+\] )[^ ] /, (_match, prefix: string) => `${prefix}${icon} `)
}

function formatAgentId(agentId: string): string {
  return truncate(agentId, 16)
}

type ActivityMessageContent = string | Array<{ type: string; text?: string }>
