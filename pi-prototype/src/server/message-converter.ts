import { createHash } from "node:crypto"

export interface ToolCallInfo {
  id: string
  name: string
  arguments: string
  result?: string | null
  status?: "pending" | "done" | "error" | "cancelled"
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool" | "error"
  content:
    | string
    | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>
  reasoning?: string
  tool_calls?: ToolCallInfo[]
  timestamp?: string
  entry_id?: string
  parent_id?: string | null
  loop_name?: string
  kind?: "planning_enter" | "planning_exit"
}

export interface PlanMarker extends Pick<ChatMessage, "entry_id" | "parent_id" | "timestamp" | "kind"> {
  role: "assistant"
  content: ""
  loop_name: "root"
}

const PLAN_STATE_ENTRY = "plan-mode-state"

export function stableEntryId(parts: Array<string | number | null | undefined>): string {
  const hash = createHash("sha1")
  hash.update(parts.map((part) => String(part ?? "")).join("\u241f"))
  return hash.digest("hex").slice(0, 16)
}

export function convertMessages(messages: unknown[], entries: unknown[] = []): ChatMessage[] {
  if (entries.length > 0) {
    return convertEntries(entries)
  }
  return messages
    .map((message, index) => convertMessageRecord(message, index))
    .filter((message): message is ChatMessage => message !== null)
}

export function extractPlanMarkers(entries: unknown[]): PlanMarker[] {
  let lastPhase: string | undefined
  let lastEntryId: string | null = null
  const markers: PlanMarker[] = []

  for (const [index, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      continue
    }
    if (entry.type === "message") {
      lastEntryId = getEntryId(entry, index, "message")
      continue
    }
    if (entry.type !== "custom" || entry.customType !== PLAN_STATE_ENTRY || !isRecord(entry.data)) {
      continue
    }
    const phase = typeof entry.data.phase === "string" ? entry.data.phase : undefined
    if ((phase !== "planning" && phase !== "executing") || phase === lastPhase) {
      continue
    }
    lastPhase = phase
    markers.push({
      role: "assistant",
      content: "",
      kind: phase === "planning" ? "planning_enter" : "planning_exit",
      entry_id: getEntryId(entry, index, phase),
      parent_id: lastEntryId,
      timestamp: getTimestamp(entry),
      loop_name: "root",
    })
  }

  return markers
}

function convertEntries(entries: unknown[]): ChatMessage[] {
  const results: ChatMessage[] = []
  let lastPhase: string | undefined
  let lastEntryId: string | null = null

  for (const [index, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      continue
    }
    if (entry.type === "message") {
      const message = convertMessageRecord(
        isRecord(entry.message) ? entry.message : entry,
        index,
        getEntryId(entry, index, "message"),
        readString(entry, "parentId") ?? null,
        getTimestamp(entry),
      )
      if (message) {
        results.push(message)
        lastEntryId = message.entry_id ?? lastEntryId
      }
      continue
    }
    if (entry.type !== "custom" || entry.customType !== PLAN_STATE_ENTRY || !isRecord(entry.data)) {
      continue
    }
    const phase = typeof entry.data.phase === "string" ? entry.data.phase : undefined
    if ((phase !== "planning" && phase !== "executing") || phase === lastPhase) {
      continue
    }
    lastPhase = phase
    results.push({
      role: "assistant",
      content: "",
      kind: phase === "planning" ? "planning_enter" : "planning_exit",
      entry_id: getEntryId(entry, index, phase),
      parent_id: lastEntryId,
      timestamp: getTimestamp(entry),
      loop_name: "root",
    })
  }

  return results
}

function convertMessageRecord(
  rawMessage: unknown,
  index: number,
  entryId?: string,
  parentId?: string | null,
  timestamp?: string,
): ChatMessage | null {
  if (!isRecord(rawMessage)) {
    return null
  }

  const rawRole = typeof rawMessage.role === "string" ? rawMessage.role : "assistant"
  const role = normalizeRole(rawRole)
  if (!role) {
    return null
  }

  return {
    role,
    content: normalizeContent(rawMessage.content),
    reasoning: extractReasoning(rawMessage),
    tool_calls: extractToolCalls(rawMessage),
    timestamp: timestamp ?? readString(rawMessage, "timestamp"),
    entry_id: entryId ?? getEntryId(rawMessage, index, rawRole),
    parent_id: parentId ?? readString(rawMessage, "parentId") ?? null,
    loop_name: readString(rawMessage, "loopName") ?? readString(rawMessage, "loop_name") ?? "root",
  }
}

