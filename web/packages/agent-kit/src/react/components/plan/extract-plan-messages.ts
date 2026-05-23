import type { ChatMessage } from "../../schemas/message"

function parseModeChange(message: ChatMessage): { from: string; to: string } | null {
  if (message.kind !== "mode_change" || typeof message.content !== "string") {
    return null
  }
  try {
    const parsed = JSON.parse(message.content) as { from?: unknown; to?: unknown }
    if (typeof parsed.from === "string" && typeof parsed.to === "string") {
      return { from: parsed.from, to: parsed.to }
    }
  } catch {}
  return null
}

function isPlanningEnter(message: ChatMessage): boolean {
  if (message.kind === "planning_enter") {
    return true
  }
  const modeChange = parseModeChange(message)
  return modeChange?.to === "planning"
}

function isPlanningExit(message: ChatMessage): boolean {
  if (message.kind === "planning_exit") {
    return true
  }
  const modeChange = parseModeChange(message)
  return modeChange?.from === "planning"
}

export function extractLatestPlanMessages(messages: ChatMessage[]): ChatMessage[] {
  const safeMessages = Array.isArray(messages) ? messages : []
  let enterIndex = -1
  let exitIndex = -1

  for (let i = safeMessages.length - 1; i >= 0; i -= 1) {
    const message = safeMessages[i]
    if (isPlanningExit(message) && exitIndex === -1) {
      exitIndex = i
      continue
    }
    if (isPlanningEnter(message)) {
      enterIndex = i
      break
    }
  }

  if (enterIndex === -1) {
    return []
  }

  return safeMessages
    .slice(enterIndex + 1)
    .filter((message, offset) => {
      const absoluteIndex = enterIndex + 1 + offset
      if (isPlanningEnter(message) || isPlanningExit(message)) {
        return false
      }
      if (exitIndex !== -1 && absoluteIndex > exitIndex) {
        return message.kind === "plan_status"
      }
      return true
    })
}
