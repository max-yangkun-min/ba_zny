import type { Server as SocketIOServer } from "socket.io"

import type { ActivityEvent, AgentManager } from "../agent-manager.js"
import type { AgentSession } from "../pi-shim.js"
import { convertMessages } from "./message-converter.js"

export interface BridgeOptions {
  io: SocketIOServer
  manager: AgentManager
  session: AgentSession
  sessionId: string
}

export interface BridgeHandle {
  unsubscribe: () => void
}

export function setupBridge(options: BridgeOptions): BridgeHandle {
  let turn = 0
  const completedBackgroundIds = new Set<string>()

  const emit = (eventName: string, payload: Record<string, unknown>): void => {
    void options.io.to(options.sessionId).emit(eventName, {
      ...payload,
      session_id: options.sessionId,
    })
  }

  const emitCompletedBackgroundTasks = (): void => {
    const done = options.manager
      .listBackgroundTasks()
      .filter((task) => task.status !== "running")
      .map((task) => task.id)
      .filter((taskId) => !completedBackgroundIds.has(taskId))

    if (done.length === 0) {
      return
    }

    for (const taskId of done) {
      completedBackgroundIds.add(taskId)
    }
    emit("bg:tasks_completed", { task_ids: done })
  }

  const unsubscribeSession = toUnsubscribe(
    options.session.subscribe((event: unknown) => {
      if (!isRecord(event)) {
        return
      }

      if (event.type === "turn_start") {
        turn += 1
        emit("loop:turn", { turn, loop_name: "root" })
        emitCompletedBackgroundTasks()
        return
      }

      if (event.type === "tool_execution_end") {
        const toolCallId = readString(event, "toolCallId") ?? `tool-${Date.now()}`
        const toolName = readString(event, "toolName") ?? "unknown"
        const resultText = extractToolResultText(event.result)
        emit("tool:result:done", {
          tool_call_id: toolCallId,
          function: { name: toolName },
          content: resultText,
          loop_name: "root",
        })

        if (toolName === "start_background") {
          const payload = parseJsonText(resultText)
          const taskId = isRecord(payload) ? readString(payload, "background_id") : undefined
          const task = taskId
            ? options.manager.listBackgroundTasks().find((candidate) => candidate.id === taskId)
            : undefined
          if (taskId) {
            emit("bg:started", {
              task_id: taskId,
              command: task?.command ?? "",
            })
          }
        }

        emitCompletedBackgroundTasks()
        return
      }

      if (event.type === "auto_compaction_start") {
        emit("system:compaction:start", {
          estimated_tokens:
            readNumber(event, "estimatedTokens") ??
            readNumber(event, "estimated_tokens") ??
            readNumber(event, "beforeTokens") ??
            0,
        })
        return
      }

      if (event.type === "auto_compaction_end") {
        emit("system:compaction:end", {
          before_tokens:
            readNumber(event, "beforeTokens") ?? readNumber(event, "before_tokens") ?? 0,
          after_tokens:
            readNumber(event, "afterTokens") ?? readNumber(event, "after_tokens") ?? 0,
        })
        emitCompletedBackgroundTasks()
        return
      }

      if (event.type !== "message_update" || !isRecord(event.assistantMessageEvent)) {
        return
      }

      const messageEvent = event.assistantMessageEvent
      const loopName = readString(messageEvent, "loopName") ?? readString(event, "loopName") ?? "root"
      if (messageEvent.type === "text_delta") {
        emit("llm:content:delta", {
          content: readString(messageEvent, "delta") ?? "",
          loop_name: loopName,
        })
        return
      }

      if (messageEvent.type === "thinking_delta") {
        emit("llm:thinking:delta", {
          content: readString(messageEvent, "delta") ?? "",
          loop_name: loopName,
        })
        return
      }

      if (messageEvent.type === "toolcall_end") {
        const toolCall = isRecord(messageEvent.toolCall) ? messageEvent.toolCall : undefined
        const toolCallId = toolCall ? readString(toolCall, "id") : undefined
        const functionName =
          (toolCall && readString(toolCall, "toolName")) ||
          (toolCall && readString(toolCall, "name")) ||
          "unknown"
        const args =
          stringifyIfPresent(toolCall?.arguments) ||
          stringifyIfPresent(toolCall?.input) ||
          "{}"
        emit("llm:tool_call:created", {
          id: toolCallId ?? `tool-call-${Date.now()}`,
          index: readNumber(messageEvent, "contentIndex") ?? readNumber(messageEvent, "index") ?? 0,
          function: {
            name: functionName,
            arguments: args,
          },
          loop_name: loopName,
        })
        return
      }

      if (messageEvent.type === "error") {
        const reason = readString(messageEvent, "reason")
        emit("system:error", {
          message:
            readString(messageEvent, "message") ??
            readString(messageEvent, "error") ??
            (reason === "error" ? "LLM response error" : reason) ??
            "LLM response error",
          loop_name: loopName,
        })
        return
      }

      if (messageEvent.type === "done") {
        const rawMessage = isRecord(messageEvent.message) ? messageEvent.message : undefined
        const normalized = rawMessage ? convertMessages([rawMessage])[0] : undefined
        emit("llm:response:done", {
          role: normalized?.role ?? "assistant",
          content: normalized?.content ?? "",
          reasoning: normalized?.reasoning ?? null,
          tool_calls: normalized?.tool_calls?.map((toolCall) => ({
            id: toolCall.id,
            function: { name: toolCall.name, arguments: toolCall.arguments },
          })),
          loop_name: loopName,
        })
        emitCompletedBackgroundTasks()
      }
    }),
  )

  const unsubscribeActivity = options.manager.onActivity((event: ActivityEvent) => {
    if (event.agentId === "root") {
      return
    }
    const agent = options.manager.listAgents().find((candidate) => candidate.id === event.agentId)
    const skillId = agent?.skillId ?? event.agentId

    if (event.type === "agent:start") {
      emit("skill:start", {
        skill_id: skillId,
        task: event.task,
      })
      return
    }

    if (event.type === "agent:end") {
      emit("skill:end", {
        skill_id: skillId,
        ok: event.status === "completed",
        error: event.error,
      })
    }
  })

  return {
    unsubscribe: () => {
      unsubscribeSession()
      unsubscribeActivity()
    },
  }
}

function toUnsubscribe(value: unknown): () => void {
  return typeof value === "function" ? () => void value() : () => undefined
}

function extractToolResultText(result: unknown): string {
  if (typeof result === "string") {
    return result
  }
  if (!isRecord(result)) {
    return stringifyIfPresent(result) ?? ""
  }
  const content = result.content
  if (Array.isArray(content)) {
    const text = content
      .flatMap((block) => {
        if (isRecord(block) && typeof block.text === "string") {
          return [block.text]
        }
        return []
      })
      .join("\n")
      .trim()
    if (text) {
      return text
    }
  }
  return stringifyIfPresent(result.details) ?? stringifyIfPresent(result) ?? ""
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === "number" ? value : undefined
}

function stringifyIfPresent(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
  }
  if (value == null) {
    return undefined
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null
}
