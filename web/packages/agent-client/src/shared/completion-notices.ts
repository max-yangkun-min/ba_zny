import type { ContentBlock } from "../schemas/projection"
import { isRecord } from "./type-guards"

export type CompletionSource = {
  source_kind: "subagent" | "board" | "bg_bash"
  event_id: string
  source_session_id?: string
  source_execution_id?: string
  source_request_id?: string
  status?: string
  project_id?: number
  task_id?: string
}

export interface CompletionNotice {
  source: CompletionSource
  title: string
}

export function completionSource(value: unknown): CompletionSource | null {
  if (!isRecord(value) || typeof value.event_id !== "string" || !value.event_id) return null
  const kind = value.source_kind
  if (kind !== "subagent" && kind !== "board" && kind !== "bg_bash") return null
  const text = (key: string) => typeof value[key] === "string" ? value[key] : undefined
  return {
    source_kind: kind,
    event_id: value.event_id,
    source_session_id: text("source_session_id"),
    source_execution_id: text("source_execution_id"),
    source_request_id: text("source_request_id"),
    status: text("status"),
    project_id: typeof value.project_id === "number" ? value.project_id : undefined,
    task_id: text("task_id"),
  }
}

export function completionNotice(blocks: readonly ContentBlock[] | undefined): CompletionNotice | null {
  for (const block of blocks ?? []) {
    if (block.type !== "system_notification" || !isRecord(block.content)) continue
    const source = completionSource(block.content.metadata)
    if (source) return { source, title: typeof block.content.title === "string" ? block.content.title : "" }
  }
  return null
}

export interface NamedSubagent {
  action: "spawn" | "send"
  name: string
  sessionId?: string
  requestId?: string
}

export function namedSubagent(tool: { name: string; arguments: string; result?: unknown }): NamedSubagent | null {
  const toolName = tool.name.replace(/^builtin:/, "")
  if (toolName !== "spawn_agent" && toolName !== "send_message") return null
  const action = toolName === "spawn_agent" ? "spawn" : "send"
  const record = (value: unknown) => {
    try {
      const decoded: unknown = typeof value === "string" ? JSON.parse(value) : value
      return isRecord(decoded) ? decoded : {}
    } catch {
      return {}
    }
  }
  const result = record(tool.result)
  const args = record(tool.arguments)
  const name = typeof result.name === "string" ? result.name : args.name
  const requestId = action === "spawn" ? result.execution_request_id : result.queued_request_id || args.request_id
  return {
    action,
    name: typeof name === "string" && name ? name.replace(/^\/root\//, "") : "子智能体",
    sessionId: typeof result.session_id === "string" ? result.session_id : undefined,
    requestId: typeof requestId === "string" ? requestId : undefined,
  }
}