function normalizeRole(role: string): ChatMessage["role"] | null {
  if (role === "user" || role === "assistant" || role === "tool" || role === "error") {
    return role
  }
  if (role === "toolResult") {
    return "tool"
  }
  return null
}

function normalizeContent(content: unknown): ChatMessage["content"] {
  if (typeof content === "string") {
    return content
  }
  if (!Array.isArray(content)) {
    return content == null ? "" : String(content)
  }

  const parts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = []
  for (const block of content) {
    if (!isRecord(block)) {
      continue
    }
    const type = typeof block.type === "string" ? block.type : undefined
    if ((type === "text" || type === "input_text") && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text })
      continue
    }
    if (type === "image_url" && isRecord(block.image_url) && typeof block.image_url.url === "string") {
      parts.push({ type: "image_url", image_url: { url: block.image_url.url } })
      continue
    }
    if (type === "image" && typeof block.url === "string") {
      parts.push({ type: "image_url", image_url: { url: block.url } })
      continue
    }
    if (typeof block.text === "string") {
      parts.push({ type: "text", text: block.text })
    }
  }

  if (parts.length === 0) {
    return ""
  }
  if (parts.every((part): part is { type: "text"; text: string } => part.type === "text")) {
    return parts.map((part) => part.text).join("\n")
  }
  return parts
}

function extractReasoning(message: Record<string, unknown>): string | undefined {
  const direct = readString(message, "reasoning")
  if (direct) {
    return direct
  }
  const content = message.content
  if (!Array.isArray(content)) {
    return undefined
  }
  const text = content
    .flatMap((block) => {
      if (!isRecord(block)) {
        return []
      }
      if (block.type === "thinking" || block.type === "reasoning") {
        const value =
          readString(block, "thinking") ?? readString(block, "text") ?? readString(block, "reasoning")
        return value ? [value] : []
      }
      return []
    })
    .join("\n")
    .trim()
  return text || undefined
}

function extractToolCalls(message: Record<string, unknown>): ToolCallInfo[] | undefined {
  const rawToolCalls = [
    ...(Array.isArray(message.toolCalls) ? message.toolCalls : []),
    ...(Array.isArray(message.tool_calls) ? message.tool_calls : []),
    ...extractToolCallsFromContent(message.content),
  ]

  const toolCalls = rawToolCalls
    .map((toolCall, index) => normalizeToolCall(toolCall, index))
    .filter((toolCall): toolCall is ToolCallInfo => toolCall !== null)

  return toolCalls.length > 0 ? toolCalls : undefined
}

function normalizeToolCall(toolCall: unknown, index: number): ToolCallInfo | null {
  if (!isRecord(toolCall)) {
    return null
  }
  if (isRecord(toolCall.toolCall)) {
    return normalizeToolCall(toolCall.toolCall, index)
  }
  const id = readString(toolCall, "id") ?? stableEntryId(["tool-call", index, JSON.stringify(toolCall)])
  if (isRecord(toolCall.function)) {
    const name = readString(toolCall.function, "name")
    const args = stringifyIfPresent(toolCall.function.arguments) ?? "{}"
    if (!name) {
      return null
    }
    return { id, name, arguments: args }
  }

  const name =
    readString(toolCall, "name") ??
    readString(toolCall, "toolName") ??
    readString(toolCall, "tool_name")
  if (!name) {
    return null
  }
  const args =
    readString(toolCall, "arguments") ??
    stringifyIfPresent(toolCall.input) ??
    stringifyIfPresent(toolCall.args) ??
    "{}"
  return { id, name, arguments: args }
}

function extractToolCallsFromContent(content: unknown): unknown[] {
  if (!Array.isArray(content)) {
    return []
  }

  return content.flatMap((block) => {
    if (!isRecord(block)) {
      return []
    }
    const type = readString(block, "type")
    if (
      type === "tool_call" ||
      type === "tool-call" ||
      type === "toolCall" ||
      type === "function_call" ||
      type === "function-call"
    ) {
      return [isRecord(block.toolCall) ? block.toolCall : block]
    }
    return []
  })
}

function getEntryId(entry: Record<string, unknown>, index: number, hint: string): string {
  return (
    readString(entry, "id") ??
    stableEntryId([
      hint,
      index,
      readString(entry, "timestamp"),
      readString(entry, "customType"),
      JSON.stringify(entry).slice(0, 256),
    ])
  )
}

function getTimestamp(entry: Record<string, unknown>): string | undefined {
  return readString(entry, "timestamp") ?? readString(entry, "createdAt")
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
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
