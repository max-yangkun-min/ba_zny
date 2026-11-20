import type { ContentBlock, ToolCallProjection, TurnProjection } from "../schemas/projection"
import { isRecord } from "./type-guards"

/** 平台确认沙盒发生内存超限时展示给用户的说明。实时与历史恢复共用。 */
export const OOM_MESSAGE = "沙盒内存使用超出限制。如果经常触发，可以联系管理员调整额度。"

const NEGATED_OOM_RE = /非\s*oom|\b(?:non[-\s]*oom|not\s+oom)\b|\boom_?killed\b[\s:="']*false\b/i
const CONFIRMED_OOM_TEXT_RE =
  /\b(?:oom[-_]kill(?:ed)?|oomkilled|out of memory|memory limit exceeded)\b|沙盒内存(?:使用)?超(?:出限制|限)/i

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null
  try {
    const parsed = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function hasStructuredOomFlag(record: Record<string, unknown>): boolean {
  if (
    record.oom_killed === true ||
    record.oomKilled === true ||
    record.OOMKilled === true
  ) {
    return true
  }
  if (isRecord(record.sandbox)) {
    return (
      record.sandbox.oom_killed === true ||
      record.sandbox.oomKilled === true ||
      record.sandbox.OOMKilled === true
    )
  }
  return false
}

export function isOomText(value: unknown): boolean {
  return (
    typeof value === "string" &&
    !NEGATED_OOM_RE.test(value) &&
    CONFIRMED_OOM_TEXT_RE.test(value)
  )
}

export function isOomResult(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((part) => isOomResult(part))
  }
  const record = parseJsonRecord(value)
  return record !== null && hasStructuredOomFlag(record)
}

export function isSandboxOomToolCall(
  toolCall: Pick<ToolCallProjection, "status" | "result">,
): boolean {
  return toolCall.status === "error" && isOomResult(toolCall.result)
}

export function isSandboxOomToolBlock(
  turn: Pick<TurnProjection, "tool_calls">,
  block: ContentBlock,
): boolean {
  if (block.type !== "tool_result") return false
  const owner = block.tool_call_id
    ? turn.tool_calls.find((call) => call.id === block.tool_call_id)
    : undefined
  if (!owner || owner.status !== "error") return false
  return isOomResult(block.content)
}

export function hasTurnSandboxOom(
  turn: Pick<TurnProjection, "blocks" | "tool_calls">,
): boolean {
  return (
    turn.tool_calls.some((call) => isSandboxOomToolCall(call)) ||
    turn.blocks.some((block) => isSandboxOomToolBlock(turn, block))
  )
}

/** 错误说明的展示文案：确认内存超限时换成友好说明，其余原样。实时与历史两条路径都要经过它，才能对得上。 */
export function userFacingErrorText(message: string): string {
  if (!isOomText(message)) return message
  if (/沙盒内存.*已自动重启/.test(message)) return message
  return OOM_MESSAGE
}
